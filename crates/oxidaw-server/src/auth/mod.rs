//! Accounts and sessions (ADR-0017 §2): register, sign in, refresh, sign
//! out, and the [`AuthUser`] extractor that protected handlers take.

pub mod jwt;
pub mod password;
pub mod refresh;

use axum::extract::{FromRequestParts, State};
use axum::http::request::Parts;
use axum::http::StatusCode;
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::error::{ApiError, Json, Problem};
use crate::AppState;

pub const REFRESH_COOKIE: &str = "oxidaw_refresh";
/// The cookie is only sent to the endpoints that read it.
pub const REFRESH_COOKIE_PATH: &str = "/api/v1/auth";
/// Required on the endpoints that act on the cookie. A cross-site page can
/// make the browser send the cookie, but it can't add a custom header
/// without a CORS preflight, and this server approves none.
pub const REQUEST_HEADER: &str = "x-oxidaw-request";

/// The signed-in user, from a valid `Authorization: Bearer` access token.
/// Taking it as a handler argument is what makes a route require sign-in.
#[derive(Debug, Clone, Copy)]
pub struct AuthUser {
    pub id: Uuid,
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        let token = parts
            .headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .ok_or(ApiError::Unauthorized("sign in to continue"))?;
        state
            .keys
            .verify(token.trim())
            .map(|id| Self { id })
            .ok_or(ApiError::Unauthorized("the session has expired"))
    }
}

/// Rejects requests without `X-Oxidaw-Request: 1`.
pub struct RequestHeader;

impl<S: Sync> FromRequestParts<S> for RequestHeader {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, ApiError> {
        match parts.headers.get(REQUEST_HEADER) {
            Some(value) if value == "1" => Ok(Self),
            _ => Err(ApiError::Forbidden("missing the X-Oxidaw-Request header")),
        }
    }
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct Credentials {
    #[schema(example = "ada@example.com")]
    pub email: String,
    /// 10 to 128 characters.
    #[schema(format = Password)]
    pub password: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct User {
    pub id: Uuid,
    pub email: String,
}

/// A signed-in session. The refresh token travels separately, in the
/// `oxidaw_refresh` cookie.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    /// A bearer token for the other endpoints.
    pub access_token: String,
    /// Seconds until the access token expires.
    pub expires_in: u64,
    pub user: User,
}

/// Trims and lowercases an email and applies a light syntax check: one
/// `@`, something on each side, a dot in the domain, no spaces. Anything
/// stricter turns away real addresses.
pub fn normalize_email(email: &str) -> Result<String, ApiError> {
    let email = email.trim().to_lowercase();
    let valid = email.len() <= 254
        && !email.chars().any(char::is_whitespace)
        && match email.split_once('@') {
            Some((local, domain)) => {
                !local.is_empty()
                    && !domain.contains('@')
                    && domain.contains('.')
                    && !domain.starts_with('.')
                    && !domain.ends_with('.')
            }
            None => false,
        };
    if valid {
        Ok(email)
    } else {
        Err(ApiError::Validation(
            "that doesn't look like an email address".into(),
        ))
    }
}

/// Issues an access token and a new refresh-token family for `user`.
async fn sign_in(
    state: &AppState,
    jar: CookieJar,
    user: User,
) -> Result<(CookieJar, Json<Session>), ApiError> {
    let issued = refresh::start(&state.db, user.id).await?;
    session(state, jar, user, issued)
}

fn session(
    state: &AppState,
    jar: CookieJar,
    user: User,
    issued: refresh::Issued,
) -> Result<(CookieJar, Json<Session>), ApiError> {
    let access_token = state.keys.issue(user.id).map_err(ApiError::internal)?;
    let cookie = Cookie::build((REFRESH_COOKIE, issued.token))
        .http_only(true)
        .secure(state.cookie_secure)
        .same_site(SameSite::Strict)
        .path(REFRESH_COOKIE_PATH)
        .expires(issued.expires_at);
    Ok((
        jar.add(cookie),
        Json(Session {
            access_token,
            expires_in: jwt::ACCESS_TOKEN_SECONDS,
            user,
        }),
    ))
}

fn removal_cookie() -> Cookie<'static> {
    Cookie::build(REFRESH_COOKIE)
        .path(REFRESH_COOKIE_PATH)
        .build()
}

