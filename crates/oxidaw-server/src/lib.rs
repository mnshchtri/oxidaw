//! The Oxidaw API server (ADR-0006, ADR-0017): accounts, and the projects,
//! audio and effect presets they keep; render jobs come at M6.
//!
//! [`app`] builds the whole router from an [`AppState`], so the
//! integration tests drive exactly what `main` serves.

pub mod assets;
pub mod auth;
pub mod config;
pub mod error;
pub mod exports;
pub mod openapi;
pub mod presets;
pub mod projects;
pub mod storage;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::Router;
use serde::Serialize;
use sqlx::PgPool;
use tower_governor::governor::GovernorConfigBuilder;
use tower_governor::key_extractor::{KeyExtractor, PeerIpKeyExtractor, SmartIpKeyExtractor};
use tower_governor::{GovernorError, GovernorLayer};
use tower_http::catch_panic::CatchPanicLayer;
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::TraceLayer;
use utoipa::ToSchema;

use crate::config::{Config, RateLimit};
use crate::error::{ApiError, Json};

/// What every handler can reach. Cheap to clone: the pool and the keys are
/// shared behind `Arc`s.
#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub keys: Arc<auth::jwt::Keys>,
    pub cookie_secure: bool,
    /// Where audio is kept; `None` when the server has no object storage.
    pub storage: Option<Arc<storage::Storage>>,
    pub quota_bytes: i64,
    /// Whether this server renders exports (ADR-0018 §6). It needs object
    /// storage, both for the project's audio and for the finished file, and
    /// at least one worker to run the job.
    pub exports: bool,
}

impl AppState {
    pub fn new(db: PgPool, config: &Config) -> Self {
        let storage = config
            .storage
            .clone()
            .map(|c| Arc::new(storage::Storage::new(c)));
        Self {
            db,
            keys: Arc::new(auth::jwt::Keys::new(&config.jwt_secret)),
            cookie_secure: config.cookie_secure,
            exports: storage.is_some() && config.export_workers > 0,
            storage,
            quota_bytes: config.quota_bytes,
        }
    }
}

/// The migrations in `migrations/`, compiled into the binary.
pub static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!();

/// Request bodies above this are refused with 413 (ADR-0017 §6). Project
/// documents get a larger allowance on their own routes from 5b.
pub const BODY_LIMIT: usize = 1024 * 1024;
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Serialize, ToSchema)]
pub struct Meta {
    /// The server's version.
    #[schema(example = "0.1.0")]
    pub version: &'static str,
    /// Whether accounts are available; the web app only offers them when
    /// this answers `true`.
    pub accounts: bool,
    /// Whether accounts keep imported audio too; without object storage
    /// they keep project documents only.
    pub audio: bool,
    /// Whether a project in the account can be rendered by the server as
    /// well as in the browser (ADR-0018 §6).
    pub exports: bool,
}

/// What this server offers.
#[utoipa::path(get, path = "/api/v1/meta", tag = "meta", responses((status = 200, body = Meta)))]
pub async fn meta(State(state): State<AppState>) -> Json<Meta> {
    Json(Meta {
        version: env!("CARGO_PKG_VERSION"),
        accounts: true,
        audio: state.storage.is_some(),
        exports: state.exports,
    })
}

async fn healthz() -> &'static str {
    "ok"
}

