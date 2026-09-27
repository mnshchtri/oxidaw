//! Audio in the account, against a real S3 API (MinIO locally and in CI).
//! Each test uses fresh project and asset ids, since the bucket is shared.

mod common;

use axum::http::{Method, StatusCode};
use common::{Reply, TestApp};
use oxidaw_server::storage::Storage;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

const PASSWORD: &str = "correct horse battery";
const FIXTURE: &str = include_str!("../../oxidaw-project/tests/fixtures/project-v8.json");
/// The fixture's one asset, which its clips refer to.
const FIXTURE_ASSET: &str = "4fb0d152-6d7e-4f90-8ba2-b3c4d5e6f708";
const QUOTA: i64 = 1 << 20;

/// The start of a WAV file, padded to `len` bytes.
fn wav(len: usize) -> Vec<u8> {
    let mut bytes = b"RIFF\x24\x00\x00\x00WAVEfmt ".to_vec();
    bytes.resize(len, 0);
    bytes
}

struct Fixture {
    app: TestApp,
    storage: Storage,
    bearer: String,
    project: Uuid,
    asset: Uuid,
}

impl Fixture {
    async fn new(db: PgPool) -> Self {
        Self::with_quota(db, QUOTA).await
    }

    async fn with_quota(db: PgPool, quota: i64) -> Self {
        let config = common::config_with_storage(quota);
        let storage = Storage::new(config.storage.clone().unwrap());
        storage
            .ensure_bucket()
            .await
            .expect("MinIO should be running");
        let app = TestApp::with_config(db, config);
        let reply = app.register("ada@example.com", PASSWORD).await;
        let bearer = format!("Bearer {}", reply.body["accessToken"].as_str().unwrap());
        let (project, asset): (Uuid, Uuid) =
            sqlx::query_as("SELECT gen_random_uuid(), gen_random_uuid()")
                .fetch_one(&app.db)
                .await
                .unwrap();
        let fixture = Self {
            app,
            storage,
            bearer,
            project,
            asset,
        };
        let created = fixture.put_document(None, true).await;
        assert_eq!(created.status, StatusCode::CREATED, "{:?}", created.body);
        fixture
    }

    /// Saves the fixture document, referring to `self.asset` or to nothing.
    async fn put_document(&self, revision: Option<i64>, with_asset: bool) -> Reply {
        let fixture = FIXTURE.replace(FIXTURE_ASSET, &self.asset.to_string());
        let mut doc: Value = serde_json::from_str(&fixture).unwrap();
        doc["id"] = self.project.to_string().into();
        if !with_asset {
            doc["assets"] = json!([]);
            doc["tracks"] = json!([]);
        }
        let tag = revision.map(|r| format!("\"{r}\""));
        let mut headers = vec![("authorization", self.bearer.as_str())];
        headers.extend(tag.iter().map(|t| ("if-match", t.as_str())));
        let uri = format!("/api/v1/projects/{}?snapshot=true", self.project);
        self.app
            .request(Method::PUT, &uri, &headers, Some(doc))
            .await
    }

    async fn call(&self, method: Method, path: &str, body: Option<Value>) -> Reply {
        let uri = format!("/api/v1/projects/{}{path}", self.project);
        let headers = [("authorization", self.bearer.as_str())];
        self.app.request(method, &uri, &headers, body).await
    }

    async fn start(&self, size: usize) -> Reply {
        let body = json!({ "assetId": self.asset, "sizeBytes": size });
        self.call(Method::POST, "/assets", Some(body)).await
    }

    async fn complete(&self) -> Reply {
        let path = format!("/assets/{}/complete", self.asset);
        self.call(Method::POST, &path, None).await
    }

    async fn download(&self) -> Reply {
        let path = format!("/assets/{}", self.asset);
        self.call(Method::GET, &path, None).await
    }

    fn key(&self) -> String {
        Storage::key(self.project, self.asset)
    }
}

