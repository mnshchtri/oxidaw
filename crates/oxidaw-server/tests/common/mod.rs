//! Drives the router in-process, against the fresh database `#[sqlx::test]`
//! creates for each test.

#![allow(dead_code)]

use std::net::SocketAddr;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, HeaderMap, Method, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use oxidaw_server::config::{Config, RateLimit};
use oxidaw_server::{app, AppState};
use serde_json::Value;
use sqlx::PgPool;
use tower::ServiceExt;

pub const SECRET: &str = "test secret, at least thirty-two bytes long";

pub fn config() -> Config {
    Config::from_lookup(|name| match name {
        "DATABASE_URL" => Some("unused: the test owns the pool".into()),
        "OXIDAW_JWT_SECRET" => Some(SECRET.into()),
        _ => None,
    })
    .unwrap()
}

/// [`config`] plus the S3 bucket the asset tests use: the MinIO from
/// `deploy/docker-compose.yml` unless `S3_*` says otherwise.
pub fn config_with_storage(quota_bytes: i64) -> Config {
    let env = |name: &str, default: &str| std::env::var(name).unwrap_or_else(|_| default.into());
    let mut config = Config::from_lookup(|name| match name {
        "DATABASE_URL" => Some("unused: the test owns the pool".into()),
        "OXIDAW_JWT_SECRET" => Some(SECRET.into()),
        "S3_ENDPOINT" => Some(env("S3_ENDPOINT", "http://localhost:9000")),
        "S3_BUCKET" => Some(env("S3_BUCKET", "oxidaw-test")),
        "S3_ACCESS_KEY" => Some(env("S3_ACCESS_KEY", "oxidaw")),
        "S3_SECRET_KEY" => Some(env("S3_SECRET_KEY", "oxidaw12345")),
        "S3_CREATE_BUCKET" => Some("true".into()),
        _ => None,
    })
    .unwrap();
    config.quota_bytes = quota_bytes;
    config
}

pub struct TestApp {
    router: Router,
    pub db: PgPool,
    /// The state the router was built from, for the background work
    /// (the export workers) that a test drives by hand.
    pub state: AppState,
}

pub struct Reply {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Value,
}

impl Reply {
    /// The value of the `oxidaw_refresh` cookie this reply sets.
    pub fn refresh_cookie(&self) -> Option<String> {
        self.set_cookie()?
            .split(';')
            .next()?
            .strip_prefix("oxidaw_refresh=")
            .map(str::to_owned)
    }

    pub fn set_cookie(&self) -> Option<&str> {
        self.headers.get(header::SET_COOKIE)?.to_str().ok()
    }
}

impl TestApp {
    pub fn new(db: PgPool) -> Self {
        Self::with_config(db, config())
    }

    /// A generous auth rate limit, so flows that sign in many times don't
    /// trip it; the rate-limit test sets its own.
    pub fn with_config(db: PgPool, mut config: Config) -> Self {
        if config.auth_rate_limit == RateLimit::AUTH_DEFAULT {
            config.auth_rate_limit = RateLimit {
                period: Duration::from_millis(1),
                burst: 1000,
            };
        }
        let state = AppState::new(db.clone(), &config);
        let router = app(state.clone(), &config)
            // What `into_make_service_with_connect_info` adds in `main`.
            // axum's `MockConnectInfo` only feeds its own extractor; the rate
            // limiter reads the extension directly.
            .layer(axum::Extension(ConnectInfo(SocketAddr::from((
                [203, 0, 113, 7],
                5555,
            )))));
        Self { router, db, state }
    }

    pub async fn request(
        &self,
        method: Method,
        uri: &str,
        headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> Reply {
        let mut request = Request::builder().method(method).uri(uri);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let body = match body {
            Some(json) => {
                request = request.header(header::CONTENT_TYPE, "application/json");
                Body::from(json.to_string())
            }
            None => Body::empty(),
        };
        let response = self
            .router
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let body = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
        };
        Reply {
            status,
            headers,
            body,
        }
    }

    pub async fn post(&self, uri: &str, body: Value) -> Reply {
        self.request(Method::POST, uri, &[], Some(body)).await
    }

    pub async fn register(&self, email: &str, password: &str) -> Reply {
        self.post(
            "/api/v1/auth/register",
            serde_json::json!({ "email": email, "password": password }),
        )
        .await
    }

    pub async fn login(&self, email: &str, password: &str) -> Reply {
        self.post(
            "/api/v1/auth/login",
            serde_json::json!({ "email": email, "password": password }),
        )
        .await
    }

    pub async fn refresh(&self, cookie: &str) -> Reply {
        let cookie = format!("oxidaw_refresh={cookie}");
        self.request(
            Method::POST,
            "/api/v1/auth/refresh",
            &[("cookie", &cookie), ("x-oxidaw-request", "1")],
            None,
        )
        .await
    }

    pub async fn me(&self, token: &str) -> Reply {
        let bearer = format!("Bearer {token}");
        self.request(
            Method::GET,
            "/api/v1/me",
            &[("authorization", &bearer)],
            None,
        )
        .await
    }
}
