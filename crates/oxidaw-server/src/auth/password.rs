//! Password hashing: Argon2id with the crate's defaults, which are OWASP's
//! parameters (19 MiB, 2 passes, 1 lane). A hash takes tens of
//! milliseconds of CPU, so it runs on tokio's blocking pool rather than
//! stalling the threads that serve requests.

use std::sync::LazyLock;

use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use argon2::Argon2;

use crate::error::ApiError;

pub const MIN_LENGTH: usize = 10;
pub const MAX_LENGTH: usize = 128;

/// NIST SP 800-63B: a length range and nothing else. Counted in characters,
/// not bytes, so a passphrase in any script gets the same allowance.
pub fn validate(password: &str) -> Result<(), ApiError> {
    let length = password.chars().count();
    if length < MIN_LENGTH {
        return Err(ApiError::Validation(format!(
            "the password needs at least {MIN_LENGTH} characters"
        )));
    }
    if length > MAX_LENGTH {
        return Err(ApiError::Validation(format!(
            "the password can have at most {MAX_LENGTH} characters"
        )));
    }
    Ok(())
}

/// A PHC string (`$argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>`) with a
/// fresh random salt.
pub async fn hash(password: String) -> Result<String, ApiError> {
    tokio::task::spawn_blocking(move || hash_blocking(&password))
        .await
        .map_err(ApiError::internal)?
}

pub fn hash_blocking(password: &str) -> Result<String, ApiError> {
    Argon2::default()
        .hash_password(password.as_bytes())
        .map(|hash| hash.to_string())
        .map_err(ApiError::internal)
}

/// Checks `password` against `stored`. With no stored hash (an unknown
/// email) it checks against a dummy one, so the answer takes as long
/// either way and timing doesn't reveal which emails have accounts.
pub async fn verify(password: String, stored: Option<String>) -> Result<bool, ApiError> {
    tokio::task::spawn_blocking(move || {
        let found = stored.is_some();
        let hash = stored.as_deref().unwrap_or(&DUMMY_HASH);
        let matches = Argon2::default()
            .verify_password(password.as_bytes(), hash)
            .is_ok();
        found && matches
    })
    .await
    .map_err(ApiError::internal)
}

/// Computed on first use, with the same parameters as real hashes.
static DUMMY_HASH: LazyLock<String> =
    LazyLock::new(|| hash_blocking("not a real password").expect("hashing a constant can't fail"));

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn length_is_the_only_rule() {
        assert!(validate("short").is_err());
        assert!(validate("tenletters").is_ok());
        // Ten characters, thirty bytes.
        assert!(validate("ありがとうございます").is_ok());
        assert!(validate(&"a".repeat(MAX_LENGTH)).is_ok());
        assert!(validate(&"a".repeat(MAX_LENGTH + 1)).is_err());
    }

    #[tokio::test]
    async fn hashes_verify_and_are_salted() {
        let first = hash("correct horse".into()).await.unwrap();
        let second = hash("correct horse".into()).await.unwrap();
        assert!(first.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"));
        assert_ne!(first, second);
        assert!(verify("correct horse".into(), Some(first.clone()))
            .await
            .unwrap());
        assert!(!verify("wrong horse".into(), Some(first)).await.unwrap());
        assert!(!verify("not a real password".into(), None).await.unwrap());
    }
}
