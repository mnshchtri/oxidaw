//! Projects in the account: ownership, revision checks, history.

mod common;

use axum::http::{Method, StatusCode};
use common::{Reply, TestApp};
use oxidaw_project::SCHEMA_VERSION;
use serde_json::Value;
use sqlx::PgPool;

const PASSWORD: &str = "correct horse battery";
const FIXTURE: &str = include_str!("../../oxidaw-project/tests/fixtures/project-v9.json");

/// The v9 golden fixture under a fresh id.
fn document(id: &str, name: &str) -> Value {
    let mut doc: Value = serde_json::from_str(FIXTURE).unwrap();
    doc["id"] = id.into();
    doc["name"] = name.into();
    doc
}

const A: &str = "0f000000-0000-4000-8000-00000000000a";
const B: &str = "0f000000-0000-4000-8000-00000000000b";

async fn signed_in(app: &TestApp, email: &str) -> String {
    let reply = app.register(email, PASSWORD).await;
    assert_eq!(reply.status, StatusCode::CREATED);
    format!("Bearer {}", reply.body["accessToken"].as_str().unwrap())
}

async fn call(
    app: &TestApp,
    method: Method,
    uri: &str,
    bearer: &str,
    extra: &[(&str, &str)],
    body: Option<Value>,
) -> Reply {
    let mut headers = vec![("authorization", bearer)];
    headers.extend_from_slice(extra);
    app.request(method, uri, &headers, body).await
}

async fn put(app: &TestApp, bearer: &str, id: &str, revision: Option<i64>, doc: Value) -> Reply {
    let tag = revision.map(|r| format!("\"{r}\""));
    let extra: Vec<(&str, &str)> = tag.iter().map(|t| ("if-match", t.as_str())).collect();
    let uri = format!("/api/v1/projects/{id}");
    call(app, Method::PUT, &uri, bearer, &extra, Some(doc)).await
}

