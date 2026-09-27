//! `oxidaw-server`: serves the API (and, with `OXIDAW_WEB_DIR`, the web
//! app). `oxidaw-server reset-password <email>` sets a new password read
//! from stdin; with no email delivery yet, that is how an operator helps
//! someone who forgot theirs (ADR-0017 §2).

use std::process::ExitCode;

use oxidaw_server::config::Config;
use tokio::sync::watch;
use oxidaw_server::{app, auth, exports, serve, AppState, MIGRATOR};
use sqlx::postgres::PgPoolOptions;
use tokio::io::AsyncBufReadExt;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> ExitCode {
    let config = match Config::from_env() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("oxidaw-server: {error}");
            return ExitCode::FAILURE;
        }
    };
    init_tracing(config.log_json);

    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        [] | ["serve"] => run(config).await,
        ["reset-password", email] => reset_password(config, email).await,
        _ => Err("usage: oxidaw-server [serve | reset-password <email>]".into()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!("{error}");
            ExitCode::FAILURE
        }
    }
}

type BoxError = Box<dyn std::error::Error>;

fn init_tracing(json: bool) {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,tower_http=info,sqlx=warn"));
    let builder = tracing_subscriber::fmt().with_env_filter(filter);
    if json {
        builder.json().init();
    } else {
        builder.init();
    }
}

async fn connect(config: &Config) -> Result<sqlx::PgPool, BoxError> {
    let db = PgPoolOptions::new()
        .max_connections(10)
        .connect(&config.database_url)
        .await
        .map_err(|e| format!("can't connect to DATABASE_URL: {e}"))?;
    MIGRATOR
        .run(&db)
        .await
        .map_err(|e| format!("migrations failed: {e}"))?;
    Ok(db)
}

async fn run(config: Config) -> Result<(), BoxError> {
    let db = connect(&config).await?;
    let state = AppState::new(db, &config);
    match state.storage.as_deref() {
        Some(storage) => storage.ensure_bucket().await?,
        None => tracing::info!("no S3_ENDPOINT: accounts keep project documents, not audio"),
    }
    let (shutdown_tx, shutdown_rx) = watch::channel(());
    if state.exports {
        // Only now, so a job is never claimed before its project's audio
        // can be read.
        exports::spawn(
            state.clone(),
            config.export_workers,
            config.export_retention_days,
            shutdown_rx,
        );
        tracing::info!(
            workers = config.export_workers,
            retention_days = config.export_retention_days,
            "rendering exports on the server"
        );
    } else {
        tracing::info!("no export workers: exports run in the browser only");
    }
    let router = app(state, &config);
    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .map_err(|e| format!("can't listen on {}: {e}", config.listen))?;
    tracing::info!(address = %config.listen, web_dir = ?config.web_dir, "oxidaw-server listening");
    serve(listener, router, shutdown_tx).await?;
    Ok(())
}

async fn reset_password(config: Config, email: &str) -> Result<(), BoxError> {
    eprintln!("New password for {email} (one line on stdin):");
    let mut line = String::new();
    tokio::io::BufReader::new(tokio::io::stdin())
        .read_line(&mut line)
        .await?;
    let password = line.trim_end_matches(['\r', '\n']).to_owned();
    let db = connect(&config).await?;
    if auth::reset_password(&db, email, password)
        .await
        .map_err(|e| e.to_string())?
    {
        eprintln!("Password changed; every session of {email} has been signed out.");
        Ok(())
    } else {
        Err(format!("no account for {email}").into())
    }
}
