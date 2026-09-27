//! Server-side exports (ADR-0018 §6).
//! 
//! Rendering happens in `oxidaw-render`, the same code the browser runs as
//! wasm, so a file rendered here and one exported from the dialog are the
//! same render (the parity test pins that). The difference is where the
//! audio comes from and where it runs: the server reads the project's
//! objects out of storage, and a long render doesn't block a page.
//!
//! A job names the revision it renders, so an upload landing mid-render
//! can't change what comes out. It is picked up by a worker through
//! `FOR UPDATE SKIP LOCKED`, which is what lets several instances share the
//! queue without a broker, and a worker that dies is reclaimed by its stale
//! heartbeat rather than leaving the job running forever.
//!
//! Outputs are temporary (ADR-0018 §6): [`sweep`] deletes a finished job
//! and its file a week later, and they never count against the account's
//! storage quota.

use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{ApiError, Json, Problem};
use crate::storage::{Storage, URL_LIFETIME};
use crate::AppState;

/// Unfinished jobs one account may have. Enough to queue a few while one
/// renders, few enough that an account can't hold every worker.
pub const MAX_UNFINISHED_JOBS: i64 = 3;
/// How often a worker looks for a job to claim.
const POLL: Duration = Duration::from_millis(500);
/// How often a worker checks for a shutdown signal.
const SHUTDOWN_CHECK: Duration = Duration::from_millis(100);
/// A `running` job whose heartbeat is older than this has lost its worker
/// and is claimed again. Longer than [`HEARTBEAT`], so only a worker that
/// is really gone loses its job.
const STALE_HEARTBEAT: Duration = Duration::from_secs(10 * 60);
/// How often a running worker says it's still alive.
const HEARTBEAT: Duration = Duration::from_secs(30);
/// Claims before a job is given up on.
pub const MAX_ATTEMPTS: i32 = 3;
/// How long a worker waits for the database to come back up.
const DB_RETRY: Duration = Duration::from_secs(5);
/// How often stale jobs are reclaimed.
const RECLAIM: Duration = Duration::from_secs(60);
/// How often finished jobs are swept.
const SWEEP: Duration = Duration::from_secs(60 * 60);

/// The name a project's file is downloaded as, when it has none of its own.
const FALLBACK_NAME: &str = "export";

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NewJob {
    /// `wav16`, `wav24`, `wav32f`, `flac16` or `flac24`, as in the CLI and
    /// the browser's dialog.
    pub format: String,
    /// Seconds after the last clip, for delay and reverb to ring out.
    /// [`oxidaw_render::DEFAULT_TAIL_SECONDS`] by default, at most
    /// [`oxidaw_render::MAX_TAIL_SECONDS`].
    #[serde(default)]
    pub tail_seconds: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    /// Waiting for a worker.
    Pending,
    /// A worker is rendering it.
    Running,
    /// Rendered; the file is there to download.
    Done,
    /// Gave up after `MAX_ATTEMPTS`, or the render itself failed.
    Failed,
}

impl JobStatus {
    /// Whether the job still occupies one of the account's
    /// [`MAX_UNFINISHED_JOBS`].
    fn unfinished(self) -> bool {
        matches!(self, Self::Pending | Self::Running)
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }

    fn parse(status: &str) -> Self {
        match status {
            "running" => Self::Running,
            "done" => Self::Done,
            "failed" => Self::Failed,
            _ => Self::Pending,
        }
    }
}

/// A render job as the client sees it.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: Uuid,
    pub project_id: Uuid,
    /// The project revision this renders.
    pub revision: i64,
    pub format: String,
    /// Seconds of tail, for a display next to the format.
    pub tail_seconds: f64,
    pub status: JobStatus,
    /// Why it failed, when it did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub attempts: i32,
    /// The file's size, once it is done.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_bytes: Option<i64>,
    /// When it was asked for, and how far it has got. Unix epoch
    /// milliseconds, like the rest of the API.
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<i64>,
}

/// Where to download a finished job from.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobDownload {
    pub url: String,
    pub expires_in: u64,
    /// The name the file arrives as, which the URL also sets.
    pub filename: String,
}

/// The row as it comes out of the database. Timestamps are read as epoch
/// milliseconds so the API doesn't leak SQL into the JSON. The column list
/// is spelled out in each query because sqlx only takes SQL literals.
#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    project_id: Uuid,
    revision: i64,
    format: String,
    tail_ms: i64,
    status: String,
    error: Option<String>,
    attempts: i32,
    output_bytes: Option<i64>,
    created_at_ms: i64,
    started_at_ms: Option<i64>,
    finished_at_ms: Option<i64>,
}