fn etag(reply: &Reply) -> &str {
    reply.headers["etag"].to_str().unwrap()
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn create_list_get_update_delete(db: PgPool) {
    let app = TestApp::new(db);
    let me = signed_in(&app, "ada@example.com").await;

    let created = put(&app, &me, A, None, document(A, "First")).await;
    assert_eq!(created.status, StatusCode::CREATED);
    assert_eq!(etag(&created), "\"1\"");
    assert_eq!(created.body["revision"], 1);

    let list = call(&app, Method::GET, "/api/v1/projects", &me, &[], None).await;
    assert_eq!(list.status, StatusCode::OK);
    let items = list.body.as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], A);
    assert_eq!(items[0]["name"], "First");
    assert_eq!(items[0]["revision"], 1);
    assert_eq!(items[0]["updatedAtMs"], 1_790_000_360_000_i64);
    assert!(items[0]["trackCount"].as_i64().unwrap() > 0);

    let updated = put(&app, &me, A, Some(1), document(A, "Renamed")).await;
    assert_eq!(updated.status, StatusCode::OK);
    assert_eq!(etag(&updated), "\"2\"");

    let uri = format!("/api/v1/projects/{A}");
    let got = call(&app, Method::GET, &uri, &me, &[], None).await;
    assert_eq!(got.status, StatusCode::OK);
    assert_eq!(etag(&got), "\"2\"");
    assert_eq!(got.body["name"], "Renamed");
    assert_eq!(got.body["schemaVersion"], SCHEMA_VERSION);

    let deleted = call(&app, Method::DELETE, &uri, &me, &[], None).await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT);
    let gone = call(&app, Method::GET, &uri, &me, &[], None).await;
    assert_eq!(gone.status, StatusCode::NOT_FOUND);
    let again = call(&app, Method::DELETE, &uri, &me, &[], None).await;
    assert_eq!(again.status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn requires_a_session(db: PgPool) {
    let app = TestApp::new(db);
    let reply = app
        .request(Method::GET, "/api/v1/projects", &[], None)
        .await;
    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn another_accounts_project_is_not_found(db: PgPool) {
    let app = TestApp::new(db);
    let ada = signed_in(&app, "ada@example.com").await;
    let bob = signed_in(&app, "bob@example.com").await;
    assert_eq!(
        put(&app, &ada, A, None, document(A, "Ada's")).await.status,
        StatusCode::CREATED
    );

    let uri = format!("/api/v1/projects/{A}");
    for method in [Method::GET, Method::DELETE] {
        let reply = call(&app, method, &uri, &bob, &[], None).await;
        assert_eq!(reply.status, StatusCode::NOT_FOUND);
    }
    let versions = format!("{uri}/versions");
    assert_eq!(
        call(&app, Method::GET, &versions, &bob, &[], None)
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    // Neither creating over it nor replacing it reveals that it exists.
    assert_eq!(
        put(&app, &bob, A, None, document(A, "Bob's")).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        put(&app, &bob, A, Some(1), document(A, "Bob's"))
            .await
            .status,
        StatusCode::NOT_FOUND
    );

    let list = call(&app, Method::GET, "/api/v1/projects", &bob, &[], None).await;
    assert_eq!(list.body, serde_json::json!([]));
    let got = call(&app, Method::GET, &uri, &ada, &[], None).await;
    assert_eq!(got.body["name"], "Ada's");
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn revision_checks(db: PgPool) {
    let app = TestApp::new(db);
    let me = signed_in(&app, "ada@example.com").await;
    put(&app, &me, A, None, document(A, "One")).await;
    put(&app, &me, A, Some(1), document(A, "Two")).await;

    let missing = put(&app, &me, A, None, document(A, "Blind")).await;
    assert_eq!(missing.status, StatusCode::PRECONDITION_REQUIRED);
    assert_eq!(missing.headers["content-type"], "application/problem+json");

    let stale = put(&app, &me, A, Some(1), document(A, "Stale")).await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED);
    assert_eq!(etag(&stale), "\"2\"");
    assert_eq!(stale.body["status"], 412);

    let weak = call(
        &app,
        Method::PUT,
        &format!("/api/v1/projects/{A}"),
        &me,
        &[("if-match", "W/\"2\"")],
        Some(document(A, "Weak")),
    )
    .await;
    assert_eq!(weak.status, StatusCode::BAD_REQUEST);

    // If-Match on a project that isn't there: it was deleted elsewhere.
    let deleted = put(&app, &me, B, Some(3), document(B, "Gone")).await;
    assert_eq!(deleted.status, StatusCode::NOT_FOUND);

    let got = call(
        &app,
        Method::GET,
        &format!("/api/v1/projects/{A}"),
        &me,
        &[],
        None,
    )
    .await;
    assert_eq!(got.body["name"], "Two");
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn validates_documents(db: PgPool) {
    let app = TestApp::new(db);
    let me = signed_in(&app, "ada@example.com").await;

    let mismatched = put(&app, &me, A, None, document(B, "Wrong id")).await;
    assert_eq!(mismatched.status, StatusCode::UNPROCESSABLE_ENTITY);

    let mut future = document(A, "Future");
    future["schemaVersion"] = 999.into();
    let reply = put(&app, &me, A, None, future).await;
    assert_eq!(reply.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(reply.body["detail"]
        .as_str()
        .unwrap()
        .contains("update the app"));

    let mut invalid = document(A, "Invalid");
    invalid["sampleRate"] = 0.into();
    assert_eq!(
        put(&app, &me, A, None, invalid).await.status,
        StatusCode::UNPROCESSABLE_ENTITY
    );

    let unversioned = put(&app, &me, A, None, serde_json::json!({ "hello": "world" })).await;
    assert_eq!(unversioned.status, StatusCode::UNPROCESSABLE_ENTITY);

    // Versioned, but not the shape of a project.
    let malformed = put(
        &app,
        &me,
        A,
        None,
        serde_json::json!({ "schemaVersion": SCHEMA_VERSION }),
    )
    .await;
    assert_eq!(malformed.status, StatusCode::BAD_REQUEST);

    let not_uuid = put(&app, &me, "not-a-uuid", None, document(A, "x")).await;
    assert_eq!(not_uuid.status, StatusCode::BAD_REQUEST);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn documents_may_exceed_the_default_body_limit(db: PgPool) {
    let app = TestApp::new(db);
    let me = signed_in(&app, "ada@example.com").await;
    // 2 MiB of padding in a string field the schema keeps: over the 1 MiB
    // default, under the 8 MiB document limit.
    let mut big = document(A, "Big");
    big["tracks"][0]["name"] = "x".repeat(2 * 1024 * 1024).into();
    let reply = put(&app, &me, A, None, big).await;
    assert!(
        reply.status == StatusCode::CREATED || reply.status == StatusCode::UNPROCESSABLE_ENTITY,
        "the body limit let it through to validation, got {}",
        reply.status
    );

    let mut huge = document(A, "Huge");
    huge["tracks"][0]["name"] = "x".repeat(9 * 1024 * 1024).into();
    let reply = put(&app, &me, A, None, huge).await;
    assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
}

async fn versions(app: &TestApp, bearer: &str, id: &str) -> Vec<i64> {
    let uri = format!("/api/v1/projects/{id}/versions");
    let reply = call(app, Method::GET, &uri, bearer, &[], None).await;
    assert_eq!(reply.status, StatusCode::OK);
    reply
        .body
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["revision"].as_i64().unwrap())
        .collect()
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn snapshots_every_ten_minutes_or_on_request(db: PgPool) {
    let app = TestApp::new(db.clone());
    let me = signed_in(&app, "ada@example.com").await;
    put(&app, &me, A, None, document(A, "r1")).await;
    assert!(versions(&app, &me, A).await.is_empty());

    // The first update keeps what it replaces; the next ones, within ten
    // minutes, don't.
    put(&app, &me, A, Some(1), document(A, "r2")).await;
    put(&app, &me, A, Some(2), document(A, "r3")).await;
    assert_eq!(versions(&app, &me, A).await, [1]);

    sqlx::query("UPDATE project_versions SET created_at = now() - interval '11 minutes'")
        .execute(&db)
        .await
        .unwrap();
    put(&app, &me, A, Some(3), document(A, "r4")).await;
    assert_eq!(versions(&app, &me, A).await, [3, 1]);

    let uri = format!("/api/v1/projects/{A}?snapshot=true");
    let forced = call(
        &app,
        Method::PUT,
        &uri,
        &me,
        &[("if-match", "\"4\"")],
        Some(document(A, "r5")),
    )
    .await;
    assert_eq!(forced.status, StatusCode::OK);
    assert_eq!(versions(&app, &me, A).await, [4, 3, 1]);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn keeps_the_newest_fifty_versions(db: PgPool) {
    let app = TestApp::new(db);
    let me = signed_in(&app, "ada@example.com").await;
    put(&app, &me, A, None, document(A, "r1")).await;
    for revision in 1..=55 {
        let uri = format!("/api/v1/projects/{A}?snapshot=true");
        let tag = format!("\"{revision}\"");
        let reply = call(
            &app,
            Method::PUT,
            &uri,
            &me,
            &[("if-match", &tag)],
            Some(document(A, "r")),
        )
        .await;
        assert_eq!(reply.status, StatusCode::OK);
    }
    let kept = versions(&app, &me, A).await;
    assert_eq!(kept.len(), 50);
    assert_eq!(kept[0], 55);
    assert_eq!(kept[49], 6);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn restores_an_earlier_version(db: PgPool) {
    let app = TestApp::new(db);
    let me = signed_in(&app, "ada@example.com").await;
    put(&app, &me, A, None, document(A, "Original")).await;
    put(&app, &me, A, Some(1), document(A, "Edited")).await;
    assert_eq!(versions(&app, &me, A).await, [1]);

    let uri = format!("/api/v1/projects/{A}/versions/1/restore");
    let restored = call(&app, Method::POST, &uri, &me, &[], None).await;
    assert_eq!(restored.status, StatusCode::OK);
    assert_eq!(etag(&restored), "\"3\"");

    let got = call(
        &app,
        Method::GET,
        &format!("/api/v1/projects/{A}"),
        &me,
        &[],
        None,
    )
    .await;
    assert_eq!(got.body["name"], "Original");
    assert_eq!(etag(&got), "\"3\"");
    // What the restore replaced is kept, so it can be undone.
    assert_eq!(versions(&app, &me, A).await, [2, 1]);

    let missing = format!("/api/v1/projects/{A}/versions/99/restore");
    assert_eq!(
        call(&app, Method::POST, &missing, &me, &[], None)
            .await
            .status,
        StatusCode::NOT_FOUND
    );
}
