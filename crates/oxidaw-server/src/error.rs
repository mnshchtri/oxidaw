//! Errors as RFC 9457 problem details (ADR-0017 §6):
//! `application/problem+json` with `type`, `title`, `status` and `detail`.
//! Every problem uses `type: "about:blank"`, so `title` is the status's
//! reason phrase and clients branch on `status`; `detail` is for people.

use axum::extract::rejection::JsonRejection;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use utoipa::ToSchema;

/// An RFC 9457 problem details object.
#[derive(Debug, Serialize, ToSchema)]
pub struct Problem {
    /// Always `about:blank`: the status says what went wrong.
    #[serde(rename = "type")]
    #[schema(example = "about:blank")]
    pub kind: &'static str,
    #[schema(example = "Unauthorized")]
    pub title: String,
    #[schema(example = 401)]
    pub status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    /// 422: the request was well-formed JSON but its values are not.
    #[error("{0}")]
    Validation(String),
    /// 400: the body couldn't be read as the expected JSON.
    #[error("{0}")]
    BadRequest(String),
    /// 401, with `WWW-Authenticate: Bearer`.
    #[error("{0}")]
    Unauthorized(&'static str),
    /// 403.
    #[error("{0}")]
    Forbidden(&'static str),
    /// 404.
    #[error("not found")]
    NotFound,
    /// 409.
    #[error("{0}")]
    Conflict(std::borrow::Cow<'static, str>),
    /// 412: `If-Match` names a revision that isn't the current one. The
    /// response's `ETag` is the current revision.
    #[error("the project has changed since revision {expected}")]
    PreconditionFailed { expected: i64, current: i64 },
    /// 428: changing an existing resource needs `If-Match`.
    #[error("{0}")]
    PreconditionRequired(&'static str),
    /// 413.
    #[error("the request body is too large")]
    PayloadTooLarge,
    /// 507: storing this would take the account over its quota.
    #[error("this needs {needed} bytes and the account has {available} left")]
    QuotaExceeded { needed: i64, available: i64 },
    /// 503: a feature this server isn't configured for.
    #[error("{0}")]
    Unavailable(&'static str),
    /// 429, with `Retry-After` when the limiter knows it.
    #[error("too many requests")]
    TooManyRequests { retry_after: Option<u64> },
    /// 500. The message is logged, never sent.
    #[error("{0}")]
    Internal(String),
}

impl ApiError {
    pub fn status(&self) -> StatusCode {
        match self {
            Self::Validation(_) => StatusCode::UNPROCESSABLE_ENTITY,
            Self::BadRequest(_) => StatusCode::BAD_REQUEST,
            Self::Unauthorized(_) => StatusCode::UNAUTHORIZED,
            Self::Forbidden(_) => StatusCode::FORBIDDEN,
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::Conflict(_) => StatusCode::CONFLICT,
            Self::PreconditionFailed { .. } => StatusCode::PRECONDITION_FAILED,
            Self::PreconditionRequired(_) => StatusCode::PRECONDITION_REQUIRED,
            Self::PayloadTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            Self::QuotaExceeded { .. } => StatusCode::INSUFFICIENT_STORAGE,
            Self::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
            Self::TooManyRequests { .. } => StatusCode::TOO_MANY_REQUESTS,
            Self::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    pub fn internal(error: impl std::fmt::Display) -> Self {
        Self::Internal(error.to_string())
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(error: sqlx::Error) -> Self {
        Self::internal(error)
    }
}

impl From<JsonRejection> for ApiError {
    fn from(rejection: JsonRejection) -> Self {
        match rejection.status() {
            StatusCode::PAYLOAD_TOO_LARGE => Self::PayloadTooLarge,
            // Wrong types and missing fields are the client's data, not its
            // syntax, but serde can't tell us which; both are a bad request.
            _ => Self::BadRequest(rejection.body_text()),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = self.status();
        let detail = match &self {
            Self::Internal(message) => {
                tracing::error!(error = %message, "internal error");
                None
            }
            Self::NotFound | Self::PayloadTooLarge | Self::TooManyRequests { .. } => None,
            other => Some(other.to_string()),
        };
        let problem = Problem {
            kind: "about:blank",
            title: status.canonical_reason().unwrap_or("Error").to_owned(),
            status: status.as_u16(),
            detail,
        };
        let mut response = (status, axum::Json(problem)).into_response();
        let headers = response.headers_mut();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/problem+json"),
        );
        match self {
            Self::Unauthorized(_) => {
                headers.insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
            }
            Self::PreconditionFailed { current, .. } => {
                headers.insert(header::ETAG, crate::projects::etag(current));
            }
            Self::TooManyRequests {
                retry_after: Some(seconds),
            } => {
                headers.insert(header::RETRY_AFTER, HeaderValue::from(seconds));
            }
            _ => {}
        }
        response
    }
}

/// `axum::Json`, but a body that can't be parsed answers with a problem
/// instead of axum's plain-text rejection.
#[derive(Debug, Clone, Copy, Default, axum::extract::FromRequest)]
#[from_request(via(axum::Json), rejection(ApiError))]
pub struct Json<T>(pub T);

impl<T: Serialize> IntoResponse for Json<T> {
    fn into_response(self) -> Response {
        axum::Json(self.0).into_response()
    }
}
