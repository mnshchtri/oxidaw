//! Effect presets in the account (ADR-0017 §5).
//!
//! A preset is small and edited in one place at a time, so there are no
//! revisions: the last save wins. Ids come from the browser, which makes
//! `PUT` both create and replace, and a retried save harmless.

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Serialize;
use sqlx::types::Json as Jsonb;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{ApiError, Json, Problem};
use crate::AppState;

/// The most presets an account keeps.
pub const MAX_PRESETS: i64 = 500;

/// A preset document (`schemaVersion`, `name`, `effects`) with the id and
/// save time the account keeps it under.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StoredPreset {
    pub id: Uuid,
    /// When it was last saved, Unix epoch milliseconds.
    pub updated_at_ms: i64,
    pub schema_version: u32,
    pub name: String,
    /// The chain, in processing order: `{type, enabled, params}` each.
    #[schema(value_type = Vec<Object>)]
    pub effects: serde_json::Value,
}

fn stored(id: Uuid, updated_at: OffsetDateTime, preset: oxidaw_project::Preset) -> StoredPreset {
    StoredPreset {
        id,
        updated_at_ms: (updated_at.unix_timestamp_nanos() / 1_000_000) as i64,
        schema_version: preset.schema_version,
        name: preset.name,
        effects: serde_json::to_value(preset.effects).unwrap_or_default(),
    }
}

/// Parses and validates a preset with the same code as the app's tests.
fn validate(body: &[u8]) -> Result<oxidaw_project::Preset, ApiError> {
    use oxidaw_project::ProjectError;
    let text = std::str::from_utf8(body)
        .map_err(|_| ApiError::BadRequest("the preset is not UTF-8".into()))?;
    oxidaw_project::load_preset(text).map_err(|error| match error {
        ProjectError::Malformed(e) => ApiError::BadRequest(format!("malformed preset: {e}")),
        other => ApiError::Validation(other.to_string()),
    })
}

/// The account's presets, by name.
#[utoipa::path(
    get, path = "/api/v1/presets", tag = "presets",
    security(("bearer" = [])),
    responses(
        (status = 200, body = [StoredPreset]),
        (status = 401, body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn list(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<Vec<StoredPreset>>, ApiError> {
    let rows: Vec<(Uuid, OffsetDateTime, Jsonb<oxidaw_project::Preset>)> = sqlx::query_as(
        "SELECT id, updated_at, doc FROM presets WHERE owner_id = $1 ORDER BY lower(name), id",
    )
    .bind(user.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(
        rows.into_iter()
            .map(|(id, at, Jsonb(preset))| stored(id, at, preset))
            .collect(),
    ))
}

/// Saves a preset under the browser's id, creating or replacing it.
#[utoipa::path(
    put, path = "/api/v1/presets/{id}", tag = "presets",
    security(("bearer" = [])),
    params(("id" = Uuid, Path)),
    request_body(content = Object, description = "A preset document: `schemaVersion`, `name`, `effects`"),
    responses(
        (status = 200, description = "Replaced", body = StoredPreset),
        (status = 201, description = "Created", body = StoredPreset),
        (status = 400, body = Problem, content_type = "application/problem+json"),
        (status = 404, description = "Another account's preset", body = Problem, content_type = "application/problem+json"),
        (status = 422, description = "Invalid, or the account has 500 presets", body = Problem, content_type = "application/problem+json"),
    ),
)]
pub async fn put(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    body: Bytes,
) -> Result<(StatusCode, Json<StoredPreset>), ApiError> {
    let preset = validate(&body)?;
    let mut tx = state.db.begin().await?;
    // One count at a time per account.
    sqlx::query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE")
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    let owner: Option<Uuid> = sqlx::query_scalar("SELECT owner_id FROM presets WHERE id = $1")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
    let created = match owner {
        Some(owner) if owner != user.id => return Err(ApiError::NotFound),
        Some(_) => false,
        None => {
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM presets WHERE owner_id = $1")
                .bind(user.id)
                .fetch_one(&mut *tx)
                .await?;
            if count >= MAX_PRESETS {
                return Err(ApiError::Validation(format!(
                    "an account keeps at most {MAX_PRESETS} presets"
                )));
            }
            true
        }
    };
    let updated_at: OffsetDateTime = sqlx::query_scalar(
        "INSERT INTO presets (id, owner_id, name, doc) VALUES ($1, $2, $3, $4) \
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, doc = excluded.doc, \
         updated_at = now() RETURNING updated_at",
    )
    .bind(id)
    .bind(user.id)
    .bind(&preset.name)
    .bind(Jsonb(&preset))
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(stored(id, updated_at, preset))))
}

/// Deletes a preset from the account.
#[utoipa::path(
    delete, path = "/api/v1/presets/{id}", tag = "presets",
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
    let deleted = sqlx::query("DELETE FROM presets WHERE id = $1 AND owner_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&state.db)
        .await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::NotFound);
    }
    Ok(StatusCode::NO_CONTENT)
}
