//! Accounts and sessions end to end (ADR-0017 §2), against Postgres.

mod common;

use std::time::Duration;

use axum::http::{Method, StatusCode};
use common::{config, TestApp};
use oxidaw_server::config::RateLimit;
use serde_json::json;
use sqlx::PgPool;

const PASSWORD: &str = "correct horse battery";

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn register_signs_in_and_me_answers(db: PgPool) {
    let app = TestApp::new(db);
    let reply = app.register("  Ada@Example.com ", PASSWORD).await;
    assert_eq!(reply.status, StatusCode::CREATED);
    assert_eq!(reply.body["user"]["email"], "ada@example.com");
    assert_eq!(reply.body["expiresIn"], 900);

    let cookie = reply.set_cookie().unwrap();
    for attribute in [
        "HttpOnly",
        "Secure",
        "SameSite=Strict",
        "Path=/api/v1/auth",
        "Expires=",
    ] {
        assert!(cookie.contains(attribute), "{cookie} lacks {attribute}");
    }

    let token = reply.body["accessToken"].as_str().unwrap();
    let me = app.me(token).await;
    assert_eq!(me.status, StatusCode::OK);
    assert_eq!(me.body["email"], "ada@example.com");
    assert_eq!(me.body["id"], reply.body["user"]["id"]);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_taken_email_is_a_conflict(db: PgPool) {
    let app = TestApp::new(db);
    assert_eq!(
        app.register("ada@example.com", PASSWORD).await.status,
        StatusCode::CREATED
    );
    let again = app.register("ADA@example.com", "another password").await;
    assert_eq!(again.status, StatusCode::CONFLICT);
    assert_eq!(again.headers["content-type"], "application/problem+json");
    assert_eq!(again.body["status"], 409);
    assert_eq!(again.body["type"], "about:blank");
    assert_eq!(again.body["title"], "Conflict");
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn registration_validates_its_input(db: PgPool) {
    let app = TestApp::new(db.clone());
    assert_eq!(
        app.register("not an email", PASSWORD).await.status,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        app.register("ada@example.com", "short").await.status,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let long = "a".repeat(129);
    assert_eq!(
        app.register("ada@example.com", &long).await.status,
        StatusCode::UNPROCESSABLE_ENTITY
    );

    let missing = app
        .post(
            "/api/v1/auth/register",
            json!({ "email": "ada@example.com" }),
        )
        .await;
    assert_eq!(missing.status, StatusCode::BAD_REQUEST);
    assert_eq!(missing.headers["content-type"], "application/problem+json");

    let huge = json!({ "email": "ada@example.com", "password": "x".repeat(2 * 1024 * 1024) });
    assert_eq!(
        app.post("/api/v1/auth/register", huge).await.status,
        StatusCode::PAYLOAD_TOO_LARGE
    );

    let users: i64 = sqlx::query_scalar("SELECT count(*) FROM users")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(users, 0);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn login_checks_the_password(db: PgPool) {
    let app = TestApp::new(db);
    app.register("ada@example.com", PASSWORD).await;

    let ok = app.login("ADA@example.com", PASSWORD).await;
    assert_eq!(ok.status, StatusCode::OK);
    assert!(ok.refresh_cookie().is_some());

    let wrong = app.login("ada@example.com", "wrong password").await;
    let unknown = app.login("bob@example.com", PASSWORD).await;
    let malformed = app.login("bob", PASSWORD).await;
    // Same status and same words: nothing tells an unknown email apart.
    for reply in [&wrong, &unknown, &malformed] {
        assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
        assert_eq!(reply.body["detail"], "wrong email or password");
        assert!(reply.set_cookie().is_none());
    }
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn protected_routes_need_a_valid_token(db: PgPool) {
    let app = TestApp::new(db);
    let none = app.request(Method::GET, "/api/v1/me", &[], None).await;
    assert_eq!(none.status, StatusCode::UNAUTHORIZED);
    assert_eq!(none.headers["www-authenticate"], "Bearer");
    assert_eq!(app.me("garbage").await.status, StatusCode::UNAUTHORIZED);

    // Signed with another secret.
    let other = oxidaw_server::auth::jwt::Keys::new(b"some other secret that is long enough");
    let forged = other.issue(uuid::Uuid::from_u128(1)).unwrap();
    assert_eq!(app.me(&forged).await.status, StatusCode::UNAUTHORIZED);

    // Ours, but for a user that doesn't exist.
    let keys = oxidaw_server::auth::jwt::Keys::new(common::SECRET.as_bytes());
    let orphan = keys.issue(uuid::Uuid::from_u128(1)).unwrap();
    assert_eq!(app.me(&orphan).await.status, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn refresh_rotates_and_reuse_revokes_the_family(db: PgPool) {
    let app = TestApp::new(db);
    let first = app
        .register("ada@example.com", PASSWORD)
        .await
        .refresh_cookie()
        .unwrap();

    let reply = app.refresh(&first).await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.body["user"]["email"], "ada@example.com");
    assert_eq!(
        app.me(reply.body["accessToken"].as_str().unwrap())
            .await
            .status,
        StatusCode::OK
    );
    let second = reply.refresh_cookie().unwrap();
    assert_ne!(first, second);

    // Presenting the first token again: someone else has a copy. The whole
    // family goes, including the token the rightful holder has now.
    assert_eq!(app.refresh(&first).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(app.refresh(&second).await.status, StatusCode::UNAUTHORIZED);

    // A fresh sign-in starts a new family that works.
    let third = app
        .login("ada@example.com", PASSWORD)
        .await
        .refresh_cookie()
        .unwrap();
    assert_eq!(app.refresh(&third).await.status, StatusCode::OK);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn refresh_and_logout_need_the_request_header(db: PgPool) {
    let app = TestApp::new(db);
    let token = app
        .register("ada@example.com", PASSWORD)
        .await
        .refresh_cookie()
        .unwrap();
    let cookie = format!("oxidaw_refresh={token}");
    for path in ["/api/v1/auth/refresh", "/api/v1/auth/logout"] {
        let reply = app
            .request(Method::POST, path, &[("cookie", &cookie)], None)
            .await;
        assert_eq!(reply.status, StatusCode::FORBIDDEN, "{path}");
    }
    // The token wasn't touched by those.
    assert_eq!(app.refresh(&token).await.status, StatusCode::OK);

    assert_eq!(
        app.refresh("not-a-token").await.status,
        StatusCode::UNAUTHORIZED
    );
    let no_cookie = app
        .request(
            Method::POST,
            "/api/v1/auth/refresh",
            &[("x-oxidaw-request", "1")],
            None,
        )
        .await;
    assert_eq!(no_cookie.status, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn logout_revokes_the_session_and_clears_the_cookie(db: PgPool) {
    let app = TestApp::new(db);
    let token = app
        .register("ada@example.com", PASSWORD)
        .await
        .refresh_cookie()
        .unwrap();
    let other_session = app
        .login("ada@example.com", PASSWORD)
        .await
        .refresh_cookie()
        .unwrap();

    let cookie = format!("oxidaw_refresh={token}");
    let reply = app
        .request(
            Method::POST,
            "/api/v1/auth/logout",
            &[("cookie", &cookie), ("x-oxidaw-request", "1")],
            None,
        )
        .await;
    assert_eq!(reply.status, StatusCode::NO_CONTENT);
    let cleared = reply.set_cookie().unwrap();
    assert!(cleared.starts_with("oxidaw_refresh=;"), "{cleared}");
    assert!(cleared.contains("Path=/api/v1/auth"));

    assert_eq!(app.refresh(&token).await.status, StatusCode::UNAUTHORIZED);
    // Only that session: the other browser stays signed in.
    assert_eq!(app.refresh(&other_session).await.status, StatusCode::OK);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn reset_password_changes_it_and_signs_out_everywhere(db: PgPool) {
    let app = TestApp::new(db.clone());
    let token = app
        .register("ada@example.com", PASSWORD)
        .await
        .refresh_cookie()
        .unwrap();

    let reset =
        oxidaw_server::auth::reset_password(&db, "ADA@example.com", "a brand new password".into());
    assert!(reset.await.unwrap());
    assert_eq!(app.refresh(&token).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        app.login("ada@example.com", PASSWORD).await.status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        app.login("ada@example.com", "a brand new password")
            .await
            .status,
        StatusCode::OK
    );

    let unknown =
        oxidaw_server::auth::reset_password(&db, "bob@example.com", "whatever password".into());
    assert!(!unknown.await.unwrap());
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn auth_endpoints_are_rate_limited_per_client(db: PgPool) {
    let mut config = config();
    config.auth_rate_limit = RateLimit {
        period: Duration::from_secs(60),
        burst: 3,
    };
    let app = TestApp::with_config(db, config);
    for _ in 0..3 {
        assert_eq!(
            app.login("ada@example.com", PASSWORD).await.status,
            StatusCode::UNAUTHORIZED
        );
    }
    let limited = app.login("ada@example.com", PASSWORD).await;
    assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(limited.headers["content-type"], "application/problem+json");
    assert!(limited.headers.contains_key("retry-after"));
    // Only the endpoints that take a password.
    assert_eq!(
        app.refresh("not-a-token").await.status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        app.request(Method::GET, "/api/v1/meta", &[], None)
            .await
            .status,
        StatusCode::OK
    );
}
