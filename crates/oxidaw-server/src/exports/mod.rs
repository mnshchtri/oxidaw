//! Server-side exports (ADR-0018 §6).
//!
//! Asking for an export records a job with a copy of the project's
//! current document; a worker ([`worker`]) renders it with
//! `oxidaw_render`, the same code the parity test pins, and uploads the
//! file. The browser polls the job and downloads the result through a
//! presigned URL. Outputs are temporary: they're swept 7 days after they
//! finish, and don't count against the quota.

pub mod worker;

use std::fmt::Write;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::assets::AssetUrl;
use crate::auth::AuthUser;
use crate::error::{ApiError, Json, Problem};
use crate::storage::{Storage, URL_LIFETIME};
use crate::AppState;

/// Unfinished jobs an account may have at once.
pub const MAX_UNFINISHED: i64 = 3;

/// What to write: the formats of `oxidaw_render::Format`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Wav16,
    Wav24,
    Wav32f,
    Flac16,
    Flac24,
}

impl ExportFormat {
    pub fn render_format(self) -> oxidaw_render::Format {
        use oxidaw_render::Format;
        match self {
            Self::Wav16 => Format::Wav16,
            Self::Wav24 => Format::Wav24,
            Self::Wav32f => Format::Wav32f,
            Self::Flac16 => Format::Flac16,
            Self::Flac24 => Format::Flac24,
        }
    }

    /// The name stored in the database and used in the API.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wav16 => "wav16",
            Self::Wav24 => "wav24",
            Self::Wav32f => "wav32f",
            Self::Flac16 => "flac16",
            Self::Flac24 => "flac24",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        [
            Self::Wav16,
            Self::Wav24,
            Self::Wav32f,
            Self::Flac16,
            Self::Flac24,
        ]
        .into_iter()
        .find(|f| f.as_str() == name)
    }

    pub fn content_type(self) -> &'static str {
        match self.render_format().extension() {
            "flac" => "audio/flac",
            _ => "audio/wav",
        }
    }
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NewExport {
    pub format: ExportFormat,
    /// Seconds after the last clip, 0 to 30; 2 when left out.
    #[serde(default = "default_tail")]
    pub tail_seconds: f64,
}

fn default_tail() -> f64 {
    oxidaw_render::DEFAULT_TAIL_SECONDS
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    /// Waiting for a worker.
    Pending,
    /// Being rendered.
    Running,
    /// Ready to download.
    Done,
    /// Given up on; `error` says why.
    Failed,
}

impl JobStatus {
    fn parse(name: &str) -> Self {
        match name {
            "running" => Self::Running,
            "done" => Self::Done,
            "failed" => Self::Failed,
            _ => Self::Pending,
        }
    }
}

/// An export and how far it has got.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExportJob {
    pub id: Uuid,
    pub project_id: Uuid,
    /// The project's revision when the export was asked for.
    pub revision: i64,
    pub format: ExportFormat,
    pub tail_seconds: f64,
    pub status: JobStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_bytes: Option<i64>,
    /// What the download is saved as: the project's name and the extension.
    pub file_name: String,
    pub created_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<i64>,
}

#[derive(sqlx::FromRow)]
struct JobRow {
    id: Uuid,
    project_id: Uuid,
    revision: i64,
    format: String,
    tail_ms: i32,
    status: String,
    error: Option<String>,
    output_bytes: Option<i64>,
    name: String,
    created_at_ms: i64,
    finished_at_ms: Option<i64>,
}

/// The columns a [`JobRow`] reads. A macro rather than a `const` so that
/// `concat!` keeps each query a `&'static str`, which sqlx requires of
/// query text (anything built at run time might hold user input).
macro_rules! job_columns {
    () => {
        "id, project_id, revision, format, tail_ms, status, error, output_bytes, \
         coalesce(doc->>'name', '') AS name, \
         (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms, \
         (extract(epoch FROM finished_at) * 1000)::bigint AS finished_at_ms"
    };
}

impl From<JobRow> for ExportJob {
    fn from(row: JobRow) -> Self {
        // Only the API writes `format`, so it always parses.
        let format = ExportFormat::parse(&row.format).unwrap_or(ExportFormat::Wav24);
        Self {
            id: row.id,
            project_id: row.project_id,
            revision: row.revision,
            format,
            tail_seconds: f64::from(row.tail_ms) / 1000.0,
            status: JobStatus::parse(&row.status),
            error: row.error,
            output_bytes: row.output_bytes,
            file_name: file_name(&row.name, format),
            created_at_ms: row.created_at_ms,
            finished_at_ms: row.finished_at_ms,
        }
    }
}

