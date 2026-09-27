//! Audio in the account (ADR-0017 §4).
//!
//! An upload is three steps: ask for a URL (the server checks ownership,
//! size and quota, and records the asset as `pending`), PUT the bytes to
//! storage, then ask the server to check what arrived: the size it agreed
//! to and the first bytes of a format the app decodes. Only then is the
//! asset `ready`, and only ready assets can be downloaded.
//!
//! Asset ids come from the project document and a file is never changed
//! once stored, so asking again for an asset that is ready just says so.

use axum::extract::{Path, State};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{ApiError, Json, Problem};
use crate::storage::{self, Storage, URL_LIFETIME};
use crate::AppState;

/// The largest file accepted: 1 GiB.
pub const MAX_ASSET_BYTES: i64 = 1 << 30;
/// Bytes read to recognize the format.
const SNIFF_BYTES: usize = 64;
/// Assets nothing references are deleted once they're this old, so an
/// upload made just before the document that uses it isn't swept.
const SWEEP_GRACE: &str = "1 day";

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NewAsset {
    pub asset_id: Uuid,
    /// The file's exact size; the upload URL only accepts this many bytes.
    pub size_bytes: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum AssetStatus {
    /// Waiting for the upload and its check.
    Pending,
    /// Stored and checked.
    Ready,
}

/// An asset's state and, while it's pending, where to upload it.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AssetUpload {
    pub status: AssetStatus,
    /// A presigned `PUT` for exactly `sizeBytes` bytes; only when pending.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Seconds the URL stays valid.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_in: Option<u64>,
}

impl AssetUpload {
    const READY: Self = Self {
        status: AssetStatus::Ready,
        url: None,
        expires_in: None,
    };
}

/// A presigned `GET` for a ready asset.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AssetUrl {
    pub url: String,
    pub expires_in: u64,
}

fn storage(state: &AppState) -> Result<&Storage, ApiError> {
    state
        .storage
        .as_deref()
        .ok_or(ApiError::Unavailable("this server doesn't store audio"))
}

