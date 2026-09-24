//! Axum API server: auth, projects, uploads, presets, render jobs.
//!
//! Real endpoints land at M5 (see `docs/adr/0006-backend-stack.md` and
//! `docs/MILESTONES.md`). This M0 stub only wires up `tracing` and a single
//! health-check route so the crate is a runnable, testable binary from day
//! one, and so `deploy/`'s Dockerfile/Helm skeleton has something real to
//! point at.

use axum::{routing::get, Router};

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt::init();

    let app = Router::new().route("/healthz", get(healthz));

    let listener = tokio::net::TcpListener::bind("0.0.0.0:8080")
        .await
        .expect("failed to bind to 0.0.0.0:8080");
    tracing::info!(
        "oxidaw-server listening on {}",
        listener.local_addr().unwrap()
    );

    axum::serve(listener, app).await.expect("server error");
}

async fn healthz() -> &'static str {
    "ok"
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    #[tokio::test]
    async fn healthz_returns_ok() {
        let app = Router::new().route("/healthz", get(healthz));
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/healthz")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
}