impl From<Row> for Job {
    fn from(row: Row) -> Self {
        Self {
            id: row.id,
            project_id: row.project_id,
            revision: row.revision,
            format: row.format,
            tail_seconds: row.tail_ms as f64 / 1000.0,
            status: JobStatus::parse(&row.status),
            error: row.error,
            attempts: row.attempts,
            output_bytes: row.output_bytes,
            created_at_ms: row.created_at_ms,
            started_at_ms: row.started_at_ms,
            finished_at_ms: row.finished_at_ms,
        }
    }
}

/// The job a worker is about to render.
#[derive(Debug, sqlx::FromRow)]
pub struct Claim {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub project_id: Uuid,
    pub revision: i64,
    pub format: String,
    pub tail_ms: i64,
    /// Which claim this is, so a log line shows a retry as one.
    pub attempts: i32,
}

/// `exports/<owner>/<job>.<ext>`: not under the project, because an export
/// isn't project audio and the project quota doesn't count it.
fn output_key(owner: Uuid, job: Uuid, extension: &str) -> String {
    format!("exports/{owner}/{job}.{extension}")
}

/// `<project name>.<ext>`, safe to put in a `Content-Disposition` header
/// and in a filesystem: no path separators, no quotes, nothing a browser
/// would read as an instruction.
fn filename(name: &str, extension: &str) -> String {
    let stem: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | '"' | '\0' => '-',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    let stem = stem.trim().trim_matches('.').trim();
    let stem: String = stem.chars().take(80).collect();
    let stem = stem.trim();
    if stem.is_empty() {
        format!("{FALLBACK_NAME}.{extension}")
    } else {
        format!("{stem}.{extension}")
    }
}

fn storage(state: &AppState) -> Result<&Storage, ApiError> {
    state
        .storage
        .as_deref()
        .ok_or(ApiError::Unavailable("this server doesn't store audio"))
}

/// A format name this server accepts, checked against the renderer's own
/// list so the two can't drift.
fn format(name: &str) -> Result<oxidaw_render::Format, ApiError> {
    name.parse()
        .map_err(|message: String| ApiError::Validation(message))
}

/// The tail in milliseconds, from the request's seconds.
fn tail_ms(seconds: Option<f64>) -> Result<i64, ApiError> {
    let seconds = seconds.unwrap_or(oxidaw_render::DEFAULT_TAIL_SECONDS);
    if !seconds.is_finite() || !(0.0..=oxidaw_render::MAX_TAIL_SECONDS).contains(&seconds) {
        return Err(ApiError::Validation(format!(
            "the tail must be 0 to {} seconds",
            oxidaw_render::MAX_TAIL_SECONDS
        )));
    }
    Ok((seconds * 1000.0).round() as i64)
}

/// Asks for a render of the project's current revision. The revision is
/// recorded now so an upload that lands while the worker is busy can't
/// change what is rendered.
#[utoipa::path(
    post, path = "/api/v1/projects/{id}/exports", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    request_body = NewJob,
    responses(
        (status = 202, body = Job),
        (status = 404, body = Problem, content_type = "application/problem+json"),
        (status = 422, description = "Unknown format, or a tail outside 0 to 30 s", body = Problem, content_type = "application/problem+json"),
        (status = 429, description = "Three unfinished jobs already", body = Problem, content_type = "application/problem+json"),
        (status = 503, description = "This server doesn't render", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Path(project): Path<Uuid>,
    Json(request): Json<NewJob>,
) -> Result<(StatusCode, Json<Job>), ApiError> {
    if !state.exports {
        return Err(ApiError::Unavailable("this server doesn't render exports"));
    }
    // Validate before anything is written, so a bad format doesn't occupy
    // one of the account's three slots.
    format(&request.format)?;
    let tail_ms = tail_ms(request.tail_seconds)?;

    let mut tx = state.db.begin().await?;
    // One unfinished-job check at a time per account, as with the quota.
    sqlx::query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE")
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    let owned: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM projects WHERE id = $1 AND owner_id = $2")
            .bind(project)
            .bind(user.id)
            .fetch_optional(&mut *tx)
            .await?;
    owned.ok_or(ApiError::NotFound)?;
    // Counted here rather than in SQL so `unfinished` stays the one
    // definition of what counts; an account has a handful of jobs at most.
    let statuses: Vec<String> =
        sqlx::query_scalar("SELECT status FROM render_jobs WHERE owner_id = $1")
            .bind(user.id)
            .fetch_all(&mut *tx)
            .await?;
    let unfinished = statuses
        .iter()
        .filter(|status| JobStatus::parse(status).unfinished())
        .count() as i64;
    if unfinished >= MAX_UNFINISHED_JOBS {
        return Err(ApiError::TooManyRequests { retry_after: None });
    }
    let revision: i64 = sqlx::query_scalar("SELECT revision FROM projects WHERE id = $1")
        .bind(project)
        .fetch_one(&mut *tx)
        .await?;
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO render_jobs (id, owner_id, project_id, revision, format, tail_ms, status) \
         VALUES ($1, $2, $3, $4, $5, $6, 'pending')",
    )
    .bind(id)
    .bind(user.id)
    .bind(project)
    .bind(revision)
    .bind(&request.format)
    .bind(tail_ms)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    tracing::info!(%id, %project, revision, "export job queued");
    Ok((
        StatusCode::ACCEPTED,
        Json(Job {
            id,
            project_id: project,
            revision,
            format: request.format,
            tail_seconds: tail_ms as f64 / 1000.0,
            status: JobStatus::Pending,
            error: None,
            attempts: 0,
            output_bytes: None,
            created_at_ms: now_ms(),
            started_at_ms: None,
            finished_at_ms: None,
        }),
    ))
}