fn file_name(project_name: &str, format: ExportFormat) -> String {
    let name = project_name.trim();
    let name = if name.is_empty() { "Untitled" } else { name };
    format!("{name}.{}", format.render_format().extension())
}

/// `Content-Disposition` for saving as `name`: a plain-ASCII `filename`
/// for old clients, and the exact name in `filename*` (RFC 6266).
pub fn content_disposition(name: &str) -> String {
    let ascii: String = name
        .chars()
        .map(|c| match c {
            'A'..='Z' | 'a'..='z' | '0'..='9' | ' ' | '-' | '_' | '.' | '(' | ')' => c,
            _ => '_',
        })
        .collect();
    let mut encoded = String::with_capacity(name.len());
    for byte in name.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char)
            }
            _ => write!(encoded, "%{byte:02X}").expect("writing to a String can't fail"),
        }
    }
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
}

fn storage(state: &AppState) -> Result<&Storage, ApiError> {
    state
        .storage
        .as_deref()
        .ok_or(ApiError::Unavailable("this server doesn't store exports"))
}

/// Asks for an export of the project's current revision.
#[utoipa::path(
    post, path = "/api/v1/projects/{id}/exports", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    request_body = NewExport,
    responses(
        (status = 202, body = ExportJob),
        (status = 404, body = Problem, content_type = "application/problem+json"),
        (status = 409, description = "Audio the project plays isn't in the account yet", body = Problem, content_type = "application/problem+json"),
        (status = 422, description = "A tail outside 0–30 s, or nothing to render", body = Problem, content_type = "application/problem+json"),
        (status = 429, description = "The account already has 3 unfinished exports", body = Problem, content_type = "application/problem+json"),
        (status = 503, description = "No object storage configured", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Path(project): Path<Uuid>,
    Json(request): Json<NewExport>,
) -> Result<(StatusCode, Json<ExportJob>), ApiError> {
    storage(&state)?;
    let tail = request.tail_seconds;
    if !(0.0..=oxidaw_render::MAX_TAIL_SECONDS).contains(&tail) {
        return Err(ApiError::Validation(format!(
            "the tail must be 0 to {} seconds",
            oxidaw_render::MAX_TAIL_SECONDS
        )));
    }
    let tail_ms = (tail * 1000.0).round() as i32;

    let mut tx = state.db.begin().await?;
    // One job count at a time per account.
    sqlx::query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE")
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    let row: Option<(i64, String)> =
        sqlx::query_as("SELECT revision, doc::text FROM projects WHERE id = $1 AND owner_id = $2")
            .bind(project)
            .bind(user.id)
            .fetch_optional(&mut *tx)
            .await?;
    let (revision, doc) = row.ok_or(ApiError::NotFound)?;
    // Stored documents passed the same check on upload.
    let parsed = oxidaw_project::load(&doc).map_err(ApiError::internal)?;
    let layout = oxidaw_render::Layout::of(&parsed);
    if layout.end_frame == 0 {
        return Err(ApiError::Validation(
            "nothing to render: no clip plays".into(),
        ));
    }
    let ready: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM assets WHERE project_id = $1 AND status = 'ready' AND id = ANY($2)",
    )
    .bind(project)
    .bind(&layout.assets)
    .fetch_all(&mut *tx)
    .await?;
    let missing: Vec<String> = parsed
        .assets
        .iter()
        .filter(|a| layout.assets.contains(&a.id) && !ready.contains(&a.id))
        .map(|a| a.name.clone())
        .collect();
    if !missing.is_empty() {
        return Err(ApiError::Conflict(
            format!(
                "this audio isn't in the account yet: {}",
                missing.join(", ")
            )
            .into(),
        ));
    }
    let unfinished: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM render_jobs WHERE owner_id = $1 AND status IN ('pending', 'running')",
    )
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;
    if unfinished >= MAX_UNFINISHED {
        return Err(ApiError::TooManyRequests { retry_after: None });
    }
    let job: JobRow = sqlx::query_as(concat!(
        "INSERT INTO render_jobs (owner_id, project_id, revision, doc, format, tail_ms) \
         VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING ",
        job_columns!()
    ))
    .bind(user.id)
    .bind(project)
    .bind(revision)
    .bind(&doc)
    .bind(request.format.as_str())
    .bind(tail_ms)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok((StatusCode::ACCEPTED, Json(job.into())))
}

