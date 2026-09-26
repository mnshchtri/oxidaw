//! Refresh tokens (ADR-0017 §2): 32 random bytes, sent to the browser once
//! and stored only as their SHA-256. Each refresh uses up the token it
//! presents and issues the next one in the same family; presenting a token
//! that was already used means two parties hold it, so the whole family is
//! revoked and both have to sign in again.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

use crate::error::ApiError;

pub const LIFETIME: Duration = Duration::days(30);

/// A token as the browser holds it, and what the database holds for it.
pub struct Issued {
    pub token: String,
    pub expires_at: OffsetDateTime,
}

fn generate() -> Result<(String, Vec<u8>), ApiError> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(ApiError::internal)?;
    let token = URL_SAFE_NO_PAD.encode(bytes);
    Ok((token, Sha256::digest(bytes).to_vec()))
}

/// The stored hash of a presented token, or `None` if it can't be one of
/// ours. Hashing the decoded bytes, not the text, means there is exactly
/// one spelling of each token.
fn hash_presented(token: &str) -> Option<Vec<u8>> {
    let bytes = URL_SAFE_NO_PAD.decode(token).ok()?;
    (bytes.len() == 32).then(|| Sha256::digest(&bytes).to_vec())
}

async fn insert(
    executor: impl sqlx::PgExecutor<'_>,
    user: Uuid,
    family: Uuid,
) -> Result<Issued, ApiError> {
    let (token, hash) = generate()?;
    let expires_at = OffsetDateTime::now_utc() + LIFETIME;
    sqlx::query(
        "INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(user)
    .bind(family)
    .bind(hash)
    .bind(expires_at)
    .execute(executor)
    .await?;
    Ok(Issued { token, expires_at })
}

/// Starts a new family, for a sign-in. Also drops the user's expired
/// tokens, so the table doesn't grow without bound.
pub async fn start(db: &PgPool, user: Uuid) -> Result<Issued, ApiError> {
    sqlx::query("DELETE FROM refresh_tokens WHERE user_id = $1 AND expires_at < now()")
        .bind(user)
        .execute(db)
        .await?;
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(ApiError::internal)?;
    // The workspace's `uuid` has no `v4` feature (it would pull a random
    // source into the wasm builds), so the random bytes come from here.
    let family = uuid::Builder::from_random_bytes(bytes).into_uuid();
    insert(db, user, family).await
}

#[derive(sqlx::FromRow)]
struct Row {
    user_id: Uuid,
    family_id: Uuid,
    expires_at: OffsetDateTime,
    used_at: Option<OffsetDateTime>,
    revoked_at: Option<OffsetDateTime>,
}

/// Exchanges a token for the next one in its family. `None` when the
/// token is unknown, expired, revoked or already used; the last also
/// revokes the family.
pub async fn rotate(db: &PgPool, token: &str) -> Result<Option<(Uuid, Issued)>, ApiError> {
    let Some(hash) = hash_presented(token) else {
        return Ok(None);
    };
    let mut tx = db.begin().await?;
    // `FOR UPDATE` makes two refreshes with the same token take turns, so
    // the second one sees `used_at` and counts as reuse.
    let row: Option<Row> = sqlx::query_as(
        "SELECT user_id, family_id, expires_at, used_at, revoked_at \
             FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE",
    )
    .bind(&hash)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(Row {
        user_id: user,
        family_id: family,
        expires_at,
        used_at,
        revoked_at,
    }) = row
    else {
        return Ok(None);
    };
    if revoked_at.is_some() || expires_at <= OffsetDateTime::now_utc() {
        return Ok(None);
    }
    if used_at.is_some() {
        tracing::warn!(%user, %family, "refresh token reused; revoking its family");
        revoke_family_in(&mut *tx, family).await?;
        tx.commit().await?;
        return Ok(None);
    }
    sqlx::query("UPDATE refresh_tokens SET used_at = now() WHERE token_hash = $1")
        .bind(&hash)
        .execute(&mut *tx)
        .await?;
    let issued = insert(&mut *tx, user, family).await?;
    tx.commit().await?;
    Ok(Some((user, issued)))
}

/// Signs out the session a token belongs to. Unknown tokens are ignored:
/// signing out is done either way.
pub async fn revoke(db: &PgPool, token: &str) -> Result<(), ApiError> {
    let Some(hash) = hash_presented(token) else {
        return Ok(());
    };
    let family: Option<Uuid> =
        sqlx::query_scalar("SELECT family_id FROM refresh_tokens WHERE token_hash = $1")
            .bind(hash)
            .fetch_optional(db)
            .await?;
    if let Some(family) = family {
        revoke_family_in(db, family).await?;
    }
    Ok(())
}

/// Ends every session of a user, after a password reset.
pub async fn revoke_user(db: &PgPool, user: Uuid) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
    )
    .bind(user)
    .execute(db)
    .await?;
    Ok(())
}

async fn revoke_family_in(
    executor: impl sqlx::PgExecutor<'_>,
    family: Uuid,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL",
    )
    .bind(family)
    .execute(executor)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_32_bytes_and_hash_to_what_is_stored() {
        let (token, hash) = generate().unwrap();
        assert_eq!(token.len(), 43);
        assert_eq!(hash_presented(&token), Some(hash));
        assert_eq!(hash_presented("not a token"), None);
        assert_eq!(hash_presented(&URL_SAFE_NO_PAD.encode([0u8; 16])), None);
    }
}
