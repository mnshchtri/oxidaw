//! Server-side export jobs (ADR-0018 §6).
//!
//! A project in the account can be rendered on the server, in the background,
//! to WAV or FLAC. The worker claims the oldest pending job, downloads the
//! project's assets from storage, renders with `oxidaw-render` (the same
//! engine code the browser uses) and uploads the result to
//! `exports/<owner>/<job>.<ext>`. Outputs are temporary: a sweep deletes
//! jobs and their objects 7 days after they finish.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use sqlx::types::Json as Jsonb;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{ApiError, Json, Problem};
use crate::storage::{self, Storage};
use crate::AppState;

type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// How many times a job can be claimed before it's `failed`.
const MAX_ATTEMPTS: i32 = 3;
/// A job whose heartbeat is older than this goes back to `pending`.
const STALE_HEARTBEAT: time::Duration = time::Duration::minutes(10);
/// How long outputs are kept before the sweep deletes them.
const OUTPUT_RETENTION: &str = "7 days";
/// How many unfinished jobs an account may have at once.
const MAX_UNFINISHED: i64 = 3;

/// The output formats the server can render (ADR-0018 §3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    /// 16-bit PCM WAV.
    Wav16,
    /// 24-bit PCM WAV.
    Wav24,
    /// 32-bit float WAV.
    Wav32f,
    /// 16-bit FLAC.
    Flac16,
    /// 24-bit FLAC.
    Flac24,
}

impl ExportFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wav16 => "wav16",
            Self::Wav24 => "wav24",
            Self::Wav32f => "wav32f",
            Self::Flac16 => "flac16",
            Self::Flac24 => "flac24",
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Wav16 | Self::Wav24 | Self::Wav32f => "wav",
            Self::Flac16 | Self::Flac24 => "flac",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "wav16" => Some(Self::Wav16),
            "wav24" => Some(Self::Wav24),
            "wav32f" => Some(Self::Wav32f),
            "flac16" => Some(Self::Flac16),
            "flac24" => Some(Self::Flac24),
            _ => None,
        }
    }

    /// The corresponding `oxidaw_render::Format`.
    pub fn render_format(self) -> oxidaw_render::Format {
        match self {
            Self::Wav16 => oxidaw_render::Format::Wav16,
            Self::Wav24 => oxidaw_render::Format::Wav24,
            Self::Wav32f => oxidaw_render::Format::Wav32f,
            Self::Flac16 => oxidaw_render::Format::Flac16,
            Self::Flac24 => oxidaw_render::Format::Flac24,
        }
    }
}

/// A job's status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Pending,
    Running,
    Done,
    Failed,
}

/// A render job's state, for the API.
#[derive(Debug, Serialize, ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: Uuid,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_bytes: Option<i64>,
    /// When the job was created, Unix epoch milliseconds.
    pub created_at_ms: i64,
    /// When the job finished, Unix epoch milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<i64>,
    /// The storage key for the output (not serialized).
    #[serde(skip)]
    pub output_key: Option<String>,
}

/// A job with a download URL (only when `done`).
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobDownload {
    pub id: Uuid,
    pub status: String,
    pub url: String,
    pub expires_in: u64,
}

/// Body for `POST /projects/{id}/exports`.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NewExport {
    pub format: ExportFormat,
    /// Seconds of tail after the last clip, 0–30.
    pub tail_seconds: f64,
}

