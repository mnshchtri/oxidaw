//! Projects in the account (ADR-0017 §3).
//!
//! The browser is the working copy; the server keeps the latest uploaded
//! document per project and a history of earlier ones. Every upload names
//! the revision it was based on (`If-Match`), so two browsers can't
//! silently overwrite each other: the second gets 412 and decides.

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use sqlx::types::Json as Jsonb;
use time::OffsetDateTime;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::assets;
use crate::auth::AuthUser;
use crate::error::{ApiError, Json, Problem};
use crate::exports;
use crate::AppState;

/// Project documents can be larger than other bodies (ADR-0017 §6).
pub const DOCUMENT_LIMIT: usize = 8 * 1024 * 1024;
/// How many earlier documents a project keeps.
pub const MAX_VERSIONS: i64 = 50;
/// An upload this long after the newest snapshot takes a new one.
pub const SNAPSHOT_INTERVAL: time::Duration = time::Duration::minutes(10);

pub fn etag(revision: i64) -> HeaderValue {
    HeaderValue::from_str(&format!("\"{revision}\"")).expect("digits and quotes are a valid header")
}

/// The revision in an `If-Match` header: `"7"`. `None` when absent; weak
/// or malformed tags are refused, since only strong ones are ever sent.
fn if_match(headers: &HeaderMap) -> Result<Option<i64>, ApiError> {
    let Some(value) = headers.get(header::IF_MATCH) else {
        return Ok(None);
    };
    value
        .to_str()
        .ok()
        .and_then(|v| v.trim().strip_prefix('"')?.strip_suffix('"')?.parse().ok())
        .map(Some)
        .ok_or(ApiError::BadRequest(
            "If-Match must be a revision such as \"3\"".into(),
        ))
}

/// A project in the account's list: enough for the hub, without the
/// document.
#[derive(Debug, Serialize, ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub id: Uuid,
    pub name: String,
    pub revision: i64,
    /// The document's own `updatedAtMs`: when it was last edited, in
    /// whichever browser.
    pub updated_at_ms: i64,
    pub track_count: i32,
}

/// What an upload or restore answers with. The same revision is in `ETag`.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub id: Uuid,
    pub revision: i64,
}

#[derive(Debug, Serialize, ToSchema, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct VersionSummary {
    /// The revision the project had when this document was current.
    pub revision: i64,
    pub name: String,
    /// When the snapshot was taken, Unix epoch milliseconds.
    pub created_at_ms: i64,
}

#[derive(Debug, Deserialize, IntoParams)]
pub struct PutOptions {
    /// Snapshot the document being replaced, whatever its age. The web app
    /// sets it when resolving a conflict in its own favour.
    #[serde(default)]
    pub snapshot: bool,
}

/// Parses, migrates and validates an uploaded document with the same code
/// the app's schema tests pin.
fn validate(
    body: &[u8],
    id: Uuid,
) -> Result<(oxidaw_project::Project, serde_json::Value), ApiError> {
    use oxidaw_project::ProjectError;
    let text = std::str::from_utf8(body)
        .map_err(|_| ApiError::BadRequest("the document is not UTF-8".into()))?;
    let project = oxidaw_project::load(text).map_err(|error| match error {
        ProjectError::Malformed(e) => {
            ApiError::BadRequest(format!("malformed project document: {e}"))
        }
        ProjectError::UnsupportedVersion { .. } => ApiError::Validation(format!(
            "{error}; update the app on the server before uploading"
        )),
        ProjectError::Invalid(message) => {
            ApiError::Validation(format!("invalid project: {message}"))
        }
    })?;
    if project.id != id {
        return Err(ApiError::Validation(
            "the document's id doesn't match the URL".into(),
        ));
    }
    let doc = serde_json::to_value(&project).map_err(ApiError::internal)?;
    Ok((project, doc))
}

fn with_etag(status: StatusCode, revision: i64, body: impl IntoResponse) -> Response {
    let mut response = (status, body).into_response();
    response.headers_mut().insert(header::ETAG, etag(revision));
    response
}