/// The server's routes and middleware.
pub fn app(state: AppState, config: &Config) -> Router {
    // Only the endpoints that take a password are rate limited: they are
    // what someone guessing passwords hammers. Refresh runs on every page
    // load and its token can't be guessed, so limiting it would only sign
    // out people reloading behind a shared address.
    let credentials = Router::new()
        .route("/register", post(auth::register))
        .route("/login", post(auth::login));
    let credentials = if config.trust_proxy {
        rate_limited(credentials, SmartIpKeyExtractor, config.auth_rate_limit)
    } else {
        rate_limited(credentials, PeerIpKeyExtractor, config.auth_rate_limit)
    };
    let auth_routes = credentials
        .route("/refresh", post(auth::refresh))
        .route("/logout", post(auth::logout));

    let api = Router::new()
        .route("/meta", get(meta))
        .route("/me", get(auth::me))
        .route("/openapi.json", get(openapi::serve))
        .route("/projects", get(projects::list))
        .route(
            "/projects/{id}",
            get(projects::get)
                .put(projects::put)
                .delete(projects::delete)
                // Documents get more room than other bodies. This layer runs
                // after the router-wide one, so its limit wins.
                .layer(DefaultBodyLimit::max(projects::DOCUMENT_LIMIT)),
        )
        .route("/projects/{id}/versions", get(projects::versions))
        .route(
            "/projects/{id}/versions/{revision}/restore",
            post(projects::restore),
        )
        .route("/projects/{id}/assets", post(assets::create))
        .route("/projects/{id}/assets/{asset}", get(assets::download))
        .route(
            "/projects/{id}/assets/{asset}/complete",
            post(assets::complete),
        )
        .route(
            "/projects/{id}/exports",
            post(exports::create).get(exports::list),
        )
        .route("/exports/{id}", get(exports::get).delete(exports::delete))
        .route("/exports/{id}/download", get(exports::download))
        .route("/presets", get(presets::list))
        .route(
            "/presets/{id}",
            axum::routing::put(presets::put).delete(presets::delete),
        )
        .route(
            "/projects/{id}/exports",
            post(exports::create).get(exports::list),
        )
        .route("/exports/{id}", get(exports::get).delete(exports::delete))
        .route("/exports/{id}/download", get(exports::download))
        .nest("/auth", auth_routes)
        .fallback(|| async { ApiError::NotFound });

    let mut router = Router::new()
        .route("/healthz", get(healthz))
        .nest("/api/v1", api)
        .with_state(state);
    if let Some(dir) = &config.web_dir {
        // The single-page app: known files as they are, every other path
        // gets `index.html` so client-side routes survive a reload.
        let index = dir.join("index.html");
        router = router.fallback_service(ServeDir::new(dir).fallback(ServeFile::new(index)));
    }

    let request_id = HeaderName::from_static("x-request-id");
    router
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        // Headers every response carries. COOP and COEP make the page
        // cross-origin isolated, which SharedArrayBuffer needs (ADR-0002);
        // CORP lets that page load our own responses under COEP.
        .layer(security_header("cross-origin-opener-policy", "same-origin"))
        .layer(security_header("cross-origin-embedder-policy", "require-corp"))
        .layer(security_header("cross-origin-resource-policy", "same-origin"))
        .layer(security_header("x-content-type-options", "nosniff"))
        .layer(security_header("referrer-policy", "no-referrer"))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            REQUEST_TIMEOUT,
        ))
        .layer(CatchPanicLayer::custom(|_| {
            ApiError::Internal("a handler panicked".into()).into_response()
        }))
        // Layers wrap from the bottom up: the id is set first, so the trace
        // span and every log line inside it carry it.
        .layer(PropagateRequestIdLayer::new(request_id.clone()))
        .layer(TraceLayer::new_for_http().make_span_with(
            |request: &axum::http::Request<axum::body::Body>| {
                let id = request
                    .headers()
                    .get("x-request-id")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default();
                // The path, never the query or the body: nothing secret.
                tracing::info_span!("request", method = %request.method(), path = %request.uri().path(), id)
            },
        ))
        .layer(SetRequestIdLayer::new(request_id, MakeRequestUuid))
}

fn security_header(name: &'static str, value: &'static str) -> SetResponseHeaderLayer<HeaderValue> {
    SetResponseHeaderLayer::if_not_present(
        HeaderName::from_static(name),
        HeaderValue::from_static(value),
    )
}

/// Wraps `routes` in a per-client token bucket. Generic over how the client
/// is identified: the peer address, or the forwarded one behind a proxy.
fn rate_limited<K>(routes: Router<AppState>, key: K, limit: RateLimit) -> Router<AppState>
where
    K: KeyExtractor + Send + Sync + 'static,
    K::Key: Send + Sync,
{
    let config = GovernorConfigBuilder::default()
        .period(limit.period)
        .burst_size(limit.burst)
        .key_extractor(key)
        .finish()
        .expect("the rate limit has a nonzero period and burst");
    let config = Arc::new(config);

    // The limiter keeps a bucket per client address; drop the ones that
    // have refilled once a minute. The task holds only a weak reference, so
    // it ends when the router (and with it the limiter) is dropped.
    let weak = Arc::downgrade(&config);
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(60));
            loop {
                interval.tick().await;
                match weak.upgrade() {
                    Some(config) => config.limiter().retain_recent(),
                    None => break,
                }
            }
        });
    }

    routes.layer(GovernorLayer::new(config).error_handler(|error| {
        match error {
            GovernorError::TooManyRequests { wait_time, .. } => ApiError::TooManyRequests {
                retry_after: Some(wait_time),
            },
            GovernorError::UnableToExtractKey => {
                ApiError::Internal("no client address for the rate limiter".into())
            }
            GovernorError::Other { msg, .. } => ApiError::Internal(msg.unwrap_or_default()),
        }
        .into_response()
    }))
}

/// Serves `router` until Ctrl-C or SIGTERM, then tells the export workers to
/// stop (through `shutdown`) and lets requests in flight finish.
pub async fn serve(
    listener: tokio::net::TcpListener,
    router: Router,
    shutdown: tokio::sync::watch::Sender<()>,
) -> std::io::Result<()> {
    axum::serve(
        listener,
        // The rate limiter keys on the peer address.
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown_signal().await;
        // Receivers may all be gone (no export workers); that's fine.
        let _ = shutdown.send(());
    })
    .await
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    tracing::info!("shutting down");
}
