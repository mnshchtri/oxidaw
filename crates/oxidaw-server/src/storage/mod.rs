//! Imported audio in object storage (ADR-0017 §4).
//!
//! Browsers move the bytes themselves, through presigned URLs: the server
//! signs a PUT or GET for one object and hands it over. The server's own
//! requests (checking an upload, deleting objects) are presigned too, for
//! a minute, so there's one signing path. Objects are at
//! `projects/<projectId>/assets/<assetId>`.

pub mod sigv4;

use std::time::Duration;

use time::OffsetDateTime;
use uuid::Uuid;

use crate::config::StorageConfig;
use crate::error::ApiError;

/// How long a browser's upload or download URL works.
pub const URL_LIFETIME: Duration = Duration::from_secs(15 * 60);
/// The server's own requests are made at once.
const INTERNAL_LIFETIME: Duration = Duration::from_secs(60);

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("object storage request failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("object storage answered {status} to {operation}")]
    Status {
        operation: &'static str,
        status: reqwest::StatusCode,
    },
    #[error("bucket {0:?} doesn't exist; create it, or set S3_CREATE_BUCKET=true")]
    MissingBucket(String),
}

impl From<StorageError> for ApiError {
    fn from(error: StorageError) -> Self {
        ApiError::Internal(error.to_string())
    }
}

pub struct Storage {
    config: StorageConfig,
    http: reqwest::Client,
}

impl Storage {
    pub fn new(config: StorageConfig) -> Self {
        // reqwest is built without a crypto backend; use ring, like sqlx.
        // Installing twice (tests build many apps) is harmless.
        // rustls 0.23.46+ deprecates the ring provider (no post-quantum key
        // exchange). Switching to aws-lc-rs is a separate decision; keep ring.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .expect("the HTTP client's TLS setup is static");
        Self { config, http }
    }

    pub fn key(project: Uuid, asset: Uuid) -> String {
        format!("projects/{project}/assets/{asset}")
    }

    fn url(
        &self,
        method: &str,
        key: Option<&str>,
        public: bool,
        lifetime: Duration,
        headers: &[(&str, String)],
        query: &[(&str, &str)],
    ) -> String {
        let endpoint = if public {
            &self.config.public_endpoint
        } else {
            &self.config.endpoint
        };
        let base = endpoint.path().trim_end_matches('/');
        let path = match key {
            Some(key) => format!("{base}/{}/{key}", self.config.bucket),
            None => format!("{base}/{}", self.config.bucket),
        };
        sigv4::presign(
            &sigv4::Credentials {
                access_key: &self.config.access_key,
                secret_key: &self.config.secret_key,
                region: &self.config.region,
            },
            &sigv4::Request {
                method,
                endpoint,
                path: &sigv4::encode_path(&path),
                headers,
                query,
                now: OffsetDateTime::now_utc(),
                expires_seconds: lifetime.as_secs(),
            },
        )
    }

    /// A URL a browser can PUT exactly `size` bytes to.
    pub fn upload_url(&self, key: &str, size: i64) -> String {
        self.url(
            "PUT",
            Some(key),
            true,
            URL_LIFETIME,
            &[("content-length", size.to_string())],
            &[],
        )
    }

    /// A URL a browser can GET the object from.
    pub fn download_url(&self, key: &str) -> String {
        self.url("GET", Some(key), true, URL_LIFETIME, &[], &[])
    }

    /// A download URL that makes the object arrive as an attachment called
    /// `filename`, so a link or a `curl -O` saves it under that name
    /// (ADR-0018 §6).
    pub fn download_url_as(&self, key: &str, filename: &str) -> String {
        let disposition = format!("attachment; filename=\"{}\"", filename.replace('"', ""));
        self.url(
            "GET",
            Some(key),
            true,
            URL_LIFETIME,
            &[],
            &[("response-content-disposition", &disposition)],
        )
    }