/// Create an account and sign in.
#[utoipa::path(
    post, path = "/api/v1/auth/register", tag = "auth",
    request_body = Credentials,
    responses(
        (status = 201, description = "Signed in; sets the `oxidaw_refresh` cookie", body = Session),
        (status = 409, description = "The email already has an account", body = Problem, content_type = "application/problem+json"),
        (status = 422, description = "Invalid email or password", body = Problem, content_type = "application/problem+json"),
        (status = 429, description = "Too many attempts", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn register(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(credentials): Json<Credentials>,
) -> Result<(StatusCode, CookieJar, Json<Session>), ApiError> {
    let email = normalize_email(&credentials.email)?;
    password::validate(&credentials.password)?;
    let hash = password::hash(credentials.password).await?;
    let id: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO users (email, password_hash) VALUES ($1, $2) \
         ON CONFLICT (email) DO NOTHING RETURNING id",
    )
    .bind(&email)
    .bind(hash)
    .fetch_optional(&state.db)
    .await?;
    let id = id.ok_or(ApiError::Conflict(
        "that email already has an account".into(),
    ))?;
    tracing::info!(user = %id, "account created");
    let (jar, session) = sign_in(&state, jar, User { id, email }).await?;
    Ok((StatusCode::CREATED, jar, session))
}

/// Sign in with an email and password.
#[utoipa::path(
    post, path = "/api/v1/auth/login", tag = "auth",
    request_body = Credentials,
    responses(
        (status = 200, description = "Signed in; sets the `oxidaw_refresh` cookie", body = Session),
        (status = 401, description = "Wrong email or password", body = Problem, content_type = "application/problem+json"),
        (status = 429, description = "Too many attempts", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn login(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(credentials): Json<Credentials>,
) -> Result<(CookieJar, Json<Session>), ApiError> {
    const WRONG: ApiError = ApiError::Unauthorized("wrong email or password");
    // A malformed email can't have an account, but it still gets the same
    // answer after the same wait as a wrong password.
    let email = normalize_email(&credentials.email).unwrap_or_default();
    let row: Option<(Uuid, String)> =
        sqlx::query_as("SELECT id, password_hash FROM users WHERE email = $1")
            .bind(&email)
            .fetch_optional(&state.db)
            .await?;
    let (id, hash) = row.unzip();
    if !password::verify(credentials.password, hash).await? {
        return Err(WRONG);
    }
    let id = id.ok_or(WRONG)?;
    sign_in(&state, jar, User { id, email }).await
}

/// Exchange the refresh cookie for a new access token (and a new cookie).
#[utoipa::path(
    post, path = "/api/v1/auth/refresh", tag = "auth",
    params(("X-Oxidaw-Request" = String, Header, description = "Must be `1`")),
    responses(
        (status = 200, description = "A new session; replaces the `oxidaw_refresh` cookie", body = Session),
        (status = 401, description = "No valid refresh cookie; sign in again", body = Problem, content_type = "application/problem+json"),
        (status = 403, description = "Missing the X-Oxidaw-Request header", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn refresh(
    State(state): State<AppState>,
    _: RequestHeader,
    jar: CookieJar,
) -> Result<(CookieJar, Json<Session>), ApiError> {
    const SIGNED_OUT: ApiError = ApiError::Unauthorized("sign in to continue");
    let token = jar
        .get(REFRESH_COOKIE)
        .ok_or(SIGNED_OUT)?
        .value()
        .to_owned();
    let Some((id, issued)) = refresh::rotate(&state.db, &token).await? else {
        return Err(SIGNED_OUT);
    };
    let email: Option<String> = sqlx::query_scalar("SELECT email FROM users WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.db)
        .await?;
    let email = email.ok_or(SIGNED_OUT)?;
    session(&state, jar, User { id, email }, issued)
}

/// Sign out: revoke this session's refresh tokens and clear the cookie.
#[utoipa::path(
    post, path = "/api/v1/auth/logout", tag = "auth",
    params(("X-Oxidaw-Request" = String, Header, description = "Must be `1`")),
    responses(
        (status = 204, description = "Signed out; clears the `oxidaw_refresh` cookie"),
        (status = 403, description = "Missing the X-Oxidaw-Request header", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn logout(
    State(state): State<AppState>,
    _: RequestHeader,
    jar: CookieJar,
) -> Result<(StatusCode, CookieJar), ApiError> {
    if let Some(cookie) = jar.get(REFRESH_COOKIE) {
        refresh::revoke(&state.db, cookie.value()).await?;
    }
    Ok((StatusCode::NO_CONTENT, jar.remove(removal_cookie())))
}

/// The signed-in user.
#[utoipa::path(
    get, path = "/api/v1/me", tag = "auth",
    security(("bearer" = [])),
    responses(
        (status = 200, body = User),
        (status = 401, description = "Not signed in, or the access token expired", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn me(State(state): State<AppState>, user: AuthUser) -> Result<Json<User>, ApiError> {
    let email: Option<String> = sqlx::query_scalar("SELECT email FROM users WHERE id = $1")
        .bind(user.id)
        .fetch_optional(&state.db)
        .await?;
    // A valid token for a user that no longer exists.
    let email = email.ok_or(ApiError::Unauthorized("sign in to continue"))?;
    Ok(Json(User { id: user.id, email }))
}

/// Sets a new password for `email` and ends all of its sessions. Returns
/// `false` if there is no such account. Used by the `reset-password`
/// command.
pub async fn reset_password(
    db: &sqlx::PgPool,
    email: &str,
    new_password: String,
) -> Result<bool, ApiError> {
    let email = normalize_email(email)?;
    password::validate(&new_password)?;
    let hash = password::hash(new_password).await?;
    let id: Option<Uuid> =
        sqlx::query_scalar("UPDATE users SET password_hash = $2 WHERE email = $1 RETURNING id")
            .bind(email)
            .bind(hash)
            .fetch_optional(db)
            .await?;
    match id {
        Some(id) => {
            refresh::revoke_user(db, id).await?;
            Ok(true)
        }
        None => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emails_are_normalized_and_lightly_checked() {
        assert_eq!(
            normalize_email("  Ada@Example.COM ").unwrap(),
            "ada@example.com"
        );
        assert!(normalize_email("a+tag@sub.example.co.uk").is_ok());
        for bad in [
            "",
            "ada",
            "ada@",
            "@example.com",
            "ada@example",
            "a b@example.com",
            "a@b@c.d",
            "a@.com",
            "a@com.",
        ] {
            assert!(normalize_email(bad).is_err(), "{bad:?}");
        }
    }
}
