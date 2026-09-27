//! Settings from the environment (ADR-0017 §6). Everything has a default
//! except the database and the token secret: starting without those fails
//! with a message that names the variable. Object storage is optional:
//! without `S3_ENDPOINT`, accounts keep project documents but not audio.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

/// The shortest HS256 secret accepted: the key should be as long as the
/// hash output (RFC 7518 §3.2).
pub const MIN_JWT_SECRET_BYTES: usize = 32;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ConfigError {
    #[error("{0} is not set")]
    Missing(&'static str),
    #[error("{name} is invalid: {reason}")]
    Invalid { name: &'static str, reason: String },
}

#[derive(Clone)]
pub struct Config {
    pub database_url: String,
    pub jwt_secret: Vec<u8>,
    /// `OXIDAW_LISTEN`, `0.0.0.0:8080` by default.
    pub listen: SocketAddr,
    /// `OXIDAW_WEB_DIR`: the built web app to serve next to the API. Unset
    /// means API only (development, where Vite serves the app).
    pub web_dir: Option<PathBuf>,
    /// `OXIDAW_COOKIE_SECURE=false` drops the cookie's `Secure` flag, for
    /// plain-HTTP development away from `localhost`.
    pub cookie_secure: bool,
    /// `OXIDAW_TRUST_PROXY=true` takes the client address from
    /// `X-Forwarded-For` and friends for rate limiting. Only set it behind
    /// a proxy that overwrites those headers, or clients can pick their own.
    pub trust_proxy: bool,
    /// `OXIDAW_LOG_FORMAT=json` for production logs.
    pub log_json: bool,
    pub auth_rate_limit: RateLimit,
    /// Where imported audio is kept, from the `S3_*` settings.
    pub storage: Option<StorageConfig>,
    /// `OXIDAW_QUOTA_BYTES`: audio per account, 10 GiB by default.
    pub quota_bytes: i64,
    /// `OXIDAW_EXPORT_WORKERS`: render jobs run in parallel, 1 by default.
    /// Each one holds a whole project's audio in memory while it renders,
    /// so this is also the memory bound of the export path.
    pub export_workers: usize,
    /// `OXIDAW_EXPORT_RETENTION_DAYS`: how long a finished job and its file
    /// are kept, 7 by default (ADR-0018 §6).
    pub export_retention_days: i64,
}

/// An S3-compatible bucket, addressed path-style (`<endpoint>/<bucket>/<key>`),
/// which MinIO, S3 and R2 all accept.
#[derive(Clone)]
pub struct StorageConfig {
    /// `S3_ENDPOINT`: where the server reaches the storage, e.g.
    /// `http://minio:9000`.
    pub endpoint: reqwest::Url,
    /// `S3_PUBLIC_ENDPOINT`: where browsers reach it, if different (inside
    /// compose, the server says `minio:9000` and the browser `localhost:9000`).
    /// Presigned URLs sign the host, so browsers' URLs are signed for this one.
    pub public_endpoint: reqwest::Url,
    /// `S3_REGION`, `us-east-1` by default; MinIO accepts any.
    pub region: String,
    /// `S3_BUCKET`, `oxidaw` by default.
    pub bucket: String,
    pub access_key: String,
    pub secret_key: String,
    /// `S3_CREATE_BUCKET=true` creates the bucket at startup if it's missing,
    /// for development and CI.
    pub create_bucket: bool,
}

/// 10 GiB.
pub const DEFAULT_QUOTA_BYTES: i64 = 10 << 30;
/// A week, until the export sweep deletes finished jobs (ADR-0018 §6).
pub const DEFAULT_EXPORT_RETENTION_DAYS: i64 = 7;

impl std::fmt::Debug for StorageConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StorageConfig")
            .field("endpoint", &self.endpoint.as_str())
            .field("public_endpoint", &self.public_endpoint.as_str())
            .field("region", &self.region)
            .field("bucket", &self.bucket)
            .field("create_bucket", &self.create_bucket)
            .finish_non_exhaustive()
    }
}

/// A token bucket per client address: `burst` requests at once, then one
/// more every `period`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimit {
    pub period: Duration,
    pub burst: u32,
}

impl RateLimit {
    /// Ten attempts, then one every six seconds: enough for a person who
    /// mistypes, far too slow to guess passwords.
    pub const AUTH_DEFAULT: Self = Self {
        period: Duration::from_secs(6),
        burst: 10,
    };
}

// Hand-written so the secret never ends up in a log line.
impl std::fmt::Debug for Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Config")
            .field("listen", &self.listen)
            .field("web_dir", &self.web_dir)
            .field("cookie_secure", &self.cookie_secure)
            .field("trust_proxy", &self.trust_proxy)
            .field("log_json", &self.log_json)
            .field("auth_rate_limit", &self.auth_rate_limit)
            .field("storage", &self.storage)
            .field("quota_bytes", &self.quota_bytes)
            .field("export_workers", &self.export_workers)
            .field("export_retention_days", &self.export_retention_days)
            .finish_non_exhaustive()
    }
}