/// The account's projects, most recently edited first.
#[utoipa::path(
    get, path = "/api/v1/projects", tag = "projects",
    security(("bearer" = [])),
    responses(
        (status = 200, body = [ProjectSummary]),
        (status = 401, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn list(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<Vec<ProjectSummary>>, ApiError> {
    let projects = sqlx::query_as(
        "SELECT id, name, revision, \
                (doc->>'updatedAtMs')::bigint AS updated_at_ms, \
                jsonb_array_length(doc->'tracks') AS track_count \
         FROM projects WHERE owner_id = $1 ORDER BY updated_at_ms DESC",
    )
    .bind(user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(projects))
}

/// A project's document; its revision is the `ETag`.
#[utoipa::path(
    get, path = "/api/v1/projects/{id}", tag = "projects",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 200, description = "The project document (see the app's schema)", body = Object,
         headers(("ETag" = String, description = "The revision, quoted"))),
        (status = 404, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn get(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Response, ApiError> {
    let row: Option<(Jsonb<serde_json::Value>, i64)> =
        sqlx::query_as("SELECT doc, revision FROM projects WHERE id = $1 AND owner_id = $2")
            .bind(id)
            .bind(user.id)
            .fetch_optional(&state.db)
            .await?;
    let (Jsonb(doc), revision) = row.ok_or(ApiError::NotFound)?;
    Ok(with_etag(StatusCode::OK, revision, Json(doc)))
}

/// Uploads a project. Without `If-Match` it creates the project, and fails
/// with 428 if it exists; with `If-Match` it replaces the given revision,
/// and fails with 412 (and the current revision as `ETag`) if another
/// upload came first.
#[utoipa::path(
    put, path = "/api/v1/projects/{id}", tag = "projects",
    security(("bearer" = [])),
    params(
        ("id" = Uuid, Path),
        ("If-Match" = Option<String>, Header, description = "The revision this upload replaces, quoted"),
        PutOptions,
    ),
    request_body(content = Object, description = "A project document"),
    responses(
        (status = 200, description = "Replaced", body = Saved),
        (status = 201, description = "Created", body = Saved),
        (status = 400, description = "Not a project document", body = Problem, content_type = "application/problem+json"),
        (status = 404, description = "Another account's project", body = Problem, content_type = "application/problem+json"),
        (status = 412, description = "Changed since that revision", body = Problem, content_type = "application/problem+json"),
        (status = 413, body = Problem, content_type = "application/problem+json"),
        (status = 422, description = "Invalid, or from a newer app", body = Problem, content_type = "application/problem+json"),
        (status = 428, description = "Exists; If-Match is required", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn put(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Query(options): Query<PutOptions>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    let expected = if_match(&headers)?;
    let (project, doc) = validate(&body, id)?;
    let mut tx = state.db.begin().await?;
    let current: Option<(Uuid, i64)> =
        sqlx::query_as("SELECT owner_id, revision FROM projects WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;

    let Some((owner, current)) = current else {
        if expected.is_some() {
            // Replacing something that isn't there: it was deleted.
            return Err(ApiError::NotFound);
        }
        // Two first uploads racing: the loser's insert hits the primary
        // key and does nothing, and is told to use If-Match.
        let inserted = sqlx::query(
            "INSERT INTO projects (id, owner_id, name, doc, revision) VALUES ($1, $2, $3, $4, 1) \
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(id)
        .bind(user.id)
        .bind(&project.name)
        .bind(Jsonb(&doc))
        .execute(&mut *tx)
        .await?;
        if inserted.rows_affected() == 0 {
            return Err(ApiError::PreconditionRequired(
                "the project exists; send If-Match",
            ));
        }
        tx.commit().await?;
        return Ok(with_etag(
            StatusCode::CREATED,
            1,
            Json(Saved { id, revision: 1 }),
        ));
    };

    // Someone else's project looks like no project at all.
    if owner != user.id {
        return Err(ApiError::NotFound);
    }
    let expected = expected.ok_or(ApiError::PreconditionRequired(
        "the project exists; send If-Match with the revision you have",
    ))?;
    if expected != current {
        return Err(ApiError::PreconditionFailed { expected, current });
    }
    let snapshotted = snapshot_if_due(&mut tx, id, options.snapshot).await?;
    let revision = current + 1;
    sqlx::query(
        "UPDATE projects SET name = $2, doc = $3, revision = $4, updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(&project.name)
    .bind(Jsonb(&doc))
    .bind(revision)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    if snapshotted {
        assets::sweep(&state, id).await?;
    }
    Ok(with_etag(
        StatusCode::OK,
        revision,
        Json(Saved { id, revision }),
    ))
}

/// Copies the current document into the history if forced, or if the
/// newest snapshot is older than [`SNAPSHOT_INTERVAL`] (or there is none),
/// then trims the history to [`MAX_VERSIONS`]. Call with the project's row
/// locked. Returns whether it took a snapshot, since trimming is when audio
/// stops being referenced and can be swept.
async fn snapshot_if_due(
    tx: &mut sqlx::PgConnection,
    id: Uuid,
    force: bool,
) -> Result<bool, ApiError> {
    if !force {
        let newest: Option<OffsetDateTime> = sqlx::query_scalar(
            "SELECT max(created_at) FROM project_versions WHERE project_id = $1",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if newest.is_some_and(|at| OffsetDateTime::now_utc() - at < SNAPSHOT_INTERVAL) {
            return Ok(false);
        }
    }
    sqlx::query(
        "INSERT INTO project_versions (project_id, revision, name, doc) \
         SELECT id, revision, name, doc FROM projects WHERE id = $1 \
         ON CONFLICT (project_id, revision) DO NOTHING",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM project_versions WHERE project_id = $1 AND revision NOT IN \
         (SELECT revision FROM project_versions WHERE project_id = $1 \
          ORDER BY revision DESC LIMIT $2)",
    )
    .bind(id)
    .bind(MAX_VERSIONS)
    .execute(&mut *tx)
    .await?;
    Ok(true)
}

/// Deletes a project, its history and its audio from the account.
#[utoipa::path(
    delete, path = "/api/v1/projects/{id}", tag = "projects",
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
    owned(&state, user, id).await?;
    let mut objects = assets::keys(&state, id).await?;
    // Read the export keys before the rows cascade away, or the files are
    // left in the bucket with nothing pointing at them.
    objects.extend(exports::keys(&state, id).await?);
    let deleted = sqlx::query("DELETE FROM projects WHERE id = $1 AND owner_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&state.db)
        .await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::NotFound);
    }
    if let Some(storage) = state.storage.as_deref() {
        storage.delete_all(objects).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn owned(state: &AppState, user: AuthUser, id: Uuid) -> Result<(), ApiError> {
    let found: Option<i32> =
        sqlx::query_scalar("SELECT 1 FROM projects WHERE id = $1 AND owner_id = $2")
            .bind(id)
            .bind(user.id)
            .fetch_optional(&state.db)
            .await?;
    found.map(|_| ()).ok_or(ApiError::NotFound)
}

/// A project's earlier documents, newest first.
#[utoipa::path(
    get, path = "/api/v1/projects/{id}/versions", tag = "projects",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    responses(
        (status = 200, body = [VersionSummary]),
        (status = 404, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn versions(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<Vec<VersionSummary>>, ApiError> {
    owned(&state, user, id).await?;
    let versions = sqlx::query_as(
        "SELECT revision, name, \
                (extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms \
         FROM project_versions WHERE project_id = $1 ORDER BY revision DESC",
    )
    .bind(id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(versions))
}

/// Makes an earlier document the current one, at a new revision. The
/// document it replaces is snapshotted first, so a restore can be undone.
#[utoipa::path(
    post, path = "/api/v1/projects/{id}/versions/{revision}/restore", tag = "projects",
    security(("bearer" = [])),
    params(("id" = Uuid, Path), ("revision" = i64, Path)),
    responses(
        (status = 200, description = "Restored; fetch the project for its document", body = Saved),
        (status = 404, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn restore(
    State(state): State<AppState>,
    user: AuthUser,
    Path((id, from)): Path<(Uuid, i64)>,
) -> Result<Response, ApiError> {
    let mut tx = state.db.begin().await?;
    let current: Option<i64> = sqlx::query_scalar(
        "SELECT revision FROM projects WHERE id = $1 AND owner_id = $2 FOR UPDATE",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&mut *tx)
    .await?;
    let current = current.ok_or(ApiError::NotFound)?;
    let version: Option<(String, Jsonb<serde_json::Value>)> = sqlx::query_as(
        "SELECT name, doc FROM project_versions WHERE project_id = $1 AND revision = $2",
    )
    .bind(id)
    .bind(from)
    .fetch_optional(&mut *tx)
    .await?;
    let (name, Jsonb(doc)) = version.ok_or(ApiError::NotFound)?;
    snapshot_if_due(&mut tx, id, true).await?;
    let revision = current + 1;
    sqlx::query(
        "UPDATE projects SET name = $2, doc = $3, revision = $4, updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(name)
    .bind(Jsonb(doc))
    .bind(revision)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    assets::sweep(&state, id).await?;
    Ok(with_etag(
        StatusCode::OK,
        revision,
        Json(Saved { id, revision }),
    ))
}