async fn put_bytes(url: &str, bytes: Vec<u8>) -> reqwest::StatusCode {
    reqwest::Client::new()
        .put(url)
        .body(bytes)
        .send()
        .await
        .unwrap()
        .status()
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn upload_check_and_download(db: PgPool) {
    let f = Fixture::new(db).await;
    let bytes = wav(1000);

    let started = f.start(bytes.len()).await;
    assert_eq!(started.status, StatusCode::OK, "{:?}", started.body);
    assert_eq!(started.body["status"], "pending");
    assert_eq!(started.body["expiresIn"], 900);
    let url = started.body["url"].as_str().unwrap();

    // Not downloadable until it's checked.
    assert_eq!(f.download().await.status, StatusCode::NOT_FOUND);
    // The URL is for exactly the declared size.
    assert!(!put_bytes(url, wav(999)).await.is_success());
    assert!(put_bytes(url, bytes.clone()).await.is_success());

    let completed = f.complete().await;
    assert_eq!(completed.status, StatusCode::OK, "{:?}", completed.body);
    assert_eq!(completed.body, json!({ "status": "ready" }));
    // Asking again, from either end, just says it's there.
    assert_eq!(
        f.start(bytes.len()).await.body,
        json!({ "status": "ready" })
    );
    assert_eq!(f.complete().await.body, json!({ "status": "ready" }));

    let download = f.download().await;
    assert_eq!(download.status, StatusCode::OK);
    let fetched = reqwest::get(download.body["url"].as_str().unwrap())
        .await
        .unwrap();
    assert!(fetched.status().is_success());
    assert_eq!(fetched.bytes().await.unwrap().to_vec(), bytes);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_file_that_isnt_audio_is_deleted(db: PgPool) {
    let f = Fixture::new(db).await;
    let started = f.start(100).await;

    let early = f.complete().await;
    assert_eq!(early.status, StatusCode::CONFLICT);

    let url = started.body["url"].as_str().unwrap();
    assert!(put_bytes(url, vec![b'x'; 100]).await.is_success());
    let refused = f.complete().await;
    assert_eq!(refused.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(f.storage.size(&f.key()).await.unwrap(), None);
    assert_eq!(f.download().await.status, StatusCode::NOT_FOUND);
    // Gone, not stuck pending: the next attempt starts over.
    assert_eq!(f.complete().await.status, StatusCode::NOT_FOUND);
    assert_eq!(f.start(100).await.body["status"], "pending");
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn size_quota_and_ownership(db: PgPool) {
    let f = Fixture::with_quota(db, 1000).await;

    assert_eq!(f.start(0).await.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        f.start((1 << 30) + 1).await.status,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let over = f.start(1001).await;
    assert_eq!(over.status, StatusCode::INSUFFICIENT_STORAGE);
    assert_eq!(
        over.body["detail"],
        "this needs 1001 bytes and the account has 1000 left"
    );
    // A pending upload counts, but asking again for the same one doesn't
    // count it twice.
    assert_eq!(f.start(600).await.status, StatusCode::OK);
    assert_eq!(f.start(700).await.status, StatusCode::OK);
    let other = json!({ "assetId": f.project, "sizeBytes": 400 });
    let second = f.call(Method::POST, "/assets", Some(other)).await;
    assert_eq!(second.status, StatusCode::INSUFFICIENT_STORAGE);

    let eve = f.app.register("eve@example.com", PASSWORD).await;
    let eve = format!("Bearer {}", eve.body["accessToken"].as_str().unwrap());
    let uri = format!("/api/v1/projects/{}/assets", f.project);
    let body = json!({ "assetId": f.asset, "sizeBytes": 10 });
    let theirs = f
        .app
        .request(Method::POST, &uri, &[("authorization", &eve)], Some(body))
        .await;
    assert_eq!(theirs.status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn deleting_the_project_deletes_its_audio(db: PgPool) {
    let f = Fixture::new(db).await;
    let started = f.start(64).await;
    put_bytes(started.body["url"].as_str().unwrap(), wav(64)).await;
    assert_eq!(f.complete().await.status, StatusCode::OK);
    assert_eq!(f.storage.size(&f.key()).await.unwrap(), Some(64));

    let deleted = f.call(Method::DELETE, "", None).await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT);
    assert_eq!(f.storage.size(&f.key()).await.unwrap(), None);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn audio_nothing_refers_to_is_swept(db: PgPool) {
    let f = Fixture::new(db).await;
    let started = f.start(64).await;
    put_bytes(started.body["url"].as_str().unwrap(), wav(64)).await;
    f.complete().await;

    // Revision 1 (in the history from here on) still uses it.
    let saved = f.put_document(Some(1), false).await;
    assert_eq!(saved.status, StatusCode::OK);
    sqlx::query("UPDATE assets SET created_at = now() - interval '2 days'")
        .execute(&f.app.db)
        .await
        .unwrap();
    f.put_document(Some(2), false).await;
    assert_eq!(f.download().await.status, StatusCode::OK);

    // Once no version refers to it either, it goes.
    sqlx::query("DELETE FROM project_versions")
        .execute(&f.app.db)
        .await
        .unwrap();
    f.put_document(Some(3), false).await;
    // That snapshot holds revision 3, without the asset.
    assert_eq!(f.download().await.status, StatusCode::NOT_FOUND);
    assert_eq!(f.storage.size(&f.key()).await.unwrap(), None);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn without_storage_there_is_no_audio(db: PgPool) {
    let app = TestApp::new(db);
    let meta = app.request(Method::GET, "/api/v1/meta", &[], None).await;
    assert_eq!(meta.body["audio"], false);
    let reply = app.register("ada@example.com", PASSWORD).await;
    let bearer = format!("Bearer {}", reply.body["accessToken"].as_str().unwrap());
    let uri = "/api/v1/projects/0f000000-0000-4000-8000-00000000000a/assets";
    let body = json!({ "assetId": "0f000000-0000-4000-8000-00000000000b", "sizeBytes": 10 });
    let refused = app
        .request(Method::POST, uri, &[("authorization", &bearer)], Some(body))
        .await;
    assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);

    let with = TestApp::with_config(app.db.clone(), common::config_with_storage(QUOTA));
    let meta = with.request(Method::GET, "/api/v1/meta", &[], None).await;
    assert_eq!(meta.body["audio"], true);
}