impl Config {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    /// Reads settings through `lookup`, so tests can pass a map instead of
    /// changing the process environment.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let required = |name: &'static str| {
            lookup(name)
                .filter(|value| !value.is_empty())
                .ok_or(ConfigError::Missing(name))
        };
        let flag = |name: &'static str, default: bool| match lookup(name).as_deref() {
            None | Some("") => Ok(default),
            Some("true" | "1") => Ok(true),
            Some("false" | "0") => Ok(false),
            Some(other) => Err(ConfigError::Invalid {
                name,
                reason: format!("expected true or false, got {other:?}"),
            }),
        };

        let jwt_secret = required("OXIDAW_JWT_SECRET")?.into_bytes();
        if jwt_secret.len() < MIN_JWT_SECRET_BYTES {
            return Err(ConfigError::Invalid {
                name: "OXIDAW_JWT_SECRET",
                reason: format!("needs at least {MIN_JWT_SECRET_BYTES} bytes"),
            });
        }
        let listen = match lookup("OXIDAW_LISTEN") {
            None => SocketAddr::from(([0, 0, 0, 0], 8080)),
            Some(value) => value.parse().map_err(|e| ConfigError::Invalid {
                name: "OXIDAW_LISTEN",
                reason: format!("{e}"),
            })?,
        };
        let log_json = match lookup("OXIDAW_LOG_FORMAT").as_deref() {
            None | Some("" | "text") => false,
            Some("json") => true,
            Some(other) => {
                return Err(ConfigError::Invalid {
                    name: "OXIDAW_LOG_FORMAT",
                    reason: format!("expected text or json, got {other:?}"),
                })
            }
        };

        let url = |name: &'static str, value: String| {
            let url = reqwest::Url::parse(&value).map_err(|e| ConfigError::Invalid {
                name,
                reason: format!("{e}"),
            })?;
            if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
                return Err(ConfigError::Invalid {
                    name,
                    reason: "expected an http(s) URL with a host".into(),
                });
            }
            Ok(url)
        };
        let optional = |name: &'static str| lookup(name).filter(|value| !value.is_empty());
        let storage = match optional("S3_ENDPOINT") {
            None => None,
            Some(endpoint) => {
                let endpoint = url("S3_ENDPOINT", endpoint)?;
                let public_endpoint = match optional("S3_PUBLIC_ENDPOINT") {
                    Some(value) => url("S3_PUBLIC_ENDPOINT", value)?,
                    None => endpoint.clone(),
                };
                Some(StorageConfig {
                    endpoint,
                    public_endpoint,
                    region: optional("S3_REGION").unwrap_or_else(|| "us-east-1".into()),
                    bucket: optional("S3_BUCKET").unwrap_or_else(|| "oxidaw".into()),
                    access_key: required("S3_ACCESS_KEY")?,
                    secret_key: required("S3_SECRET_KEY")?,
                    create_bucket: flag("S3_CREATE_BUCKET", false)?,
                })
            }
        };
        let quota_bytes = match optional("OXIDAW_QUOTA_BYTES") {
            None => DEFAULT_QUOTA_BYTES,
            Some(value) => value
                .parse::<i64>()
                .ok()
                .filter(|bytes| *bytes >= 0)
                .ok_or(ConfigError::Invalid {
                    name: "OXIDAW_QUOTA_BYTES",
                    reason: format!("expected a number of bytes, got {value:?}"),
                })?,
        };
        let count = |name: &'static str, default: usize, max: usize| match optional(name) {
            None => Ok(default),
            Some(value) => value
                .parse::<usize>()
                .ok()
                .filter(|n| *n >= 1 && *n <= max)
                .ok_or(ConfigError::Invalid {
                    name,
                    reason: format!("expected 1 to {max}, got {value:?}"),
                }),
        };
        let export_workers = count("OXIDAW_EXPORT_WORKERS", 1, 32)?;
        let export_retention_days = count(
            "OXIDAW_EXPORT_RETENTION_DAYS",
            DEFAULT_EXPORT_RETENTION_DAYS as usize,
            365,
        )? as i64;

        Ok(Self {
            database_url: required("DATABASE_URL")?,
            jwt_secret,
            listen,
            web_dir: lookup("OXIDAW_WEB_DIR")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from),
            cookie_secure: flag("OXIDAW_COOKIE_SECURE", true)?,
            trust_proxy: flag("OXIDAW_TRUST_PROXY", false)?,
            log_json,
            auth_rate_limit: RateLimit::AUTH_DEFAULT,
            storage,
            quota_bytes,
            export_workers,
            export_retention_days,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn config(vars: &[(&str, &str)]) -> Result<Config, ConfigError> {
        let vars: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Config::from_lookup(|name| vars.get(name).cloned())
    }

    const SECRET: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn defaults() {
        let c = config(&[
            ("DATABASE_URL", "postgres://x"),
            ("OXIDAW_JWT_SECRET", SECRET),
        ])
        .unwrap();
        assert_eq!(c.listen, "0.0.0.0:8080".parse().unwrap());
        assert!(c.cookie_secure);
        assert!(!c.trust_proxy);
        assert!(!c.log_json);
        assert_eq!(c.web_dir, None);
        assert!(c.storage.is_none());
        assert_eq!(c.quota_bytes, 10 * 1024 * 1024 * 1024);
        assert_eq!(c.export_workers, 1);
        assert_eq!(c.export_retention_days, 7);
        assert!(!format!("{c:?}").contains(SECRET));
    }

    #[test]
    fn export_settings() {
        let c = config(&[
            ("DATABASE_URL", "postgres://x"),
            ("OXIDAW_JWT_SECRET", SECRET),
            ("OXIDAW_EXPORT_WORKERS", "4"),
            ("OXIDAW_EXPORT_RETENTION_DAYS", "30"),
        ])
        .unwrap();
        assert_eq!(c.export_workers, 4);
        assert_eq!(c.export_retention_days, 30);
        // Zero workers would leave every job pending forever.
        for vars in [
            vec![("OXIDAW_EXPORT_WORKERS", "0")],
            vec![("OXIDAW_EXPORT_WORKERS", "many")],
            vec![("OXIDAW_EXPORT_RETENTION_DAYS", "0")],
            vec![("OXIDAW_EXPORT_RETENTION_DAYS", "3650")],
        ] {
            let mut all: Vec<(&str, &str)> = vec![
                ("DATABASE_URL", "postgres://x"),
                ("OXIDAW_JWT_SECRET", SECRET),
            ];
            all.extend(vars.clone());
            let name = vars[0].0;
            let error = config(&all).err();
            assert!(
                matches!(error, Some(ConfigError::Invalid { name: n, .. }) if n == name),
                "{vars:?} should be rejected"
            );
        }
    }

    #[test]
    fn storage_settings() {
        let c = config(&[
            ("DATABASE_URL", "postgres://x"),
            ("OXIDAW_JWT_SECRET", SECRET),
            ("S3_ENDPOINT", "http://minio:9000"),
            ("S3_PUBLIC_ENDPOINT", "http://localhost:9000"),
            ("S3_ACCESS_KEY", "key"),
            ("S3_SECRET_KEY", "storage-secret"),
        ])
        .unwrap();
        let storage = c.storage.as_ref().unwrap();
        assert_eq!(storage.endpoint.as_str(), "http://minio:9000/");
        assert_eq!(storage.public_endpoint.as_str(), "http://localhost:9000/");
        assert_eq!(storage.region, "us-east-1");
        assert_eq!(storage.bucket, "oxidaw");
        assert!(!storage.create_bucket);
        assert!(!format!("{c:?}").contains("storage-secret"));

        let no_keys = config(&[
            ("DATABASE_URL", "postgres://x"),
            ("OXIDAW_JWT_SECRET", SECRET),
            ("S3_ENDPOINT", "http://minio:9000"),
        ]);
        assert_eq!(no_keys.err(), Some(ConfigError::Missing("S3_ACCESS_KEY")));
        let bad = config(&[
            ("DATABASE_URL", "postgres://x"),
            ("OXIDAW_JWT_SECRET", SECRET),
            ("S3_ENDPOINT", "minio:9000"),
        ]);
        assert!(matches!(
            bad,
            Err(ConfigError::Invalid {
                name: "S3_ENDPOINT",
                ..
            })
        ));
    }

    #[test]
    fn missing_and_invalid_settings_are_named() {
        assert_eq!(
            config(&[("OXIDAW_JWT_SECRET", SECRET)]).err(),
            Some(ConfigError::Missing("DATABASE_URL"))
        );
        assert_eq!(
            config(&[("DATABASE_URL", "postgres://x")]).err(),
            Some(ConfigError::Missing("OXIDAW_JWT_SECRET"))
        );
        let short = config(&[
            ("DATABASE_URL", "postgres://x"),
            ("OXIDAW_JWT_SECRET", "short"),
        ]);
        assert!(matches!(
            short,
            Err(ConfigError::Invalid {
                name: "OXIDAW_JWT_SECRET",
                ..
            })
        ));
        let flag = config(&[
            ("DATABASE_URL", "postgres://x"),
            ("OXIDAW_JWT_SECRET", SECRET),
            ("OXIDAW_COOKIE_SECURE", "maybe"),
        ]);
        assert!(matches!(
            flag,
            Err(ConfigError::Invalid {
                name: "OXIDAW_COOKIE_SECURE",
                ..
            })
        ));
    }
}