/// Submits a render job for a project. Answers 202 with the job.
#[utoipa::path(
    post, path = "/api/v1/projects/{id}/exports", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    request_body = NewExport,
    responses(
        (status = 202, description = "Job queued", body = Job),
        (status = 404, body = Problem, content_type = "application/problem+json"),
        (status = 422, description = "Invalid format or tail", body = Problem, content_type = "application/problem+json"),
        (status = 429, description = "Too many unfinished jobs", body = Problem, content_type = "application/problem+json"),
        (status = 503, description = "No object storage configured", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Path(project): Path<Uuid>,
    Json(body): Json<NewExport>,
) -> Result<Response, ApiError> {
    if state.storage.is_none() {
        return Err(ApiError::Unavailable(
            "this server doesn't have object storage for audio export",
        ));
    }
    if !(0.0..=oxidaw_render::MAX_TAIL_SECONDS).contains(&body.tail_seconds) {
        return Err(ApiError::Validation(format!(
            "tailSeconds must be 0 to {}",
            oxidaw_render::MAX_TAIL_SECONDS
        )));
    }
    let mut tx = state.db.begin().await?;
    let owned: Option<i64> = sqlx::query_scalar(
        "SELECT revision FROM projects WHERE id = $1 AND owner_id = $2 FOR UPDATE",
    )
    .bind(project)
    .bind(user.id)
    .fetch_optional(&mut *tx)
    .await?;
    let revision = owned.ok_or(ApiError::NotFound)?;
    let unfinished: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM render_jobs \
         WHERE owner_id = $1 AND status IN ('pending', 'running')",
    )
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;
    if unfinished >= MAX_UNFINISHED {
        return Err(ApiError::TooManyRequests {
            retry_after: Some(60),
        });
    }
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO render_jobs (owner_id, project_id, revision, format, tail_ms) \
         VALUES ($1, $2, $3, $4, $5) RETURNING id",
    )
    .bind(user.id)
    .bind(project)
    .bind(revision)
    .bind(body.format.as_str())
    .bind((body.tail_seconds * 1000.0).round() as i64)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    let job = find(&state, user, id).await?.ok_or(ApiError::NotFound)?;
    Ok((StatusCode::ACCEPTED, Json(job)).into_response())
}

/// Lists a project's render jobs, newest first.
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
    owned_project(&state, user, project).await?;
    let jobs: Vec<Job> = sqlx::query_as(
        "SELECT id, status, error, output_bytes, \
                (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
                (extract(epoch FROM finished_at) * 1000)::bigint AS finished_at_ms, \
                output_key \
         FROM render_jobs WHERE project_id = $1 ORDER BY created_at DESC",
    )
    .bind(project)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(jobs))
}

