//! Settings from the environment (ADR-0017 §6). Everything has a default
//! except the database and the token secret: starting without those fails
//! with a message that names the variable.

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
        assert!(!format!("{c:?}").contains(SECRET));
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