/// A project's exports, newest first.
#[utoipa::path(
    get, path = "/api/v1/projects/{id}/exports", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 200, body = [ExportJob]),
        (status = 404, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn list(
    State(state): State<AppState>,
    user: AuthUser,
    Path(project): Path<Uuid>,
) -> Result<Json<Vec<ExportJob>>, ApiError> {
    let owned: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM projects WHERE id = $1 AND owner_id = $2")
            .bind(project)
            .bind(user.id)
            .fetch_optional(&state.db)
            .await?;
    owned.ok_or(ApiError::NotFound)?;
    let jobs: Vec<JobRow> = sqlx::query_as(concat!(
        "SELECT ",
        job_columns!(),
        " FROM render_jobs WHERE project_id = $1 AND owner_id = $2 ORDER BY created_at DESC"
    ))
    .bind(project)
    .bind(user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(jobs.into_iter().map(ExportJob::from).collect()))
}

async fn find(state: &AppState, user: AuthUser, id: Uuid) -> Result<JobRow, ApiError> {
    let job: Option<JobRow> = sqlx::query_as(concat!(
        "SELECT ",
        job_columns!(),
        " FROM render_jobs WHERE id = $1 AND owner_id = $2"
    ))
    .bind(id)
    .bind(user.id)
    .fetch_optional(&state.db)
    .await?;
    job.ok_or(ApiError::NotFound)
}

/// One export.
#[utoipa::path(
    get, path = "/api/v1/exports/{id}", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 200, body = ExportJob),
        (status = 404, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn get(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<ExportJob>, ApiError> {
    Ok(Json(find(&state, user, id).await?.into()))
}

/// Where to download a finished export from. The URL's response saves the
/// file under the project's name.
#[utoipa::path(
    get, path = "/api/v1/exports/{id}/download", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 200, body = AssetUrl),
        (status = 404, body = Problem, content_type = "application/problem+json"),
        (status = 409, description = "The export isn't finished", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn download(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<AssetUrl>, ApiError> {
    let storage = storage(&state)?;
    let row: Option<(Option<String>, String)> = sqlx::query_as(
        "SELECT output_key, status FROM render_jobs WHERE id = $1 AND owner_id = $2",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&state.db)
    .await?;
    let (key, status) = row.ok_or(ApiError::NotFound)?;
    let key = match (key, status.as_str()) {
        (Some(key), "done") => key,
        _ => return Err(ApiError::Conflict("the export isn't finished".into())),
    };
    let job: ExportJob = find(&state, user, id).await?.into();
    Ok(Json(AssetUrl {
        url: storage.download_url_as(&key, &content_disposition(&job.file_name)),
        expires_in: URL_LIFETIME.as_secs(),
    }))
}

/// Deletes an export and its file. A running one is dropped when its
/// render finishes.
#[utoipa::path(
    delete, path = "/api/v1/exports/{id}", tag = "exports",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 204),
        (status = 404, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn delete(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let deleted: Option<Option<String>> = sqlx::query_scalar(
        "DELETE FROM render_jobs WHERE id = $1 AND owner_id = $2 RETURNING output_key",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&state.db)
    .await?;
    let key = deleted.ok_or(ApiError::NotFound)?;
    if let (Some(storage), Some(key)) = (state.storage.as_deref(), key) {
        storage.delete_all([key]).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// The output keys of a project's exports, for deleting the project.
pub async fn keys(state: &AppState, project: Uuid) -> Result<Vec<String>, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT output_key FROM render_jobs WHERE project_id = $1 AND output_key IS NOT NULL",
    )
    .bind(project)
    .fetch_all(&state.db)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispositions_keep_the_name_and_stay_ascii() {
        assert_eq!(
            content_disposition("My song.wav"),
            "attachment; filename=\"My song.wav\"; filename*=UTF-8''My%20song.wav"
        );
        assert_eq!(
            content_disposition("Café \"live\"/2.flac"),
            "attachment; filename=\"Caf_ _live__2.flac\"; \
             filename*=UTF-8''Caf%C3%A9%20%22live%22%2F2.flac"
        );
    }

    #[test]
    fn file_names_fall_back_for_blank_projects() {
        assert_eq!(file_name("  Demo ", ExportFormat::Flac16), "Demo.flac");
        assert_eq!(file_name("", ExportFormat::Wav32f), "Untitled.wav");
    }

    #[test]
    fn formats_round_trip() {
        for format in [
            ExportFormat::Wav16,
            ExportFormat::Wav24,
            ExportFormat::Wav32f,
            ExportFormat::Flac16,
            ExportFormat::Flac24,
        ] {
            assert_eq!(ExportFormat::parse(format.as_str()), Some(format));
            assert_eq!(
                format.as_str().parse::<oxidaw_render::Format>(),
                Ok(format.render_format())
            );
        }
    }
}
