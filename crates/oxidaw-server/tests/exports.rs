//! Server-side exports (ADR-0018 §6), against Postgres and a real S3 API.
//! Jobs are rendered by calling the worker's `run_once` directly, so no
//! test waits on the 2 s poll.

mod common;

use axum::http::{Method, StatusCode};
use common::{Reply, TestApp};
use oxidaw_server::exports::worker;
use oxidaw_server::storage::Storage;
use oxidaw_server::AppState;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

const PASSWORD: &str = "correct horse battery";
const FIXTURE: &str = include_str!("../../oxidaw-project/tests/fixtures/project-v8.json");
const FIXTURE_ASSET: &str = "4fb0d152-6d7e-4f90-8ba2-b3c4d5e6f708";

/// A real 16-bit stereo 44.1 kHz WAV of `frames` frames of a quiet tone.
fn tone(frames: usize) -> Vec<u8> {
    let data = frames * 4;
    let mut wav = Vec::with_capacity(44 + data);
    wav.extend(b"RIFF");
    wav.extend((36 + data as u32).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    wav.extend(1u16.to_le_bytes()); // PCM
    wav.extend(2u16.to_le_bytes());
    wav.extend(44_100u32.to_le_bytes());
    wav.extend((44_100u32 * 4).to_le_bytes());
    wav.extend(4u16.to_le_bytes());
    wav.extend(16u16.to_le_bytes());
    wav.extend(b"data");
    wav.extend((data as u32).to_le_bytes());
    for i in 0..frames {
        let s = ((i as f32 * 0.05).sin() * 8000.0) as i16;
        wav.extend(s.to_le_bytes());
        wav.extend(s.to_le_bytes());
    }
    wav
}

struct Fixture {
    app: TestApp,
    state: AppState,
    bearer: String,
    project: Uuid,
    asset: Uuid,
}

impl Fixture {
    async fn new(db: PgPool) -> Self {
        let config = common::config_with_storage(1 << 30);
        let storage = Storage::new(config.storage.clone().unwrap());
        storage
            .ensure_bucket()
            .await
            .expect("MinIO should be running");
        let state = AppState::new(db.clone(), &config);
        let app = TestApp::with_config(db, config);
        let bearer = Self::sign_up(&app, "ada@example.com").await;
        let (project, asset): (Uuid, Uuid) =
            sqlx::query_as("SELECT gen_random_uuid(), gen_random_uuid()")
                .fetch_one(&app.db)
                .await
                .unwrap();
        let f = Self {
            app,
            state,
            bearer,
            project,
            asset,
        };
        let saved = f.put_document(true).await;
        assert_eq!(saved.status, StatusCode::CREATED, "{:?}", saved.body);
        f
    }

    async fn sign_up(app: &TestApp, email: &str) -> String {
        let reply = app.register(email, PASSWORD).await;
        format!("Bearer {}", reply.body["accessToken"].as_str().unwrap())
    }

    /// Saves the fixture, or the same project with nothing on its tracks.
    async fn put_document(&self, with_clips: bool) -> Reply {
        let text = FIXTURE.replace(FIXTURE_ASSET, &self.asset.to_string());
        let mut doc: Value = serde_json::from_str(&text).unwrap();
        doc["id"] = self.project.to_string().into();
        doc["name"] = "Night drive — v2".into();
        if !with_clips {
            doc["assets"] = json!([]);
            doc["tracks"] = json!([]);
        }
        let uri = format!("/api/v1/projects/{}", self.project);
        let headers = [("authorization", self.bearer.as_str())];
        let mut h = headers.to_vec();
        // A replace needs the current revision.
        let etag = self
            .app
            .request(Method::GET, &uri, &headers, None)
            .await
            .headers
            .get("etag")
            .map(|v| v.to_str().unwrap().to_owned());
        if let Some(etag) = &etag {
            h.push(("if-match", etag));
        }
        self.app.request(Method::PUT, &uri, &h, Some(doc)).await
    }

    async fn api(&self, method: Method, uri: &str, body: Option<Value>) -> Reply {
        self.api_as(&self.bearer, method, uri, body).await
    }

    async fn api_as(&self, bearer: &str, method: Method, uri: &str, body: Option<Value>) -> Reply {
        self.app
            .request(method, uri, &[("authorization", bearer)], body)
            .await
    }

    /// Uploads `bytes` as the project's asset and checks it, so it's `ready`.
    async fn upload(&self, bytes: Vec<u8>) {
        let base = format!("/api/v1/projects/{}/assets", self.project);
        let started = self
            .api(
                Method::POST,
                &base,
                Some(json!({ "assetId": self.asset, "sizeBytes": bytes.len() })),
            )
            .await;
        assert_eq!(started.status, StatusCode::OK, "{:?}", started.body);
        let put = reqwest::Client::new()
            .put(started.body["url"].as_str().unwrap())
            .body(bytes)
            .send()
            .await
            .unwrap();
        assert!(put.status().is_success());
        let done = self
            .api(
                Method::POST,
                &format!("{base}/{}/complete", self.asset),
                None,
            )
            .await;
        assert_eq!(done.body, json!({ "status": "ready" }), "{:?}", done.body);
    }

    async fn export(&self, body: Value) -> Reply {
        let uri = format!("/api/v1/projects/{}/exports", self.project);
        self.api(Method::POST, &uri, Some(body)).await
    }
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_request_is_checked_before_it_is_queued(db: PgPool) {
    let f = Fixture::new(db).await;

    // The tail is 0 to 30 seconds.
    let long = f
        .export(json!({ "format": "wav16", "tailSeconds": 31 }))
        .await;
    assert_eq!(long.status, StatusCode::UNPROCESSABLE_ENTITY);
    let negative = f
        .export(json!({ "format": "wav16", "tailSeconds": -1 }))
        .await;
    assert_eq!(negative.status, StatusCode::UNPROCESSABLE_ENTITY);

    // The audio the project plays has to be in the account first.
    let missing = f.export(json!({ "format": "wav16" })).await;
    assert_eq!(missing.status, StatusCode::CONFLICT, "{:?}", missing.body);
    assert!(missing.body["detail"].as_str().unwrap().contains("Take 1"));

    // A project with nothing on its tracks has nothing to render.
    assert!(f.put_document(false).await.status.is_success());
    let empty = f.export(json!({ "format": "wav16" })).await;
    assert_eq!(empty.status, StatusCode::UNPROCESSABLE_ENTITY);

    // Unknown project, unknown format.
    let uri = format!("/api/v1/projects/{}/exports", Uuid::new_v4());
    let unknown = f
        .api(Method::POST, &uri, Some(json!({ "format": "wav16" })))
        .await;
    assert_eq!(unknown.status, StatusCode::NOT_FOUND);
    assert!(f
        .export(json!({ "format": "mp3" }))
        .await
        .status
        .is_client_error());
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn jobs_are_queued_listed_owned_limited_and_deleted(db: PgPool) {
    let f = Fixture::new(db).await;
    f.upload(tone(1000)).await;

    let created = f
        .export(json!({ "format": "flac24", "tailSeconds": 0.5 }))
        .await;
    assert_eq!(created.status, StatusCode::ACCEPTED, "{:?}", created.body);
    assert_eq!(created.body["status"], "pending");
    assert_eq!(created.body["format"], "flac24");
    assert_eq!(created.body["tailSeconds"], 0.5);
    // The name is the project's, saved with the format's extension.
    assert_eq!(created.body["fileName"], "Night drive — v2.flac");
    let id = created.body["id"].as_str().unwrap().to_owned();

    let one = f
        .api(Method::GET, &format!("/api/v1/exports/{id}"), None)
        .await;
    assert_eq!(one.status, StatusCode::OK);
    assert_eq!(one.body["id"], id.as_str());
    let list = f
        .api(
            Method::GET,
            &format!("/api/v1/projects/{}/exports", f.project),
            None,
        )
        .await;
    assert_eq!(list.body.as_array().unwrap().len(), 1);

    // Not finished: nothing to download yet.
    let early = f
        .api(Method::GET, &format!("/api/v1/exports/{id}/download"), None)
        .await;
    assert_eq!(early.status, StatusCode::CONFLICT);

    // Another account can't see it.
    let other = Fixture::sign_up(&f.app, "grace@example.com").await;
    for (method, path) in [
        (Method::GET, format!("/api/v1/exports/{id}")),
        (Method::GET, format!("/api/v1/exports/{id}/download")),
        (Method::DELETE, format!("/api/v1/exports/{id}")),
        (
            Method::GET,
            format!("/api/v1/projects/{}/exports", f.project),
        ),
    ] {
        let reply = f.api_as(&other, method, &path, None).await;
        assert_eq!(reply.status, StatusCode::NOT_FOUND, "{path}");
    }

    // Three unfinished at once is the most.
    for _ in 0..2 {
        let more = f.export(json!({ "format": "wav16" })).await;
        assert_eq!(more.status, StatusCode::ACCEPTED);
    }
    let fourth = f.export(json!({ "format": "wav16" })).await;
    assert_eq!(fourth.status, StatusCode::TOO_MANY_REQUESTS);

    let deleted = f
        .api(Method::DELETE, &format!("/api/v1/exports/{id}"), None)
        .await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT);
    assert_eq!(
        f.api(Method::GET, &format!("/api/v1/exports/{id}"), None)
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    // Room for another now.
    assert_eq!(
        f.export(json!({ "format": "wav16" })).await.status,
        StatusCode::ACCEPTED
    );
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_render_goes_from_upload_to_download(db: PgPool) {
    let f = Fixture::new(db).await;
    // The fixture's asset is 160 000 frames at 48 kHz: 147 000 at 44.1 kHz.
    f.upload(tone(147_000)).await;

    let created = f
        .export(json!({ "format": "wav16", "tailSeconds": 0 }))
        .await;
    assert_eq!(created.status, StatusCode::ACCEPTED, "{:?}", created.body);
    let id = created.body["id"].as_str().unwrap().to_owned();

    // The job keeps its own copy of the document: replacing the project
    // afterwards doesn't change what it renders.
    assert!(f.put_document(false).await.status.is_success());

    assert!(worker::run_once(&f.state).await.unwrap());
    assert!(!worker::run_once(&f.state).await.unwrap(), "queue is empty");

    let job = f
        .api(Method::GET, &format!("/api/v1/exports/{id}"), None)
        .await;
    assert_eq!(job.body["status"], "done", "{:?}", job.body);
    assert!(job.body["outputBytes"].as_i64().unwrap() > 44);
    assert!(job.body["finishedAtMs"].is_i64());

    let link = f
        .api(Method::GET, &format!("/api/v1/exports/{id}/download"), None)
        .await;
    assert_eq!(link.status, StatusCode::OK, "{:?}", link.body);
    let url = link.body["url"].as_str().unwrap();
    // The signed URL asks storage to save the file under the project's name.
    assert!(url.contains("response-content-disposition"));
    let response = reqwest::get(url).await.unwrap();
    assert!(response.status().is_success());
    let disposition = response.headers()["content-disposition"].to_str().unwrap();
    assert!(disposition.contains("filename*=UTF-8''Night%20drive%20%E2%80%94%20v2.wav"));
    let bytes = response.bytes().await.unwrap();
    assert_eq!(&bytes[..4], b"RIFF");
    assert_eq!(
        bytes.len() as i64,
        job.body["outputBytes"].as_i64().unwrap()
    );

    // Deleting the export deletes the file.
    let (owner,): (Uuid,) = sqlx::query_as("SELECT owner_id FROM render_jobs")
        .fetch_one(&f.app.db)
        .await
        .unwrap();
    let key = Storage::export_key(owner, id.parse().unwrap(), "wav");
    let gone = f
        .api(Method::DELETE, &format!("/api/v1/exports/{id}"), None)
        .await;
    assert_eq!(gone.status, StatusCode::NO_CONTENT);
    assert_eq!(
        reqwest::get(url).await.unwrap().status(),
        reqwest::StatusCode::NOT_FOUND,
        "{key} should be deleted"
    );
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_file_that_cant_be_decoded_fails_the_job_at_once(db: PgPool) {
    let f = Fixture::new(db).await;
    // Passes the upload check (a WAV header) but isn't audio.
    let mut junk = b"RIFF\x24\x00\x00\x00WAVEfmt ".to_vec();
    junk.resize(1000, 0);
    f.upload(junk).await;

    let created = f.export(json!({ "format": "wav16" })).await;
    let id = created.body["id"].as_str().unwrap().to_owned();
    assert!(worker::run_once(&f.state).await.unwrap());

    let job = f
        .api(Method::GET, &format!("/api/v1/exports/{id}"), None)
        .await;
    assert_eq!(job.body["status"], "failed", "{:?}", job.body);
    assert!(job.body["error"].is_string());
    // One claim only: a bad file isn't retried.
    let (attempts,): (i32,) = sqlx::query_as("SELECT attempts FROM render_jobs")
        .fetch_one(&f.app.db)
        .await
        .unwrap();
    assert_eq!(attempts, 1);
    let download = f
        .api(Method::GET, &format!("/api/v1/exports/{id}/download"), None)
        .await;
    assert_eq!(download.status, StatusCode::CONFLICT);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn stale_jobs_are_requeued_and_old_ones_swept(db: PgPool) {
    let f = Fixture::new(db).await;
    f.upload(tone(1000)).await;
    for _ in 0..3 {
        assert_eq!(
            f.export(json!({ "format": "wav16" })).await.status,
            StatusCode::ACCEPTED
        );
    }
    // One worker died mid-render, one has died three times, one finished long ago.
    sqlx::query(
        "UPDATE render_jobs SET status = CASE \
             WHEN id = (SELECT id FROM render_jobs ORDER BY id LIMIT 1) THEN 'running' \
             WHEN id = (SELECT id FROM render_jobs ORDER BY id OFFSET 1 LIMIT 1) THEN 'running' \
             ELSE 'done' END, \
         attempts = CASE WHEN id = (SELECT id FROM render_jobs ORDER BY id OFFSET 1 LIMIT 1) \
             THEN 3 ELSE 1 END, \
         heartbeat_at = now() - interval '1 hour', \
         finished_at = CASE WHEN status = 'pending' THEN now() - interval '8 days' END",
    )
    .execute(&f.app.db)
    .await
    .unwrap();

    worker::maintenance(&f.state).await.unwrap();

    let rows: Vec<(String, i32)> =
        sqlx::query_as("SELECT status, attempts FROM render_jobs ORDER BY id")
            .fetch_all(&f.app.db)
            .await
            .unwrap();
    let statuses: Vec<&str> = rows.iter().map(|(s, _)| s.as_str()).collect();
    assert!(statuses.contains(&"pending"), "requeued: {rows:?}");
    assert!(statuses.contains(&"failed"), "gave up: {rows:?}");
    assert_eq!(rows.len(), 2, "the old finished job was swept: {rows:?}");
}