    /// The object's size, or `None` if there's no such object.
    pub async fn size(&self, key: &str) -> Result<Option<i64>, StorageError> {
        let url = self.url("HEAD", Some(key), false, INTERNAL_LIFETIME, &[], &[]);
        let response = self.http.head(url).send().await?;
        match response.status() {
            reqwest::StatusCode::NOT_FOUND => Ok(None),
            status if status.is_success() => Ok(response
                .headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok()?.parse().ok())),
            status => Err(StorageError::Status {
                operation: "HEAD",
                status,
            }),
        }
    }

    /// The whole object. This is how the render worker gets a project's
    /// audio: it isn't a browser, so there's no presigned PUT to use.
    pub async fn get(&self, key: &str) -> Result<Vec<u8>, StorageError> {
        let url = self.url("GET", Some(key), false, INTERNAL_LIFETIME, &[], &[]);
        let response = self.http.get(url).send().await?;
        if !response.status().is_success() {
            return Err(StorageError::Status {
                operation: "GET",
                status: response.status(),
            });
        }
        Ok(response.bytes().await?.to_vec())
    }

    /// Stores `bytes` as the object, replacing whatever was there.
    pub async fn put(&self, key: &str, bytes: Vec<u8>) -> Result<(), StorageError> {
        let url = self.url("PUT", Some(key), false, INTERNAL_LIFETIME, &[], &[]);
        let response = self.http.put(url).body(bytes).send().await?;
        if response.status().is_success() {
            Ok(())
        } else {
            Err(StorageError::Status {
                operation: "PUT",
                status: response.status(),
            })
        }
    }

    /// Up to the first `n` bytes of the object.
    pub async fn read_start(&self, key: &str, n: usize) -> Result<Vec<u8>, StorageError> {
        let url = self.url("GET", Some(key), false, INTERNAL_LIFETIME, &[], &[]);
        let response = self
            .http
            .get(url)
            .header(
                reqwest::header::RANGE,
                format!("bytes=0-{}", n.saturating_sub(1)),
            )
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(StorageError::Status {
                operation: "GET",
                status: response.status(),
            });
        }
        let mut bytes = response.bytes().await?.to_vec();
        bytes.truncate(n);
        Ok(bytes)
    }

    /// Uploads `bytes` to `key` (used by the export worker).
    pub async fn upload(&self, key: &str, bytes: &[u8]) -> Result<(), StorageError> {
        let url = self.url("PUT", Some(key), false, INTERNAL_LIFETIME, &[], &[]);
        let response = self
            .http
            .put(url)
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .body(bytes.to_vec())
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(StorageError::Status {
                operation: "PUT",
                status: response.status(),
            });
        }
        Ok(())
    }

    /// Deletes the object; deleting one that isn't there succeeds.
    pub async fn delete(&self, key: &str) -> Result<(), StorageError> {
        let url = self.url("DELETE", Some(key), false, INTERNAL_LIFETIME, &[], &[]);
        let response = self.http.delete(url).send().await?;
        let status = response.status();
        if status.is_success() || status == reqwest::StatusCode::NOT_FOUND {
            Ok(())
        } else {
            Err(StorageError::Status {
                operation: "DELETE",
                status,
            })
        }
    }

    /// Deletes objects, logging rather than failing: a leftover object only
    /// costs space, and the caller's change has already happened.
    pub async fn delete_all(&self, keys: impl IntoIterator<Item = String>) {
        for key in keys {
            if let Err(error) = self.delete(&key).await {
                tracing::warn!(%error, key, "couldn't delete an object");
            }
        }
    }

    /// Checks that the bucket exists, creating it when configured to.
    pub async fn ensure_bucket(&self) -> Result<(), StorageError> {
        let url = self.url("HEAD", None, false, INTERNAL_LIFETIME, &[], &[]);
        let status = self.http.head(url).send().await?.status();
        if status.is_success() {
            return Ok(());
        }
        if status != reqwest::StatusCode::NOT_FOUND {
            return Err(StorageError::Status {
                operation: "HEAD bucket",
                status,
            });
        }
        if !self.config.create_bucket {
            return Err(StorageError::MissingBucket(self.config.bucket.clone()));
        }
        let url = self.url("PUT", None, false, INTERNAL_LIFETIME, &[], &[]);
        let status = self.http.put(url).send().await?.status();
        // Another instance may have created it meanwhile.
        if status.is_success() || status == reqwest::StatusCode::CONFLICT {
            Ok(())
        } else {
            Err(StorageError::Status {
                operation: "PUT bucket",
                status,
            })
        }
    }
}

/// The audio formats the app decodes (ADR-0009), by their first bytes.
pub fn sniff(start: &[u8]) -> Option<&'static str> {
    match start {
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'A', b'V', b'E', ..] => Some("wav"),
        [b'R', b'F', b'6', b'4', _, _, _, _, b'W', b'A', b'V', b'E', ..] => Some("wav"),
        [b'f', b'L', b'a', b'C', ..] => Some("flac"),
        [b'O', b'g', b'g', b'S', ..] => Some("ogg"),
        [b'I', b'D', b'3', ..] => Some("mp3"),
        // An MPEG audio frame: eleven set bits of sync.
        [0xFF, second, ..] if second & 0xE0 == 0xE0 => Some("mp3"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::sniff;

    #[test]
    fn sniffs_the_decodable_formats() {
        assert_eq!(sniff(b"RIFF\x24\0\0\0WAVEfmt "), Some("wav"));
        assert_eq!(sniff(b"RF64\xff\xff\xff\xffWAVEds64"), Some("wav"));
        assert_eq!(sniff(b"fLaC\0\0\0\x22"), Some("flac"));
        assert_eq!(sniff(b"OggS\0\x02"), Some("ogg"));
        assert_eq!(sniff(b"ID3\x04\0"), Some("mp3"));
        assert_eq!(sniff(&[0xFF, 0xFB, 0x90, 0x64]), Some("mp3"));
        assert_eq!(sniff(b"RIFF\x24\0\0\0AVI "), None);
        assert_eq!(sniff(b"<html>"), None);
        assert_eq!(sniff(b""), None);
    }
}
