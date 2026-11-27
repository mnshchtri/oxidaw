//! The export worker (ADR-0018 §6): claims pending jobs one at a time,
//! renders them off the async threads, and uploads the file.
//!
//! Jobs are claimed with `FOR UPDATE SKIP LOCKED`, so any number of
//! workers on any number of instances share the queue without handing one
//! job to two of them. A running job's heartbeat is refreshed while it
//! works; one whose heartbeat goes stale (its worker died) goes back to
//! the queue, and after three claims it fails.

use std::time::Duration;

use tokio::sync::watch;
use uuid::Uuid;

use super::ExportFormat;
use crate::storage::Storage;
use crate::AppState;

/// How often an idle worker looks for work.
pub const POLL_INTERVAL: Duration = Duration::from_secs(2);
/// How often a running job's heartbeat is refreshed.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
/// A running job whose heartbeat is older than this is requeued.
const STALE_AFTER: &str = "10 minutes";
/// Claims before a job fails.
pub const MAX_ATTEMPTS: i32 = 3;
/// Finished jobs and their files are deleted after this.
const KEEP_FOR: &str = "7 days";
/// How often the requeue and the sweep run.
const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// A claimed job.
#[derive(sqlx::FromRow)]
struct Claimed {
    id: Uuid,
    owner_id: Uuid,
    project_id: Uuid,
    doc: String,
    format: String,
    tail_ms: i32,
}

/// Why a job didn't finish.
#[derive(Debug)]
enum JobError {
    /// The job itself can't be rendered; trying again won't help.
    Fail(String),
    /// Something outside the job went wrong; it may work next time.
    Retry(String),
}

impl From<sqlx::Error> for JobError {
    fn from(error: sqlx::Error) -> Self {
        Self::Retry(error.to_string())
    }
}

impl From<crate::storage::StorageError> for JobError {
    fn from(error: crate::storage::StorageError) -> Self {
        Self::Retry(error.to_string())
    }
}

/// Starts `count` workers; they stop claiming jobs once `shutdown` turns
/// true. Only one of them runs the maintenance.
pub fn spawn(state: AppState, count: u32, shutdown: watch::Receiver<bool>) {
    if state.storage.is_none() || count == 0 {
        return;
    }
    for n in 0..count {
        tokio::spawn(run(state.clone(), n == 0, shutdown.clone()));
    }
    tracing::info!(workers = count, "export workers started");
}

async fn run(state: AppState, maintain: bool, mut shutdown: watch::Receiver<bool>) {
    let mut last_maintenance: Option<tokio::time::Instant> = None;
    while !*shutdown.borrow() {
        if maintain && last_maintenance.is_none_or(|t| t.elapsed() >= MAINTENANCE_INTERVAL) {
            if let Err(error) = maintenance(&state).await {
                tracing::warn!(%error, "export maintenance failed");
            }
            last_maintenance = Some(tokio::time::Instant::now());
        }
        let worked = match run_once(&state).await {
            Ok(worked) => worked,
            Err(error) => {
                tracing::warn!(%error, "couldn't claim an export");
                false
            }
        };
        if !worked {
            tokio::select! {
                _ = shutdown.changed() => {},
                () = tokio::time::sleep(POLL_INTERVAL) => {},
            }
        }
    }
}

/// Claims and processes one pending job; `false` when there was none.
pub async fn run_once(state: &AppState) -> Result<bool, sqlx::Error> {
    let Some(storage) = state.storage.as_deref() else {
        return Ok(false);
    };
    let claimed: Option<Claimed> = sqlx::query_as(
        "UPDATE render_jobs SET status = 'running', attempts = attempts + 1, \
             started_at = now(), heartbeat_at = now(), error = NULL \
         WHERE id = ( \
             SELECT id FROM render_jobs WHERE status = 'pending' \
             ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1 \
         ) \
         RETURNING id, owner_id, project_id, doc::text AS doc, format, tail_ms",
    )
    .fetch_optional(&state.db)
    .await?;
    let Some(job) = claimed else {
        return Ok(false);
    };
    let id = job.id;
    tracing::info!(job = %id, "export started");

    // The heartbeat runs beside the work and stops with it.
    let heartbeat = {
        let db = state.db.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(HEARTBEAT_INTERVAL);
            interval.tick().await;
            loop {
                interval.tick().await;
                let _ = sqlx::query(
                    "UPDATE render_jobs SET heartbeat_at = now() \
                     WHERE id = $1 AND status = 'running'",
                )
                .bind(id)
                .execute(&db)
                .await;
            }
        })
    };
    let result = process(state, storage, &job).await;
    heartbeat.abort();

    match result {
        Ok(()) => tracing::info!(job = %id, "export done"),
        Err(JobError::Fail(message)) => {
            tracing::info!(job = %id, error = %message, "export failed");
            sqlx::query(
                "UPDATE render_jobs SET status = 'failed', error = $2, finished_at = now() \
                 WHERE id = $1 AND status = 'running'",
            )
            .bind(id)
            .bind(message)
            .execute(&state.db)
            .await?;
        }
        Err(JobError::Retry(message)) => {
            tracing::warn!(job = %id, error = %message, "export interrupted");
            requeue(state, id, &message).await?;
        }
    }
    Ok(true)
}