/// Gets one render job.
#[utoipa::path(
    get, path = "/api/v1/exports/{id}", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 200, body = Job),
        (status = 404, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn get(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<Job>, ApiError> {
    let job = find(&state, user, id).await?.ok_or(ApiError::NotFound)?;
    Ok(Json(job))
}

/// A presigned download URL for a finished job. 409 until it's done.
#[utoipa::path(
    get, path = "/api/v1/exports/{id}/download", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 200, body = JobDownload),
        (status = 404, body = Problem, content_type = "application/problem+json"),
        (status = 409, description = "Not finished yet", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn download(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<JobDownload>, ApiError> {
    let storage = state.storage.as_deref().ok_or(ApiError::Unavailable(
        "this server doesn't have object storage",
    ))?;
    let job = find(&state, user, id).await?.ok_or(ApiError::NotFound)?;
    if job.status != "done" {
        return Err(ApiError::Conflict("the job isn't finished yet"));
    }
    let key = job_output_key(&job).ok_or(ApiError::NotFound)?;
    Ok(Json(JobDownload {
        id: job.id,
        status: job.status,
        url: storage.download_url(&key),
        expires_in: storage::URL_LIFETIME.as_secs(),
    }))
}

/// Deletes a render job and its output.
#[utoipa::path(
    delete, path = "/api/v1/exports/{id}", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 204, description = "Deleted"),
        (status = 404, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn delete(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let job = find(&state, user, id).await?.ok_or(ApiError::NotFound)?;
    if let Some(key) = job_output_key(&job) {
        if let Some(storage) = state.storage.as_deref() {
            storage.delete(&key).await?;
        }
    }
    sqlx::query("DELETE FROM render_jobs WHERE id = $1 AND owner_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Finds a job owned by `user`.
async fn find(state: &AppState, user: AuthUser, id: Uuid) -> Result<Option<Job>, ApiError> {
    let job: Option<Job> = sqlx::query_as(
        "SELECT id, status, error, output_bytes, \
                (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
                (extract(epoch FROM finished_at) * 1000)::bigint AS finished_at_ms, \
                output_key \
         FROM render_jobs WHERE id = $1 AND owner_id = $2",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&state.db)
    .await?;
    Ok(job)
}

/// Checks that the user owns the project.
async fn owned_project(state: &AppState, user: AuthUser, project: Uuid) -> Result<(), ApiError> {
    let found: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM projects WHERE id = $1 AND owner_id = $2")
            .bind(project)
            .bind(user.id)
            .fetch_optional(&state.db)
            .await?;
    found.map(|_| ()).ok_or(ApiError::NotFound)
}

/// The storage key for a job's output.
fn job_output_key(job: &Job) -> Option<String> {
    let key = job.output_key.as_ref()?;
    Some(key.to_string())
}

// ─── Worker ────────────────────────────────────────────────────────────────

/// Starts `count` export worker tasks. Each polls for pending jobs and
/// processes them one at a time.
pub fn spawn_workers(state: AppState, count: usize) {
    for i in 0..count {
        let state = state.clone();
        tokio::spawn(async move {
            worker_loop(state, i).await;
        });
    }
}

/// A worker's main loop: claim a job, process it, repeat.
async fn worker_loop(state: AppState, worker_id: usize) {
    loop {
        let claimed = claim_next(&state).await;
        match claimed {
            Some(job_id) => {
                tracing::info!(worker = worker_id, job = %job_id, "processing render job");
                process_job(&state, job_id, worker_id).await;
            }
            None => {
                // No pending jobs; wait a bit before polling again.
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            }
        }
    }
}

/// Claims the oldest pending job, or returns `None` if there are none.
/// Also resets stale running jobs back to pending.
async fn claim_next(state: &AppState) -> Option<Uuid> {
    // Reset stale running jobs.
    let stale: Vec<Uuid> = sqlx::query_scalar(
        "UPDATE render_jobs SET status = 'pending', heartbeat_at = NULL \
         WHERE status = 'running' AND heartbeat_at < now() - $1::interval \
         RETURNING id",
    )
    .bind(STALE_HEARTBEAT)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    for id in stale {
        tracing::warn!(job = %id, "reset stale render job to pending");
    }
    // Claim the oldest pending job.
    let job: Option<Uuid> = sqlx::query_scalar(
        "UPDATE render_jobs SET status = 'running', started_at = now(), \
                heartbeat_at = now(), attempts = attempts + 1 \
         WHERE id = (SELECT id FROM render_jobs WHERE status = 'pending' \
                     ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) \
         RETURNING id",
    )
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten();
    job
}

/// Processes one render job: download assets, render, upload.
async fn process_job(state: &AppState, job_id: Uuid, worker_id: usize) {
    let result = try_process_job(state, job_id).await;
    match result {
        Ok(()) => {
            tracing::info!(worker = worker_id, job = %job_id, "render job done");
        }
        Err(error) => {
            tracing::error!(worker = worker_id, job = %job_id, %error, "render job failed");
            let attempts: Option<i32> =
                sqlx::query_scalar("SELECT attempts FROM render_jobs WHERE id = $1")
                    .bind(job_id)
                    .fetch_optional(&state.db)
                    .await
                    .ok()
                    .flatten();
            let status = if attempts.unwrap_or(0) >= MAX_ATTEMPTS {
                "failed"
            } else {
                "pending"
            };
            sqlx::query(
                "UPDATE render_jobs SET status = $2, error = $3, \
                        heartbeat_at = NULL, finished_at = now() \
                 WHERE id = $1",
            )
            .bind(job_id)
            .bind(status)
            .bind(error.to_string())
            .execute(&state.db)
            .await
            .ok();
        }
    }
}

/// The actual render work, in a blocking task.
async fn try_process_job(state: &AppState, job_id: Uuid) -> Result<(), BoxError> {
    let (owner_id, project_id, _revision, format_str, tail_ms): (Uuid, Uuid, i64, String, i64) =
        sqlx::query_as(
            "SELECT owner_id, project_id, revision, format, tail_ms \
         FROM render_jobs WHERE id = $1",
        )
        .bind(job_id)
        .fetch_one(&state.db)
        .await?;
    let format =
        ExportFormat::parse(&format_str).ok_or_else(|| format!("unknown format: {format_str}"))?;
    let tail_seconds = tail_ms as f64 / 1000.0;

    // Get the project document.
    let doc: Jsonb<serde_json::Value> =
        sqlx::query_scalar("SELECT doc FROM projects WHERE id = $1 AND owner_id = $2")
            .bind(project_id)
            .bind(owner_id)
            .fetch_one(&state.db)
            .await?;
    let project: oxidaw_project::Project = serde_json::from_value(doc.0)?;

    // Download assets from storage.
    let storage = state.storage.as_deref().ok_or("no object storage")?;
    let asset_ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM assets WHERE project_id = $1 AND status = 'ready'")
            .bind(project_id)
            .fetch_all(&state.db)
            .await?;
    let mut assets = oxidaw_render::Assets::new();
    for id in asset_ids {
        let key = Storage::key(project_id, id);
        let bytes = storage.read_start(&key, 1_000_000_000).await?;
        assets.insert(id, bytes);
    }

    // Render in a blocking task.
    let format_clone = format;
    let rendered: (Vec<u8>, u32) = tokio::task::spawn_blocking(move || {
        let options = oxidaw_render::RenderOptions { tail_seconds };
        let rendered = oxidaw_render::render(&project, &assets, &options)?;
        let bytes = rendered.encode(format_clone.render_format())?;
        Ok::<_, BoxError>((bytes, rendered.sample_rate))
    })
    .await??;

    let (bytes, _sample_rate) = rendered;

    // Upload the result.
    let output_key = format!("exports/{owner_id}/{job_id}.{}", format.extension());
    storage.upload(&output_key, &bytes).await?;

    // Mark the job done.
    sqlx::query(
        "UPDATE render_jobs SET status = 'done', output_key = $2, \
                output_bytes = $3, heartbeat_at = NULL, finished_at = now() \
         WHERE id = $1",
    )
    .bind(job_id)
    .bind(&output_key)
    .bind(bytes.len() as i64)
    .execute(&state.db)
    .await?;

    Ok(())
}

/// Sweeps old finished jobs and their outputs. Called periodically.
pub async fn sweep(state: &AppState) {
    let doomed: Vec<(Uuid, Option<String>)> = sqlx::query_as(
        "DELETE FROM render_jobs \
         WHERE status IN ('done', 'failed') AND finished_at < now() - $1::interval \
         RETURNING id, output_key",
    )
    .bind(OUTPUT_RETENTION)
    .fetch_all(&state.db)
    .await
    .unwrap_or_default();
    let storage = state.storage.as_deref();
    for (id, key) in doomed {
        if let (Some(storage), Some(key)) = (storage, key) {
            if let Err(error) = storage.delete(&key).await {
                tracing::warn!(%error, key, "couldn't delete export output");
            }
        }
        tracing::info!(job = %id, "swept old render job");
    }
}

/// Starts the periodic sweep task.
pub fn spawn_sweeper(state: AppState) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(3600));
        loop {
            interval.tick().await;
            sweep(&state).await;
        }
    });
}

/// The storage key for a job's output.
pub fn output_key(owner: Uuid, job: Uuid, format: ExportFormat) -> String {
    format!("exports/{owner}/{job}.{}", format.extension())
}