/// A project's jobs, newest first.
#[utoipa::path(
    get, path = "/api/v1/projects/{id}/exports", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 200, body = [Job]),
        (status = 404, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn list(
    State(state): State<AppState>,
    user: AuthUser,
    Path(project): Path<Uuid>,
) -> Result<Json<Vec<Job>>, ApiError> {
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT id, project_id, revision, format, tail_ms, status, error, attempts, output_bytes, \
                (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
                (extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms, \
                (extract(epoch FROM finished_at) * 1000)::bigint AS finished_at_ms \
         FROM render_jobs WHERE project_id = $1 AND owner_id = $2 ORDER BY created_at DESC",
    )
    .bind(project)
    .bind(user.id)
    .fetch_all(&state.db)
    .await?;
    if rows.is_empty() {
        // An account's project with no jobs yet, or someone else's.
        let owned: Option<i32> =
            sqlx::query_scalar("SELECT 1 FROM projects WHERE id = $1 AND owner_id = $2")
                .bind(project)
                .bind(user.id)
                .fetch_optional(&state.db)
                .await?;
        owned.ok_or(ApiError::NotFound)?;
    }
    Ok(Json(rows.into_iter().map(Job::from).collect()))
}

/// One job.
#[utoipa::path(
    get, path = "/api/v1/exports/{id}", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 200, body = Job),
        (status = 404, description = "Not this account's job", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn get(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<Job>, ApiError> {
    Ok(Json(find(&state, user, id).await?))
}

/// A presigned URL for a finished job. 409 until it is done, so a client
/// polling this can tell "not yet" from "never going to".
#[utoipa::path(
    get, path = "/api/v1/exports/{id}/download", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 200, body = JobDownload),
        (status = 404, description = "Not this account's job", body = Problem, content_type = "application/problem+json"),
        (status = 409, description = "Not finished yet", body = Problem, content_type = "application/problem+json"),
        (status = 503, description = "No object storage configured", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn download(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<JobDownload>, ApiError> {
    let storage = storage(&state)?;
    // Ownership first, so another account's job is a 404 before anything
    // else is read about it.
    let job = find(&state, user, id).await?;
    let (key, name): (Option<String>, String) = sqlx::query_as(
        "SELECT j.output_key, p.name FROM render_jobs j JOIN projects p ON p.id = j.project_id \
         WHERE j.id = $1",
    )
    .bind(id)
    .fetch_one(&state.db)
    .await?;
    if job.status != JobStatus::Done {
        return Err(ApiError::Conflict(match job.status {
            JobStatus::Failed => "this export failed; ask for another",
            _ => "this export isn't finished yet",
        }));
    }
    let key = key.ok_or(ApiError::Conflict("this export has no file"))?;
    let extension = key.rsplit('.').next().unwrap_or("wav");
    let filename = filename(&name, extension);
    Ok(Json(JobDownload {
        url: storage.download_url_as(&key, &filename),
        expires_in: URL_LIFETIME.as_secs(),
        filename,
    }))
}

/// Deletes a job and its file. A job that is still rendering can't be
/// cancelled — the worker finishes it and the next sweep takes it — so
/// this answers 409 rather than pretending.
#[utoipa::path(
    delete, path = "/api/v1/exports/{id}", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 204, description = "Deleted"),
        (status = 404, body = Problem, content_type = "application/problem+json"),
        (status = 409, description = "Still rendering", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn delete(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let running = sqlx::query_scalar::<_, String>(
        "SELECT status FROM render_jobs WHERE id = $1 AND owner_id = $2",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&state.db)
    .await?
    .ok_or(ApiError::NotFound)?;
    if JobStatus::parse(&running) == JobStatus::Running {
        return Err(ApiError::Conflict(
            "this export is still rendering; delete it once it finishes",
        ));
    }
    let key: Option<Option<String>> =
        sqlx::query_scalar("DELETE FROM render_jobs WHERE id = $1 RETURNING output_key")
            .bind(id)
            .fetch_optional(&state.db)
            .await?;
    if let Some(storage) = state.storage.as_deref() {
        if let Some(Some(key)) = key {
            storage.delete(&key).await?;
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

/// The keys of every export object a project owns, for deleting the
/// project. Called before the rows go, since they cascade with it.
pub async fn keys(state: &AppState, project: Uuid) -> Result<Vec<String>, ApiError> {
    let keys: Vec<Option<String>> =
        sqlx::query_scalar("SELECT output_key FROM render_jobs WHERE project_id = $1")
            .bind(project)
            .fetch_all(&state.db)
            .await?;
    Ok(keys.into_iter().flatten().collect())
}

async fn find(state: &AppState, user: AuthUser, id: Uuid) -> Result<Job, ApiError> {
    let row: Row = sqlx::query_as(
        "SELECT id, project_id, revision, format, tail_ms, status, error, attempts, output_bytes, \
                (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
                (extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms, \
                (extract(epoch FROM finished_at) * 1000)::bigint AS finished_at_ms \
         FROM render_jobs WHERE id = $1 AND owner_id = $2",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&state.db)
    .await?
    .ok_or(ApiError::NotFound)?;
    Ok(Job::from(row))
}

fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

/// Starts the export workers and the maintenance task. Nothing runs
/// without object storage: a render needs the project's audio from it.
pub fn spawn(
    state: AppState,
    workers: usize,
    retention_days: i64,
    shutdown: watch::Receiver<()>,
) -> Vec<tokio::task::JoinHandle<()>> {
    let mut handles = Vec::new();
    for _ in 0..workers {
        let state = state.clone();
        let shutdown = shutdown.clone();
        handles.push(tokio::spawn(async move { poll(state, shutdown).await }));
    }
    let state = state.clone();
    handles.push(tokio::spawn(async move {
        maintain(state, retention_days).await
    }));
    handles
}

/// Claims and renders jobs until the server stops.
async fn poll(state: AppState, mut shutdown: watch::Receiver<()>) {
    let mut ticker = tokio::time::interval(POLL);
    // A long render must not leave a burst of ticks to run at once.
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = ticker.tick() => {}
            _ = shutdown.changed() => {
                tracing::info!("export worker shutting down");
                return;
            }
        }
        let job = loop {
            match claim(&state).await {
                Ok(Some(job)) => break job,
                Ok(None) => break,
                Err(error) => {
                    tracing::error!(%error, "couldn't claim an export job; retrying");
                    tokio::time::sleep(DB_RETRY).await;
                }
            }
        };
        if let Some(job) = job {
            tracing::info!(job = %job.id, attempt = job.attempts, "rendering export job");
            run(&state, job).await;
        }
    }
}

/// Reclaims jobs whose worker died, and deletes finished ones past the
/// retention period.
async fn maintain(state: AppState, retention_days: i64) {
    let mut reclaim_every = tokio::time::interval(RECLAIM);
    let mut sweep_every = tokio::time::interval(SWEEP);
    loop {
        tokio::select! {
            _ = reclaim_every.tick() => {
                if let Err(error) = reclaim_stale(&state).await {
                    tracing::error!(%error, "couldn't reclaim export jobs");
                }
            }
            _ = sweep_every.tick() => {
                if let Err(error) = sweep(&state, retention_days).await {
                    tracing::error!(%error, "couldn't sweep export jobs");
                }
            }
        }
    }
}

/// The oldest job nobody else has taken, marked running. `SKIP LOCKED` is
/// what lets several workers, and several instances, share the queue
/// without one blocking another or claiming the same job.
pub async fn claim(state: &AppState) -> Result<Option<Claim>, sqlx::Error> {
    let claimed = sqlx::query_as(
        "UPDATE render_jobs SET status = 'running', started_at = now(), heartbeat_at = now(), \
         attempts = attempts + 1 \
         WHERE id = (SELECT id FROM render_jobs WHERE status = 'pending' ORDER BY created_at \
                     FOR UPDATE SKIP LOCKED LIMIT 1) \
         RETURNING id, owner_id, project_id, revision, format, tail_ms, attempts",
    )
    .fetch_optional(&state.db)
    .await?;
    Ok(claimed)
}

/// What a render came back with, which isn't only the file: a worker that
/// lost its job while rendering has nothing to write.
enum Render {
    /// The uploaded file's key and its length in bytes.
    File(String, i64),
    /// Nothing plays, so there is no file to offer.
    Empty,
    /// Another worker owns this job now.
    Lost,
}

/// Renders one job: the project's document at its revision, its audio from
/// storage, through `oxidaw_render::render`, then the file back to storage.
/// Every failure ends in a `failed` job with a reason, because a render
/// error won't fix itself; only a dead worker is retried (by
/// [`reclaim_stale`]).
pub async fn run(state: &AppState, job: Claim) {
    let heartbeat = tokio::spawn(heartbeat(state.db.clone(), job.id, job.attempts));
    let outcome = render_job(state, &job).await;
    heartbeat.abort();
    let (status, key, bytes, error) = match outcome {
        Ok(Render::File(key, bytes)) => (JobStatus::Done, Some(key), Some(bytes), None),
        // Nothing plays, so there is no file to offer: a reason, not a bug.
        Ok(Render::Empty) => (
            JobStatus::Failed,
            None,
            None,
            Some("nothing to render: no clip plays".to_owned()),
        ),
        Ok(Render::Lost) => {
            tracing::warn!(
                job = %job.id,
                attempt = job.attempts,
                "export job was reclaimed mid-render, leaving it to the worker that owns it now"
            );
            return;
        }
        Err(error) => (JobStatus::Failed, None, None, Some(error.to_string())),
    };
    let error = error.map(|mut message| {
        // A project's name or an object's error can be long; the column is
        // for a person reading it in a list.
        message.truncate(500);
        message
    });
    match record(state, &job, status, key, bytes, error.clone()).await {
        Ok(true) => {}
        // Reclaimed between the render and the write, which the guard before
        // the upload only makes less likely.
        Ok(false) => {
            tracing::warn!(job = %job.id, attempt = job.attempts, "export job finished after it was reclaimed");
            return;
        }
        Err(error) => {
            tracing::error!(job = %job.id, %error, "couldn't record the export job's result");
            return;
        }
    }
    match error {
        Some(error) => tracing::warn!(job = %job.id, %error, "export job failed"),
        None => tracing::info!(job = %job.id, bytes, "export job done"),
    }
}

/// Writes a finished render onto its job's row, but only while this worker
/// still holds the claim it took: a render is slow enough that the job can
/// be reclaimed from a dead worker and claimed again underneath it, and the
/// attempt that owns it now has the last word. Returns whether it wrote
/// anything. Public for the test that a lost worker finishes nothing.
pub async fn record(
    state: &AppState,
    job: &Claim,
    status: JobStatus,
    key: Option<String>,
    bytes: Option<i64>,
    error: Option<String>,
) -> Result<bool, sqlx::Error> {
    let written = sqlx::query(
        "UPDATE render_jobs SET status = $3, error = $4, output_key = $5, output_bytes = $6, \
         heartbeat_at = now(), finished_at = now() \
         WHERE id = $1 AND status = 'running' AND attempts = $2",
    )
    .bind(job.id)
    .bind(job.attempts)
    .bind(status.as_str())
    .bind(&error)
    .bind(&key)
    .bind(bytes)
    .execute(&state.db)
    .await?;
    Ok(written.rows_affected() > 0)
}

/// Whether this worker still owns `job`: only while the row is running on the
/// attempt it claimed. Checked before the upload, because writing a file for
/// a job somebody else now owns is worse than writing nothing.
async fn still_claimed(state: &AppState, job: &Claim) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM render_jobs WHERE id = $1 AND status = 'running' \
         AND attempts = $2)",
    )
    .bind(job.id)
    .bind(job.attempts)
    .fetch_one(&state.db)
    .await
}

/// Says the job is still being worked on, so a render longer than
/// [`STALE_HEARTBEAT`] isn't taken from under its worker. A worker that has
/// lost the job stops even pretending to: its heartbeat names an attempt
/// that isn't current, and refreshes nothing.
async fn heartbeat(db: sqlx::PgPool, id: Uuid, attempts: i32) {
    let mut ticker = tokio::time::interval(HEARTBEAT);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        if let Err(error) = sqlx::query(
            "UPDATE render_jobs SET heartbeat_at = now() \
             WHERE id = $1 AND status = 'running' AND attempts = $2",
        )
        .bind(id)
        .bind(attempts)
        .execute(&db)
        .await
        {
            tracing::warn!(%error, job = %id, "couldn't refresh an export job's heartbeat");
        }
    }
}

/// Renders and stores the file. [`Render::Empty`] is "nothing to render",
/// which isn't an error worth retrying; `Err` is a reason a person can read.
async fn render_job(
    state: &AppState,
    job: &Claim,
) -> Result<Render, Box<dyn std::error::Error + Send + Sync>> {
    let storage = state
        .storage
        .as_deref()
        .ok_or("this server has no object storage")?;
    let format: oxidaw_render::Format = job.format.parse()?;

    // The document the job named, and the assets it plays.
    let project = oxidaw_project::load(&document_at(state, job.project_id, job.revision).await?)?;
    let wanted = oxidaw_render::Layout::of(&project).assets;
    let ready: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM assets WHERE project_id = $1 AND status = 'ready' AND id = ANY($2)",
    )
    .bind(job.project_id)
    .bind(&wanted)
    .fetch_all(&state.db)
    .await?;
    let missing = missing_assets(&project, &wanted, &ready);
    if !missing.is_empty() {
        return Err(format!("these files haven't been uploaded: {}", missing.join(", ")).into());
    }

    let mut sources = oxidaw_render::Assets::new();
    for id in &wanted {
        let key = Storage::key(job.project_id, *id);
        let bytes = storage
            .get(&key)
            .await
            .map_err(|error| format!("couldn't read {key}: {error}"))?;
        sources.insert(*id, bytes);
    }

    // The render and the encode are the slow part and hold no async work,
    // so they get a blocking thread instead of stalling the runtime. The
    // finished file comes back out of it whole: it has to exist somewhere
    // in memory between the encoder and the upload, and this way it exists
    // only once.
    let tail_ms = job.tail_ms;
    let (extension, bytes) =
        match tokio::task::spawn_blocking(move || encode(&project, &sources, format, tail_ms))
            .await??
        {
            Some(encoded) => encoded,
            None => return Ok(Render::Empty),
        };
    // A render takes minutes, so the job may have been reclaimed from a dead
    // worker and claimed again while this one was busy. The key is fixed by
    // the job and the bytes by its pinned revision, so the new claim writes
    // the same file; the only thing worth avoiding is two workers doing it.
    if !still_claimed(state, job).await? {
        return Ok(Render::Lost);
    }
    let key = output_key(job.owner_id, job.id, &extension);
    let length = i64::try_from(bytes.len()).unwrap_or(i64::MAX);
    storage.put(&key, bytes).await?;
    Ok(Render::File(key, length))
}

/// The document as it was at `revision`: the current one if it is still
/// current, else the snapshot the history kept. A revision neither has is
/// gone — the version table keeps the last 50, so a job waiting behind a
/// lot of uploads can find this.
pub async fn document_at(
    state: &AppState,
    project_id: Uuid,
    revision: i64,
) -> Result<String, String> {
    let row: Option<(String,)> = sqlx::query_as(
        "SELECT doc::text FROM projects WHERE id = $1 AND revision = $2 \
         UNION ALL \
         SELECT doc::text FROM project_versions WHERE project_id = $1 AND revision = $2 \
         LIMIT 1",
    )
    .bind(project_id)
    .bind(revision)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| format!("couldn't read the project: {error}"))?;
    row.map(|text| text.0).ok_or_else(|| {
        format!("revision {revision} of this project is no longer stored; export again")
    })
}

/// Every asset a clip plays has to be there: the browser's export stops for
/// the same reason, naming the file, so an account knows which upload is
/// missing.
fn missing_assets(
    project: &oxidaw_project::Project,
    wanted: &[Uuid],
    ready: &[Uuid],
) -> Vec<String> {
    wanted
        .iter()
        .filter(|id| !ready.contains(id))
        .map(|id| {
            project
                .assets
                .iter()
                .find(|asset| asset.id == *id)
                .map(|asset| asset.file_name.clone())
                .unwrap_or_else(|| id.to_string())
        })
        .collect()
}

/// Renders and encodes. `None` is "nothing to render": no clip plays, so
/// there is no file to offer. No storage and no awaiting, so it can be run
/// on a blocking thread and tested on its own.
fn encode(
    project: &oxidaw_project::Project,
    sources: &oxidaw_render::Assets,
    format: oxidaw_render::Format,
    tail_ms: i64,
) -> Result<Option<(String, Vec<u8>)>, String> {
    let options = oxidaw_render::RenderOptions {
        tail_seconds: tail_ms as f64 / 1000.0,
    };
    match oxidaw_render::render(project, sources, &options) {
        Ok(rendered) => rendered
            .encode(format)
            .map(|bytes| Some((format.extension().to_owned(), bytes)))
            .map_err(|error| error.to_string()),
        Err(oxidaw_render::RenderError::Empty) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// Puts a running job whose worker is gone back in the queue, or fails it
/// once it has had [`MAX_ATTEMPTS`] claims.
pub async fn reclaim_stale(state: &AppState) -> Result<(), sqlx::Error> {
    let retried = sqlx::query(
        "UPDATE render_jobs SET status = 'pending', error = $1, started_at = NULL, heartbeat_at = NULL \
         WHERE status = 'running' AND heartbeat_at < now() - $2::interval AND attempts < $3",
    )
    .bind("the worker stopped; trying again")
    .bind(format!("{} seconds", STALE_HEARTBEAT.as_secs()))
    .bind(MAX_ATTEMPTS)
    .execute(&state.db)
    .await?;
    let given_up = sqlx::query(
        "UPDATE render_jobs SET status = 'failed', error = $1, finished_at = now() \
         WHERE status = 'running' AND heartbeat_at < now() - $2::interval AND attempts >= $3",
    )
    .bind("the worker stopped and this ran out of attempts")
    .bind(format!("{} seconds", STALE_HEARTBEAT.as_secs()))
    .bind(MAX_ATTEMPTS)
    .execute(&state.db)
    .await?;
    if retried.rows_affected() + given_up.rows_affected() > 0 {
        tracing::info!(
            retried = retried.rows_affected(),
            failed = given_up.rows_affected(),
            "reclaimed export jobs"
        );
    }
    Ok(())
}

/// Deletes finished jobs and their files past the retention period, and
/// the files of jobs whose project is gone. Only `done` and `failed` are
/// swept: a pending or running job has no file to collect.
pub async fn sweep(state: &AppState, retention_days: i64) -> Result<(), sqlx::Error> {
    let doomed: Vec<(Uuid, Option<String>)> = sqlx::query_as(
        "DELETE FROM render_jobs WHERE status IN ('done', 'failed') \
           AND finished_at < now() - ($1 || ' days')::interval RETURNING id, output_key",
    )
    .bind(retention_days.to_string())
    .fetch_all(&state.db)
    .await?;
    if doomed.is_empty() {
        return Ok(());
    }
    let swept = doomed.len();
    if let Some(storage) = state.storage.as_deref() {
        storage
            .delete_all(
                doomed
                    .into_iter()
                    .filter_map(|(_, key)| key)
                    .collect::<Vec<String>>(),
            )
            .await;
    }
    tracing::info!(jobs = swept, "swept finished export jobs");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filenames_are_safe() {
        assert_eq!(filename("My Song", "wav"), "My Song.wav");
        assert_eq!(filename("  ", "flac"), "export.flac");
        assert_eq!(filename("..", "wav"), "export.wav");
        assert_eq!(filename("a/b\\c", "wav"), "a-b-c.wav");
        // A quote would end the header's filename early.
        assert_eq!(filename("say \"hi\"", "wav"), "say -hi-.wav");
        assert_eq!(filename("a\nb", "wav"), "a b.wav");
        assert_eq!(filename(&"x".repeat(200), "wav").len(), 84);
    }

    #[test]
    fn formats_are_the_renderers_own() {
        for name in ["wav16", "wav24", "wav32f", "flac16", "flac24"] {
            let parsed = format(name).unwrap();
            // What we store is what the renderer parses back.
            assert_eq!(name.parse::<oxidaw_render::Format>().unwrap(), parsed);
        }
        assert!(format("mp3").is_err());
        assert!(format("WAV16").is_err());
    }

    #[test]
    fn tails_become_whole_milliseconds() {
        assert_eq!(tail_ms(None).unwrap(), 2000);
        assert_eq!(tail_ms(Some(0.0)).unwrap(), 0);
        assert_eq!(tail_ms(Some(2.5)).unwrap(), 2500);
        assert_eq!(tail_ms(Some(30.0)).unwrap(), 30000);
        assert!(tail_ms(Some(30.5)).is_err());
        assert!(tail_ms(Some(-1.0)).is_err());
        assert!(tail_ms(Some(f64::NAN)).is_err());
    }

    #[test]
    fn only_pending_and_running_are_unfinished() {
        assert!(JobStatus::Pending.unfinished());
        assert!(JobStatus::Running.unfinished());
        assert!(!JobStatus::Done.unfinished());
        assert!(!JobStatus::Failed.unfinished());
        for status in [
            JobStatus::Pending,
            JobStatus::Running,
            JobStatus::Done,
            JobStatus::Failed,
        ] {
            assert_eq!(JobStatus::parse(status.as_str()), status);
        }
    }

    #[test]
    fn output_keys_keep_exports_out_of_the_project_quota() {
        let owner = Uuid::nil();
        let job = Uuid::from_u128(1);
        assert_eq!(
            output_key(owner, job, "flac"),
            format!("exports/{owner}/{job}.flac")
        );
    }

    /// The fixture document with its asset id swapped, the same way the
    /// integration tests do, so a clip really plays the WAV below.
    fn fixture() -> oxidaw_project::Project {
        const ASSET: &str = "4fb0d152-6d7e-4f90-8ba2-b3c4d5e6f708";
        const DOCUMENT: &str = include_str!("../../oxidaw-project/tests/fixtures/project-v9.json");
        oxidaw_project::load(&DOCUMENT.replace(ASSET, &Uuid::from_u128(7).to_string())).unwrap()
    }

    /// A 16-bit mono WAV, so the decoder accepts it.
    fn wav(frames: usize) -> Vec<u8> {
        let data = frames * 2;
        let mut bytes = Vec::with_capacity(44 + data);
        bytes.extend(b"RIFF");
        bytes.extend(((36 + data) as u32).to_le_bytes());
        bytes.extend(b"WAVEfmt ");
        bytes.extend(16u32.to_le_bytes());
        bytes.extend(1u16.to_le_bytes()); // PCM
        bytes.extend(1u16.to_le_bytes()); // mono
        bytes.extend(48_000u32.to_le_bytes());
        bytes.extend(96_000u32.to_le_bytes());
        bytes.extend(2u16.to_le_bytes());
        bytes.extend(16u16.to_le_bytes());
        bytes.extend(b"data");
        bytes.extend((data as u32).to_le_bytes());
        for frame in 0..frames {
            let sample = ((frame as f64 * 0.05).sin() * 8000.0) as i16;
            bytes.extend(sample.to_le_bytes());
        }
        bytes
    }

    fn sources(bytes: Vec<u8>) -> oxidaw_render::Assets {
        let mut assets = oxidaw_render::Assets::new();
        assets.insert(Uuid::from_u128(7), bytes);
        assets
    }

    #[test]
    fn a_project_renders_and_encodes_to_every_format() {
        let project = fixture();
        let mut wav_bytes = 0;
        for (name, magic, extension) in [
            ("wav16", &b"RIFF"[..], "wav"),
            ("wav24", &b"RIFF"[..], "wav"),
            ("wav32f", &b"RIFF"[..], "wav"),
            ("flac16", b"fLaC", "flac"),
            ("flac24", b"fLaC", "flac"),
        ] {
            let (got, bytes) = encode(&project, &sources(wav(48_000)), name.parse().unwrap(), 0)
                .unwrap()
                .expect("the fixture has a clip that plays");
            assert_eq!(got, extension, "{name}");
            assert_eq!(&bytes[..magic.len()], magic, "{name}");
            if name == "wav16" {
                // Uncompressed: seconds of 48 kHz stereo at two bytes a
                // sample. The FLAC cases are compared against this.
                wav_bytes = bytes.len();
                assert!(wav_bytes > 100_000, "{name} was {wav_bytes} bytes");
            }
            if extension == "flac" {
                // Lossless, so it has to be the same audio in fewer bytes.
                // (A sine is about as compressible as audio gets, so this
                // says nothing about how well real music does.)
                assert!(bytes.len() < wav_bytes, "{name} was {} bytes", bytes.len());
            }
        }
    }

    #[test]
    fn the_tail_is_extra_time_after_the_last_clip() {
        let project = fixture();
        let without = encode(&project, &sources(wav(48_000)), "wav16".parse().unwrap(), 0)
            .unwrap()
            .unwrap();
        let with = encode(
            &project,
            &sources(wav(48_000)),
            "wav16".parse().unwrap(),
            1000,
        )
        .unwrap()
        .unwrap();
        // A second of silence: 48 kHz, stereo, 16-bit.
        assert_eq!(with.1.len(), without.1.len() + 48_000 * 2 * 2);
    }

    #[test]
    fn nothing_to_render_is_not_an_error() {
        let mut project = fixture();
        for track in &mut project.tracks {
            track.clips.clear();
        }
        assert_eq!(
            encode(&project, &sources(wav(48_000)), "wav16".parse().unwrap(), 0).unwrap(),
            None
        );
    }

    #[test]
    fn missing_audio_is_named_by_its_file() {
        let project = fixture();
        let wanted = oxidaw_render::Layout::of(&project).assets;
        assert_eq!(wanted, [Uuid::from_u128(7)]);
        // Ready: nothing missing.
        assert!(missing_assets(&project, &wanted, &wanted).is_empty());
        // Not ready: the file the person uploaded, as the browser's dialog
        // names it.
        assert_eq!(
            missing_assets(&project, &wanted, &[]),
            vec!["take-1.wav".to_owned()]
        );
    }
}
