//! Effect presets in the account: create, replace, list, delete, ownership.

mod common;

use axum::http::{Method, StatusCode};
use common::{Reply, TestApp};
use serde_json::{json, Value};
use sqlx::PgPool;

const PASSWORD: &str = "correct horse battery";
const A: &str = "0f000000-0000-4000-8000-00000000000a";
const B: &str = "0f000000-0000-4000-8000-00000000000b";

fn preset(name: &str) -> Value {
    json!({
        "schemaVersion": 1,
        "name": name,
        "effects": [{ "type": "distortion", "enabled": true, "params": { "drive": 14 } }],
    })
}

async fn signed_in(app: &TestApp, email: &str) -> String {
    let reply = app.register(email, PASSWORD).await;
    format!("Bearer {}", reply.body["accessToken"].as_str().unwrap())
}

async fn call(
    app: &TestApp,
    method: Method,
    uri: &str,
    bearer: &str,
    body: Option<Value>,
) -> Reply {
    app.request(method, uri, &[("authorization", bearer)], body)
        .await
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn save_replace_list_delete(db: PgPool) {
    let app = TestApp::new(db);
    let me = signed_in(&app, "ada@example.com").await;
    let uri = format!("/api/v1/presets/{A}");

    let created = call(&app, Method::PUT, &uri, &me, Some(preset("Warm"))).await;
    assert_eq!(created.status, StatusCode::CREATED, "{:?}", created.body);
    assert_eq!(created.body["id"], A);
    assert_eq!(created.body["name"], "Warm");
    // Missing parameters are filled with their defaults, as the app does.
    assert!(created.body["effects"][0]["params"]["mix"].is_number());
    assert!(created.body["updatedAtMs"].as_i64().unwrap() > 0);

    let replaced = call(&app, Method::PUT, &uri, &me, Some(preset("Warmer"))).await;
    assert_eq!(replaced.status, StatusCode::OK);
    let uri_b = format!("/api/v1/presets/{B}");
    call(
        &app,
        Method::PUT,
        &uri_b,
        &me,
        Some(preset("already bright")),
    )
    .await;

    let list = call(&app, Method::GET, "/api/v1/presets", &me, None).await;
    assert_eq!(list.status, StatusCode::OK);
    let names: Vec<&str> = list
        .body
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["already bright", "Warmer"]);

    let deleted = call(&app, Method::DELETE, &uri, &me, None).await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT);
    let again = call(&app, Method::DELETE, &uri, &me, None).await;
    assert_eq!(again.status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn invalid_presets_are_refused(db: PgPool) {
    let app = TestApp::new(db);
    let me = signed_in(&app, "ada@example.com").await;
    let uri = format!("/api/v1/presets/{A}");

    let unknown = json!({
        "schemaVersion": 1,
        "name": "Mystery",
        "effects": [{ "type": "flanger-9000", "enabled": true, "params": {} }],
    });
    for body in [
        unknown,
        json!({ "schemaVersion": 1, "name": "Empty", "effects": [] }),
    ] {
        let reply = call(&app, Method::PUT, &uri, &me, Some(body)).await;
        assert_eq!(reply.status, StatusCode::UNPROCESSABLE_ENTITY);
    }
    let malformed = call(&app, Method::PUT, &uri, &me, Some(json!({ "name": 3 }))).await;
    assert_eq!(malformed.status, StatusCode::BAD_REQUEST);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn another_accounts_preset_is_not_found(db: PgPool) {
    let app = TestApp::new(db);
    let ada = signed_in(&app, "ada@example.com").await;
    let eve = signed_in(&app, "eve@example.com").await;
    let uri = format!("/api/v1/presets/{A}");
    call(&app, Method::PUT, &uri, &ada, Some(preset("Ada's"))).await;

    let overwrite = call(&app, Method::PUT, &uri, &eve, Some(preset("Eve's"))).await;
    assert_eq!(overwrite.status, StatusCode::NOT_FOUND);
    let delete = call(&app, Method::DELETE, &uri, &eve, None).await;
    assert_eq!(delete.status, StatusCode::NOT_FOUND);
    let list = call(&app, Method::GET, "/api/v1/presets", &eve, None).await;
    assert_eq!(list.body, json!([]));
    let list = call(&app, Method::GET, "/api/v1/presets", &ada, None).await;
    assert_eq!(list.body[0]["name"], "Ada's");

    let anonymous = app.request(Method::GET, "/api/v1/presets", &[], None).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn an_account_keeps_at_most_500(db: PgPool) {
    let app = TestApp::new(db);
    let me = signed_in(&app, "ada@example.com").await;
    let owner: uuid::Uuid = sqlx::query_scalar("SELECT id FROM users")
        .fetch_one(&app.db)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO presets (id, owner_id, name, doc) \
         SELECT gen_random_uuid(), $1, 'p' || n, '{}' FROM generate_series(1, 500) n",
    )
    .bind(owner)
    .execute(&app.db)
    .await
    .unwrap();
    let uri = format!("/api/v1/presets/{A}");
    let full = call(&app, Method::PUT, &uri, &me, Some(preset("One more"))).await;
    assert_eq!(full.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(full.body["detail"], "an account keeps at most 500 presets");
}
