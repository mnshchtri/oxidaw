//! Routing, headers and the OpenAPI document.

mod common;

use axum::http::{Method, StatusCode};
use common::TestApp;
use sqlx::PgPool;

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn meta_and_health(db: PgPool) {
    let app = TestApp::new(db);
    let meta = app.request(Method::GET, "/api/v1/meta", &[], None).await;
    assert_eq!(meta.status, StatusCode::OK);
    assert_eq!(meta.body["accounts"], true);
    assert_eq!(meta.body["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(
        app.request(Method::GET, "/healthz", &[], None).await.body,
        "ok"
    );
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn every_response_carries_the_security_headers(db: PgPool) {
    let app = TestApp::new(db);
    for path in ["/api/v1/meta", "/api/v1/nope", "/healthz"] {
        let reply = app.request(Method::GET, path, &[], None).await;
        let h = &reply.headers;
        assert_eq!(h["cross-origin-opener-policy"], "same-origin", "{path}");
        assert_eq!(h["cross-origin-embedder-policy"], "require-corp", "{path}");
        assert_eq!(h["cross-origin-resource-policy"], "same-origin", "{path}");
        assert_eq!(h["x-content-type-options"], "nosniff", "{path}");
        assert_eq!(h["referrer-policy"], "no-referrer", "{path}");
        assert!(h.contains_key("x-request-id"), "{path}");
    }
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn unknown_api_routes_are_problems(db: PgPool) {
    let app = TestApp::new(db);
    let reply = app.request(Method::GET, "/api/v1/nope", &[], None).await;
    assert_eq!(reply.status, StatusCode::NOT_FOUND);
    assert_eq!(reply.headers["content-type"], "application/problem+json");
    assert_eq!(reply.body["title"], "Not Found");
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn serves_the_web_app_with_a_spa_fallback(db: PgPool) {
    let dir = std::env::temp_dir().join(format!("oxidaw-web-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(dir.join("index.html"), "<!doctype html>app").unwrap();
    std::fs::write(dir.join("assets/app.js"), "console.log(1)").unwrap();
    let mut config = common::config();
    config.web_dir = Some(dir.clone());
    let app = TestApp::with_config(db, config);

    let js = app.request(Method::GET, "/assets/app.js", &[], None).await;
    assert_eq!(js.status, StatusCode::OK);
    assert_eq!(js.headers["cross-origin-embedder-policy"], "require-corp");
    let route = app.request(Method::GET, "/project/123", &[], None).await;
    assert_eq!(route.body, "<!doctype html>app");
    // The API keeps its own 404s.
    let api = app.request(Method::GET, "/api/v1/nope", &[], None).await;
    assert_eq!(api.status, StatusCode::NOT_FOUND);
    std::fs::remove_dir_all(dir).unwrap();
}

/// `docs/api/openapi.json` is the served document. `UPDATE_OPENAPI=1`
/// rewrites it after an intended change.
#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn the_committed_openapi_document_is_current(db: PgPool) {
    let app = TestApp::new(db);
    let served = app
        .request(Method::GET, "/api/v1/openapi.json", &[], None)
        .await;
    assert_eq!(served.status, StatusCode::OK);
    assert!(served.body["paths"]["/api/v1/auth/login"].is_object());

    let generated = oxidaw_server::openapi::json() + "\n";
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/api/openapi.json");
    if std::env::var_os("UPDATE_OPENAPI").is_some() {
        std::fs::write(path, &generated).unwrap();
    }
    let committed = std::fs::read_to_string(path).unwrap_or_default();
    assert!(
        committed == generated,
        "docs/api/openapi.json is out of date; run with UPDATE_OPENAPI=1"
    );
}