/// Starts or resumes an asset's upload.
#[utoipa::path(
    post, path = "/api/v1/projects/{id}/assets", tag = "assets",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    request_body = NewAsset,
    responses(
        (status = 200, body = AssetUpload),
        (status = 404, body = Problem, content_type = "application/problem+json"),
        (status = 422, description = "Empty, or larger than 1 GiB", body = Problem, content_type = "application/problem+json"),
        (status = 503, description = "No object storage configured", body = Problem, content_type = "application/problem+json"),
        (status = 507, description = "Over the account's quota", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Path(project): Path<Uuid>,
    Json(asset): Json<NewAsset>,
) -> Result<Json<AssetUpload>, ApiError> {
    let storage = storage(&state)?;
    if !(1..=MAX_ASSET_BYTES).contains(&asset.size_bytes) {
        return Err(ApiError::Validation(
            "audio files must be between 1 byte and 1 GiB".into(),
        ));
    }
    let mut tx = state.db.begin().await?;
    // One quota check at a time per account.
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
    let status: Option<String> =
        sqlx::query_scalar("SELECT status FROM assets WHERE project_id = $1 AND id = $2")
            .bind(project)
            .bind(asset.asset_id)
            .fetch_optional(&mut *tx)
            .await?;
    if status.as_deref() == Some("ready") {
        return Ok(Json(AssetUpload::READY));
    }
    // Pending and ready assets both count: a pending one may land any moment.
    let used: i64 = sqlx::query_scalar(
        "SELECT coalesce(sum(size_bytes), 0)::bigint FROM assets \
         WHERE owner_id = $1 AND NOT (project_id = $2 AND id = $3)",
    )
    .bind(user.id)
    .bind(project)
    .bind(asset.asset_id)
    .fetch_one(&mut *tx)
    .await?;
    if used + asset.size_bytes > state.quota_bytes {
        return Err(ApiError::QuotaExceeded {
            needed: asset.size_bytes,
            available: (state.quota_bytes - used).max(0),
        });
    }
    sqlx::query(
        "INSERT INTO assets (project_id, id, owner_id, size_bytes, status) \
         VALUES ($1, $2, $3, $4, 'pending') \
         ON CONFLICT (project_id, id) DO UPDATE \
         SET size_bytes = excluded.size_bytes, created_at = now()",
    )
    .bind(project)
    .bind(asset.asset_id)
    .bind(user.id)
    .bind(asset.size_bytes)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let key = Storage::key(project, asset.asset_id);
    Ok(Json(AssetUpload {
        status: AssetStatus::Pending,
        url: Some(storage.upload_url(&key, asset.size_bytes)),
        expires_in: Some(URL_LIFETIME.as_secs()),
    }))
}

/// An owned asset's status and size.
async fn find(
    state: &AppState,
    user: AuthUser,
    project: Uuid,
    asset: Uuid,
) -> Result<(String, i64), ApiError> {
    let row: Option<(String, i64)> = sqlx::query_as(
        "SELECT a.status, a.size_bytes FROM assets a JOIN projects p ON p.id = a.project_id \
         WHERE a.project_id = $1 AND a.id = $2 AND p.owner_id = $3",
    )
    .bind(project)
    .bind(asset)
    .bind(user.id)
    .fetch_optional(&state.db)
    .await?;
    row.ok_or(ApiError::NotFound)
}

/// Checks an uploaded file and makes the asset ready. A file of the wrong
/// size or format is deleted, along with the asset.
#[utoipa::path(
    post, path = "/api/v1/projects/{id}/assets/{assetId}/complete", tag = "assets",
    security(("bearer" = [])),
    params(("id" = Uuid, Path), ("assetId" = Uuid, Path)),
    responses(
        (status = 200, body = AssetUpload),
        (status = 404, body = Problem, content_type = "application/problem+json"),
        (status = 409, description = "Nothing has been uploaded yet", body = Problem, content_type = "application/problem+json"),
        (status = 422, description = "Wrong size, or not audio the app decodes", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn complete(
    State(state): State<AppState>,
    user: AuthUser,
    Path((project, asset)): Path<(Uuid, Uuid)>,
) -> Result<Json<AssetUpload>, ApiError> {
    let storage = storage(&state)?;
    let (status, expected) = find(&state, user, project, asset).await?;
    if status == "ready" {
        return Ok(Json(AssetUpload::READY));
    }
    let key = Storage::key(project, asset);
    let size = storage
        .size(&key)
        .await?
        .ok_or(ApiError::Conflict("the file hasn't been uploaded yet"))?;
    let problem = if size != expected {
        Some(format!("the uploaded file is {size} bytes, not {expected}"))
    } else if storage::sniff(&storage.read_start(&key, SNIFF_BYTES).await?).is_none() {
        Some("the file isn't audio this app can open (WAV, FLAC, Ogg or MP3)".to_owned())
    } else {
        None
    };
    if let Some(problem) = problem {
        storage.delete(&key).await?;
        sqlx::query("DELETE FROM assets WHERE project_id = $1 AND id = $2 AND status = 'pending'")
            .bind(project)
            .bind(asset)
            .execute(&state.db)
            .await?;
        return Err(ApiError::Validation(problem));
    }
    sqlx::query("UPDATE assets SET status = 'ready' WHERE project_id = $1 AND id = $2")
        .bind(project)
        .bind(asset)
        .execute(&state.db)
        .await?;
    Ok(Json(AssetUpload::READY))
}

/// Where to download a ready asset from.
#[utoipa::path(
    get, path = "/api/v1/projects/{id}/assets/{assetId}", tag = "assets",
    security(("bearer" = [])),
    params(("id" = Uuid, Path), ("assetId" = Uuid, Path)),
    responses(
        (status = 200, body = AssetUrl),
        (status = 404, description = "Not in the account, or not uploaded yet", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn download(
    State(state): State<AppState>,
    user: AuthUser,
    Path((project, asset)): Path<(Uuid, Uuid)>,
) -> Result<Json<AssetUrl>, ApiError> {
    let storage = storage(&state)?;
    let (status, _) = find(&state, user, project, asset).await?;
    if status != "ready" {
        return Err(ApiError::NotFound);
    }
    Ok(Json(AssetUrl {
        url: storage.download_url(&Storage::key(project, asset)),
        expires_in: URL_LIFETIME.as_secs(),
    }))
}

/// The keys of every object a project has, for deleting the project.
pub async fn keys(state: &AppState, project: Uuid) -> Result<Vec<String>, ApiError> {
    let ids: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM assets WHERE project_id = $1")
        .bind(project)
        .fetch_all(&state.db)
        .await?;
    Ok(ids
        .into_iter()
        .map(|id| Storage::key(project, id))
        .collect())
}

/// Deletes a project's assets that neither its document nor any version it
/// keeps refers to, once they're past the grace period. Runs after the
/// versions are pruned, since that's when references disappear.
pub async fn sweep(state: &AppState, project: Uuid) -> Result<(), ApiError> {
    let Some(storage) = state.storage.as_deref() else {
        return Ok(());
    };
    let doomed: Vec<Uuid> = sqlx::query_scalar(
        "WITH referenced AS ( \
             SELECT (a->>'id')::uuid AS id \
             FROM projects p, jsonb_array_elements(p.doc->'assets') a WHERE p.id = $1 \
             UNION \
             SELECT (a->>'id')::uuid \
             FROM project_versions v, jsonb_array_elements(v.doc->'assets') a \
             WHERE v.project_id = $1 \
         ) \
         DELETE FROM assets WHERE project_id = $1 \
           AND created_at < now() - $2::interval \
           AND id NOT IN (SELECT id FROM referenced) \
         RETURNING id",
    )
    .bind(project)
    .bind(SWEEP_GRACE)
    .fetch_all(&state.db)
    .await?;
    storage
        .delete_all(doomed.into_iter().map(|id| Storage::key(project, id)))
        .await;
    Ok(())
}
