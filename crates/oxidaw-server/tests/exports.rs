//! Server-side exports (ADR-0018 §6). The job flow against a real database,
//! and the render itself against MinIO, like the asset tests.

mod common;

use axum::http::{Method, StatusCode};
use common::{Reply, TestApp};
use oxidaw_server::exports::{self, JobStatus};
use oxidaw_server::storage::Storage;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;

const PASSWORD: &str = "correct horse battery";
const FIXTURE: &str = include_str!("../../oxidaw-project/tests/fixtures/project-v8.json");
const FIXTURE_ASSET: &str = "4fb0d152-6d7e-4f90-8ba2-b3c4d5e6f708";
const QUOTA: i64 = 1 << 20;

/// A real 16-bit mono WAV of a quiet sine, so the renderer's decoder
/// accepts it and the render has something to play.
fn wav(frames: usize) -> Vec<u8> {
    let samples: Vec<i16> = (0..frames)
        .map(|i| ((i as f64 * 0.05).sin() * 8000.0) as i16)
        .collect();
    let data = samples.len() * 2;
    let mut bytes = Vec::with_capacity(44 + data);
    bytes.extend(b"RIFF");
    bytes.extend(((36 + data) as u32).to_le_bytes());
    bytes.extend(b"WAVEfmt ");
    bytes.extend(16u32.to_le_bytes()); // fmt chunk size
    bytes.extend(1u16.to_le_bytes()); // PCM
    bytes.extend(1u16.to_le_bytes()); // mono
    bytes.extend(48_000u32.to_le_bytes());
    bytes.extend(96_000u32.to_le_bytes()); // byte rate
    bytes.extend(2u16.to_le_bytes()); // block align
    bytes.extend(16u16.to_le_bytes()); // bits
    bytes.extend(b"data");
    bytes.extend((data as u32).to_le_bytes());
    for sample in samples {
        bytes.extend(sample.to_le_bytes());
    }
    bytes
}

struct Account {
    app: TestApp,
    bearer: String,
    project: Uuid,
    asset: Uuid,
}

impl Account {
    async fn new(db: PgPool, with_storage: bool) -> Self {
        let config = if with_storage {
            common::config_with_storage(QUOTA)
        } else {
            common::config()
        };
        let app = TestApp::with_config(db, config);
        let reply = app.register("ada@example.com", PASSWORD).await;
        let bearer = format!("Bearer {}", reply.body["accessToken"].as_str().unwrap());
        let (project, asset): (Uuid, Uuid) =
            sqlx::query_as("SELECT gen_random_uuid(), gen_random_uuid()")
                .fetch_one(&app.db)
                .await
                .unwrap();
        let this = Self {
            app,
            bearer,
            project,
            asset,
        };
        this.put_document(true).await;
        this
    }

    /// Saves the fixture document, referring to `self.asset`.
    async fn put_document(&self, with_asset: bool) {
        let fixture = FIXTURE.replace(FIXTURE_ASSET, &self.asset.to_string());
        let mut doc: Value = serde_json::from_str(&fixture).unwrap();
        doc["id"] = self.project.to_string().into();
        doc["name"] = json!("Fixture song");
        if !with_asset {
            doc["assets"] = json!([]);
            doc["tracks"] = json!([]);
        }
        // No `If-Match`: this creates the project.
        let created = self
            .app
            .request(
                Method::PUT,
                &format!("/api/v1/projects/{}", self.project),
                &[("authorization", self.bearer.as_str())],
                Some(doc),
            )
            .await;
        assert_eq!(created.status, StatusCode::CREATED, "{:?}", created.body);
    }

    async fn call(&self, method: Method, path: &str, body: Option<Value>) -> Reply {
        let uri = format!("/api/v1/projects/{}{path}", self.project);
        let headers = [("authorization", self.bearer.as_str())];
        self.app.request(method, &uri, &headers, body).await
    }

    async fn export(&self, body: Value) -> Reply {
        self.call(Method::POST, "/exports", Some(body)).await
    }

    async fn job(&self, id: Uuid) -> Reply {
        self.app
            .request(
                Method::GET,
                &format!("/api/v1/exports/{id}"),
                &[("authorization", self.bearer.as_str())],
                None,
            )
            .await
    }