/// Puts a running job back in the queue, or fails it after its last try.
async fn requeue(state: &AppState, id: Uuid, message: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE render_jobs SET \
             status = CASE WHEN attempts >= $3 THEN 'failed' ELSE 'pending' END, \
             finished_at = CASE WHEN attempts >= $3 THEN now() END, \
             error = $2 \
         WHERE id = $1 AND status = 'running'",
    )
    .bind(id)
    .bind(message)
    .bind(MAX_ATTEMPTS)
    .execute(&state.db)
    .await?;
    Ok(())
}

async fn process(state: &AppState, storage: &Storage, job: &Claimed) -> Result<(), JobError> {
    let format = ExportFormat::parse(&job.format)
        .ok_or_else(|| JobError::Fail(format!("unknown format {:?}", job.format)))?;
    let project = oxidaw_project::load(&job.doc).map_err(|e| JobError::Fail(e.to_string()))?;

    let mut assets = oxidaw_render::Assets::new();
    for id in oxidaw_render::Layout::of(&project).assets {
        let bytes = storage
            .get(&Storage::key(job.project_id, id))
            .await?
            .ok_or_else(|| {
                let name = project
                    .assets
                    .iter()
                    .find(|a| a.id == id)
                    .map_or_else(|| id.to_string(), |a| a.name.clone());
                JobError::Fail(format!("{name} is no longer in the account"))
            })?;
        assets.insert(id, bytes);
    }

    let options = oxidaw_render::RenderOptions {
        tail_seconds: f64::from(job.tail_ms) / 1000.0,
    };
    // Rendering is CPU-bound for seconds to minutes: off the async threads.
    let bytes = tokio::task::spawn_blocking(move || {
        oxidaw_render::render(&project, &assets, &options)
            .map_err(|e| e.to_string())?
            .encode(format.render_format())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| JobError::Retry(format!("the render stopped: {e}")))?
    .map_err(JobError::Fail)?;

    let key = Storage::export_key(job.owner_id, job.id, format.render_format().extension());
    let size = bytes.len() as i64;
    storage.put(&key, bytes, format.content_type()).await?;
    let finished = sqlx::query(
        "UPDATE render_jobs SET status = 'done', output_key = $2, output_bytes = $3, \
             finished_at = now(), error = NULL \
         WHERE id = $1 AND status = 'running'",
    )
    .bind(job.id)
    .bind(&key)
    .bind(size)
    .execute(&state.db)
    .await?;
    if finished.rows_affected() == 0 {
        // Deleted (or requeued as stale) while it rendered: nothing will
        // ever point at this file.
        storage.delete_all([key]).await;
    }
    Ok(())
}

/// Requeues stale jobs and sweeps expired ones.
pub async fn maintenance(state: &AppState) -> Result<(), sqlx::Error> {
    let requeued = sqlx::query(
        "UPDATE render_jobs SET \
             status = CASE WHEN attempts >= $1 THEN 'failed' ELSE 'pending' END, \
             finished_at = CASE WHEN attempts >= $1 THEN now() END, \
             error = CASE WHEN attempts >= $1 \
                 THEN 'the render was interrupted too many times' END \
         WHERE status = 'running' AND heartbeat_at < now() - $2::interval",
    )
    .bind(MAX_ATTEMPTS)
    .bind(STALE_AFTER)
    .execute(&state.db)
    .await?;
    if requeued.rows_affected() > 0 {
        tracing::warn!(jobs = requeued.rows_affected(), "requeued stale exports");
    }
    let expired: Vec<Option<String>> = sqlx::query_scalar(
        "DELETE FROM render_jobs WHERE finished_at < now() - $1::interval RETURNING output_key",
    )
    .bind(KEEP_FOR)
    .fetch_all(&state.db)
    .await?;
    if let Some(storage) = state.storage.as_deref() {
        storage.delete_all(expired.into_iter().flatten()).await;
    }
    Ok(())
}