    async fn download(&self, id: Uuid) -> Reply {
        self.app
            .request(
                Method::GET,
                &format!("/api/v1/exports/{id}/download"),
                &[("authorization", self.bearer.as_str())],
                None,
            )
            .await
    }

    async fn erase(&self, id: Uuid) -> Reply {
        self.app
            .request(
                Method::DELETE,
                &format!("/api/v1/exports/{id}"),
                &[("authorization", self.bearer.as_str())],
                None,
            )
            .await
    }

    /// Uploads a real WAV for the project's one asset, through the same
    /// presigned-URL path a browser uses.
    async fn upload_asset(&self, bytes: Vec<u8>) {
        let storage = self.storage();
        storage.ensure_bucket().await.unwrap();
        let started = self
            .call(
                Method::POST,
                "/assets",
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
        assert!(put.status().is_success(), "{put:?}");
        let done = self
            .call(
                Method::POST,
                &format!("/assets/{}/complete", self.asset),
                None,
            )
            .await;
        assert_eq!(done.body["status"], "ready", "{:?}", done.body);
    }

    /// The bucket these tests upload to.
    fn storage(&self) -> &Storage {
        self.app.state.storage.as_deref().unwrap()
    }
}

/// A second account, for the ownership checks.
async fn other_account(app: &TestApp) -> String {
    let reply = app.register("bob@example.com", PASSWORD).await;
    format!("Bearer {}", reply.body["accessToken"].as_str().unwrap())
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_server_without_storage_doesnt_offer_exports(db: PgPool) {
    let account = Account::new(db, false).await;
    let meta = account
        .app
        .request(Method::GET, "/api/v1/meta", &[], None)
        .await;
    assert_eq!(meta.body["exports"], false);

    let reply = account.export(json!({ "format": "wav24" })).await;
    assert_eq!(reply.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(reply.body["detail"], "this server doesn't render exports");
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn queueing_an_export_names_the_current_revision(db: PgPool) {
    let account = Account::new(db, true).await;
    let meta = account
        .app
        .request(Method::GET, "/api/v1/meta", &[], None)
        .await;
    assert_eq!(meta.body["exports"], true);

    let queued = account.export(json!({ "format": "wav24" })).await;
    assert_eq!(queued.status, StatusCode::ACCEPTED, "{:?}", queued.body);
    assert_eq!(queued.body["status"], "pending");
    assert_eq!(queued.body["revision"], 1);
    assert_eq!(queued.body["format"], "wav24");
    assert_eq!(queued.body["tailSeconds"], 2.0);
    assert_eq!(queued.body["attempts"], 0);
    assert!(queued.body["error"].is_null());
    assert!(queued.body["startedAtMs"].is_null());
    let id = Uuid::parse_str(queued.body["id"].as_str().unwrap()).unwrap();

    // Reading it back, and listing it, say the same thing.
    assert_eq!(account.job(id).await.body["status"], "pending");
    let list = account.call(Method::GET, "/exports", None).await;
    assert_eq!(list.status, StatusCode::OK);
    assert_eq!(list.body.as_array().unwrap().len(), 1);
    assert_eq!(list.body[0]["id"], id.to_string());

    // A tail is in seconds on the wire and milliseconds on the row.
    let tailed = account
        .export(json!({ "format": "flac16", "tailSeconds": 0.5 }))
        .await;
    assert_eq!(tailed.body["tailSeconds"], 0.5);
    let tail_ms: i64 = sqlx::query_scalar("SELECT tail_ms FROM render_jobs WHERE id = $1")
        .bind(Uuid::parse_str(tailed.body["id"].as_str().unwrap()).unwrap())
        .fetch_one(&account.app.db)
        .await
        .unwrap();
    assert_eq!(tail_ms, 500);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_bad_format_or_tail_is_refused_before_the_job_exists(db: PgPool) {
    let account = Account::new(db, true).await;
    for body in [
        json!({ "format": "mp3" }),
        json!({ "format": "WAV24" }),
        json!({ "format": "wav24", "tailSeconds": 30.5 }),
        json!({ "format": "wav24", "tailSeconds": -1.0 }),
    ] {
        let reply = account.export(body.clone()).await;
        assert_eq!(
            reply.status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "{body} should be refused"
        );
    }
    // Nothing was written, so the limit isn't spent on a bad request.
    assert_eq!(
        account.call(Method::GET, "/exports", None).await.body,
        json!([])
    );
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn an_account_can_only_have_three_unfinished_exports(db: PgPool) {
    let account = Account::new(db, true).await;
    for _ in 0..exports::MAX_UNFINISHED_JOBS {
        assert_eq!(
            account.export(json!({ "format": "wav24" })).await.status,
            StatusCode::ACCEPTED
        );
    }
    let refused = account.export(json!({ "format": "wav24" })).await;
    assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);

    // A finished job isn't one of the three.
    sqlx::query(
        "UPDATE render_jobs SET status = 'done', finished_at = now() WHERE status = 'pending'",
    )
    .execute(&account.app.db)
    .await
    .unwrap();
    assert_eq!(
        account.export(json!({ "format": "wav24" })).await.status,
        StatusCode::ACCEPTED
    );
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn jobs_are_private_to_their_account(db: PgPool) {
    let account = Account::new(db, true).await;
    let queued = account.export(json!({ "format": "wav24" })).await;
    let id = queued.body["id"].as_str().unwrap();
    let bob = other_account(&account.app).await;
    let headers = [("authorization", bob.as_str())];

    for (method, path) in [
        (Method::GET, format!("/api/v1/exports/{id}")),
        (Method::GET, format!("/api/v1/exports/{id}/download")),
        (Method::DELETE, format!("/api/v1/exports/{id}")),
    ] {
        let reply = account.app.request(method, &path, &headers, None).await;
        assert_eq!(reply.status, StatusCode::NOT_FOUND, "{path}");
    }
    // Ada's project list is not readable by Bob either.
    let reply = account
        .app
        .request(
            Method::GET,
            &format!("/api/v1/projects/{}/exports", account.project),
            &headers,
            None,
        )
        .await;
    assert_eq!(reply.status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_project_with_no_jobs_is_still_a_project(db: PgPool) {
    let account = Account::new(db, true).await;
    let empty = account.call(Method::GET, "/exports", None).await;
    assert_eq!(empty.status, StatusCode::OK);
    assert_eq!(empty.body, json!([]));

    // Someone else's project is a 404, not an empty list.
    let bob = other_account(&account.app).await;
    let reply = account
        .app
        .request(
            Method::GET,
            &format!("/api/v1/projects/{}/exports", account.project),
            &[("authorization", bob.as_str())],
            None,
        )
        .await;
    assert_eq!(reply.status, StatusCode::NOT_FOUND);

    // And so is queueing against it.
    let reply = account
        .app
        .request(
            Method::POST,
            &format!("/api/v1/projects/{}/exports", account.project),
            &[("authorization", bob.as_str())],
            Some(json!({ "format": "wav24" })),
        )
        .await;
    assert_eq!(reply.status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_job_renders_and_offers_a_named_download(db: PgPool) {
    let account = Account::new(db, true).await;
    account.upload_asset(wav(48_000)).await;
    let queued = account.export(json!({ "format": "wav24" })).await;
    let id = Uuid::parse_str(queued.body["id"].as_str().unwrap()).unwrap();

    // Not until it's done.
    assert_eq!(account.download(id).await.status, StatusCode::CONFLICT);

    let claimed = exports::claim(&account.app.state).await.unwrap();
    let claimed = claimed.expect("the queued job is there to claim");
    assert_eq!(claimed.id, id);
    // Nothing else is waiting.
    assert!(exports::claim(&account.app.state).await.unwrap().is_none());
    exports::run(&account.app.state, claimed).await;

    let done = account.job(id).await;
    assert_eq!(done.body["status"], "done", "{:?}", done.body);
    assert_eq!(done.body["attempts"], 1);
    assert!(done.body["error"].is_null());
    assert!(done.body["startedAtMs"].is_i64());
    assert!(done.body["finishedAtMs"].is_i64());
    let bytes = done.body["outputBytes"].as_i64().unwrap();
    assert!(
        bytes > 100_000,
        "a second of audio is bigger than that: {bytes}"
    );

    // The file is really in the bucket, and it is a WAV.
    let storage = account.storage();
    let key = format!(
        "exports/{}/{id}.wav",
        owner_of(&account.app, account.project).await
    );
    let stored = storage.get(&key).await.unwrap();
    assert_eq!(stored.len() as i64, bytes);
    assert_eq!(&stored[..4], b"RIFF");
    assert_eq!(&stored[8..12], b"WAVE");

    // The download URL says what the file is called.
    let download = account.download(id).await;
    assert_eq!(download.status, StatusCode::OK);
    assert_eq!(download.body["filename"], "Fixture song.wav");
    assert_eq!(download.body["expiresIn"], 900);
    let url = download.body["url"].as_str().unwrap();
    assert!(url.contains("response-content-disposition"), "{url}");
    assert!(url.starts_with("http://localhost:9000/"), "{url}");

    // Following it really does download the render.
    let fetched = reqwest::get(url).await.unwrap();
    assert!(fetched.status().is_success());
    let disposition = fetched.headers()["content-disposition"].to_str().unwrap();
    assert_eq!(disposition, "attachment; filename=\"Fixture song.wav\"");
    assert_eq!(fetched.bytes().await.unwrap().to_vec(), stored);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn an_export_needs_its_audio(db: PgPool) {
    let account = Account::new(db, true).await;
    // The document refers to an asset that was never uploaded.
    let queued = account.export(json!({ "format": "wav24" })).await;
    let id = Uuid::parse_str(queued.body["id"].as_str().unwrap()).unwrap();
    let claimed = exports::claim(&account.app.state).await.unwrap().unwrap();
    exports::run(&account.app.state, claimed).await;

    let failed = account.job(id).await;
    assert_eq!(failed.body["status"], "failed");
    let error = failed.body["error"].as_str().unwrap();
    assert!(error.contains("haven't been uploaded"), "{error}");
    // It says which file, as the browser's export does.
    assert!(error.contains("take-1.wav"), "{error}");
    assert_eq!(account.download(id).await.status, StatusCode::CONFLICT);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn deleting_an_export_removes_its_file(db: PgPool) {
    let account = Account::new(db, true).await;
    account.upload_asset(wav(48_000)).await;
    let queued = account.export(json!({ "format": "wav16" })).await;
    let id = Uuid::parse_str(queued.body["id"].as_str().unwrap()).unwrap();
    let claimed = exports::claim(&account.app.state).await.unwrap().unwrap();
    exports::run(&account.app.state, claimed).await;
    let storage = account.storage();
    let key = format!(
        "exports/{}/{id}.wav",
        owner_of(&account.app, account.project).await
    );
    assert!(storage.size(&key).await.unwrap().is_some());

    // Still rendering can't be cancelled.
    sqlx::query("UPDATE render_jobs SET status = 'running' WHERE id = $1")
        .bind(id)
        .execute(&account.app.db)
        .await
        .unwrap();
    assert_eq!(account.erase(id).await.status, StatusCode::CONFLICT);
    assert!(storage.size(&key).await.unwrap().is_some());

    sqlx::query("UPDATE render_jobs SET status = 'done' WHERE id = $1")
        .bind(id)
        .execute(&account.app.db)
        .await
        .unwrap();
    assert_eq!(account.erase(id).await.status, StatusCode::NO_CONTENT);
    assert_eq!(account.job(id).await.status, StatusCode::NOT_FOUND);
    assert_eq!(storage.size(&key).await.unwrap(), None);
    // Deleting it twice is a 404, and the file is already gone.
    assert_eq!(account.erase(id).await.status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn deleting_a_project_deletes_its_exports(db: PgPool) {
    let account = Account::new(db, true).await;
    account.upload_asset(wav(48_000)).await;
    let queued = account.export(json!({ "format": "wav24" })).await;
    let id = Uuid::parse_str(queued.body["id"].as_str().unwrap()).unwrap();
    let claimed = exports::claim(&account.app.state).await.unwrap().unwrap();
    exports::run(&account.app.state, claimed).await;
    let storage = account.storage();
    let key = format!(
        "exports/{}/{id}.wav",
        owner_of(&account.app, account.project).await
    );
    assert!(storage.size(&key).await.unwrap().is_some());

    let deleted = account
        .app
        .request(
            Method::DELETE,
            &format!("/api/v1/projects/{}", account.project),
            &[("authorization", account.bearer.as_str())],
            None,
        )
        .await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT);
    // The row cascades; the file would not have, without reading the keys
    // before the delete.
    assert_eq!(account.job(id).await.status, StatusCode::NOT_FOUND);
    assert_eq!(storage.size(&key).await.unwrap(), None);
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_dead_worker_is_claimed_again_until_the_attempts_run_out(db: PgPool) {
    let account = Account::new(db, true).await;
    let queued = account.export(json!({ "format": "wav24" })).await;
    let id = Uuid::parse_str(queued.body["id"].as_str().unwrap()).unwrap();
    exports::claim(&account.app.state).await.unwrap().unwrap();
    assert_eq!(account.job(id).await.body["status"], "running");

    // A live heartbeat is left alone.
    exports::reclaim_stale(&account.app.state).await.unwrap();
    assert_eq!(account.job(id).await.body["status"], "running");

    // A worker that died is claimed again, and again, until the attempts
    // run out. A claim is what counts as an attempt: the one at the top of
    // this test is the first.
    let mut attempt = 1;
    loop {
        // A dead worker's heartbeat stops.
        sqlx::query(
            "UPDATE render_jobs SET heartbeat_at = now() - interval '1 hour' WHERE id = $1",
        )
        .bind(id)
        .execute(&account.app.db)
        .await
        .unwrap();
        exports::reclaim_stale(&account.app.state).await.unwrap();
        let job = account.job(id).await;
        if attempt == exports::MAX_ATTEMPTS {
            assert_eq!(job.body["status"], "failed", "{:?}", job.body);
            break;
        }
        assert_eq!(job.body["status"], "pending", "{:?}", job.body);
        assert_eq!(job.body["error"], "the worker stopped; trying again");
        // A new worker takes it, which is the next attempt.
        attempt += 1;
        let claimed = exports::claim(&account.app.state).await.unwrap().unwrap();
        assert_eq!(claimed.attempts, attempt);
    }
    // The last one says why.
    let error = account.job(id).await.body["error"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(error.contains("ran out of attempts"), "{error}");
    // And a failed job isn't offered again.
    assert!(exports::claim(&account.app.state).await.unwrap().is_none());
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_worker_whose_job_it_lost_does_not_finish_it(db: PgPool) {
    let account = Account::new(db, true).await;
    let queued = account.export(json!({ "format": "wav24" })).await;
    let id = Uuid::parse_str(queued.body["id"].as_str().unwrap()).unwrap();

    // A worker claims the job and gets to work on it.
    let lost = exports::claim(&account.app.state).await.unwrap().unwrap();
    // While it renders, that worker stops looking alive, so the job is taken
    // back and given to somebody else.
    sqlx::query("UPDATE render_jobs SET heartbeat_at = now() - interval '1 hour' WHERE id = $1")
        .bind(id)
        .execute(&account.app.db)
        .await
        .unwrap();
    exports::reclaim_stale(&account.app.state).await.unwrap();
    let kept = exports::claim(&account.app.state).await.unwrap().unwrap();
    assert_eq!(kept.attempts, lost.attempts + 1);

    // Its render finishes, minutes later, on a claim that is no longer
    // current. It must not write: the attempt that owns the job now has the
    // last word, so the file this one uploaded is the one that is offered.
    let stale_key = format!("exports/{}/{}.wav", lost.owner_id, lost.id);
    assert!(!exports::record(
        &account.app.state,
        &lost,
        JobStatus::Done,
        Some(stale_key),
        Some(3),
        None,
    )
    .await
    .unwrap());
    // The row is untouched: still running, with nothing to download. The
    // key is a private one, so this reads the row rather than the API.
    let (status, key, bytes) = row(&account.app.db, id).await;
    assert_eq!(status, "running");
    assert_eq!(key, None);
    assert_eq!(bytes, None);

    // The worker that owns it does finish it, and the row says so.
    let key = format!("exports/{}/{}.wav", kept.owner_id, kept.id);
    assert!(exports::record(
        &account.app.state,
        &kept,
        JobStatus::Done,
        Some(key.clone()),
        Some(3),
        None,
    )
    .await
    .unwrap());
    let (status, written, bytes) = row(&account.app.db, id).await;
    assert_eq!(status, "done");
    assert_eq!(written.as_deref(), Some(key.as_str()));
    assert_eq!(bytes, Some(3));
    let job = account.job(id).await;
    assert_eq!(job.body["outputBytes"], 3, "{:?}", job.body);
}

/// A job's status and where its file is, straight from the row.
async fn row(db: &PgPool, id: Uuid) -> (String, Option<String>, Option<i64>) {
    sqlx::query_as("SELECT status, output_key, output_bytes FROM render_jobs WHERE id = $1")
        .bind(id)
        .fetch_one(db)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn the_sweep_keeps_recent_jobs_and_takes_old_ones(db: PgPool) {
    let account = Account::new(db, true).await;
    let mut ids = Vec::new();
    for _ in 0..3 {
        let queued = account.export(json!({ "format": "wav24" })).await;
        ids.push(Uuid::parse_str(queued.body["id"].as_str().unwrap()).unwrap());
    }
    // Two are old enough to go, one is not; a pending job is never swept.
    sqlx::query(
        "UPDATE render_jobs SET status = 'done', finished_at = now() - interval '8 days', \
         output_key = 'exports/somebody/old.wav' WHERE id = $1",
    )
    .bind(ids[0])
    .execute(&account.app.db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE render_jobs SET status = 'done', finished_at = now() - interval '8 days', \
         output_key = 'exports/somebody/older.wav' WHERE id = $1",
    )
    .bind(ids[1])
    .execute(&account.app.db)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE render_jobs SET status = 'done', finished_at = now(), \
         output_key = 'exports/somebody/recent.wav' WHERE id = $1",
    )
    .bind(ids[2])
    .execute(&account.app.db)
    .await
    .unwrap();

    exports::sweep(&account.app.state, 7).await.unwrap();
    assert_eq!(left(&account.app).await, vec![ids[2].to_string()]);

    // The same rows survive a longer retention period.
    sqlx::query("UPDATE render_jobs SET status = 'done', finished_at = now() - interval '8 days'")
        .execute(&account.app.db)
        .await
        .unwrap();
    exports::sweep(&account.app.state, 30).await.unwrap();
    assert_eq!(left(&account.app).await, vec![ids[2].to_string()]);
}

/// The job ids still stored, in order.
async fn left(app: &TestApp) -> Vec<String> {
    sqlx::query_scalar("SELECT id::text FROM render_jobs ORDER BY id")
        .fetch_all(&app.db)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "oxidaw_server::MIGRATOR")]
async fn a_job_renders_the_revision_it_named(db: PgPool) {
    let account = Account::new(db, true).await;
    let state = &account.app.state;

    // Revision 1 is current, so it is read from the project itself.
    let one = exports::document_at(state, account.project, 1)
        .await
        .unwrap();
    assert!(one.contains("Fixture song"), "{one}");

    // An upload lands, so revision 1 is only in the history now. A job
    // queued before it still renders what the account saw.
    let mut doc: Value = serde_json::from_str(&one).unwrap();
    doc["name"] = json!("Renamed song");
    let updated = account
        .app
        .request(
            Method::PUT,
            &format!("/api/v1/projects/{}", account.project),
            &[
                ("authorization", account.bearer.as_str()),
                ("if-match", "\"1\""),
            ],
            Some(doc),
        )
        .await;
    assert_eq!(updated.status, StatusCode::OK, "{:?}", updated.body);
    assert_eq!(updated.body["revision"], 2);

    let one = exports::document_at(state, account.project, 1)
        .await
        .unwrap();
    assert!(one.contains("Fixture song"), "{one}");
    let two = exports::document_at(state, account.project, 2)
        .await
        .unwrap();
    assert!(two.contains("Renamed song"), "{two}");

    // A revision the history has since dropped says so, rather than
    // quietly rendering something else.
    let gone = exports::document_at(state, account.project, 99)
        .await
        .unwrap_err();
    assert!(gone.contains("no longer stored"), "{gone}");
    assert!(gone.contains('9'), "{gone}");
}

async fn owner_of(app: &TestApp, project: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT owner_id FROM projects WHERE id = $1")
        .bind(project)
        .fetch_one(&app.db)
        .await
        .unwrap()
}
