//! AWS Signature Version 4 for presigned URLs ("query-string auth").
//!
//! Only what presigning needs: the signature goes in the query string, the
//! payload is `UNSIGNED-PAYLOAD`, and the signed headers are `host` plus
//! whatever the caller pins (`content-length` for uploads, so a presigned
//! PUT can't store more bytes than the server agreed to).
//! <https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html>

use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use std::fmt::Write;
use time::OffsetDateTime;

type HmacSha256 = Hmac<Sha256>;

pub struct Credentials<'a> {
    pub access_key: &'a str,
    pub secret_key: &'a str,
    pub region: &'a str,
}

/// What to sign: `path` is already canonical (see [`encode_path`]).
pub struct Request<'a> {
    pub method: &'a str,
    pub endpoint: &'a reqwest::Url,
    pub path: &'a str,
    /// Headers besides `host` that the request must carry as given.
    pub headers: &'a [(&'a str, String)],
    /// Query parameters to add to the URL, such as S3's
    /// `response-content-disposition`, which becomes a response header.
    pub query: &'a [(&'a str, &'a str)],
    pub now: OffsetDateTime,
    pub expires_seconds: u64,
}

/// Percent-encodes everything but SigV4's unreserved characters.
fn encode(text: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            b'/' if keep_slash => out.push('/'),
            _ => write!(out, "%{byte:02X}").expect("writing to a String can't fail"),
        }
    }
    out
}

/// A path as S3 canonicalizes it: each segment encoded once, slashes kept.
pub fn encode_path(path: &str) -> String {
    encode(path, true)
}

fn hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut out, b| {
            write!(out, "{b:02x}").expect("writing to a String can't fail");
            out
        })
}

fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC takes keys of any length");
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

/// `host[:port]`, as the HTTP client will send it: default ports left out.
fn host(endpoint: &reqwest::Url) -> String {
    let name = endpoint.host_str().unwrap_or_default();
    match endpoint.port() {
        Some(port) => format!("{name}:{port}"),
        None => name.to_owned(),
    }
}

/// The request's URL with the signature in its query string.
pub fn presign(credentials: &Credentials<'_>, request: &Request<'_>) -> String {
    let now = request.now.to_offset(time::UtcOffset::UTC);
    let date = format!(
        "{:04}{:02}{:02}",
        now.year(),
        u8::from(now.month()),
        now.day()
    );
    let timestamp = format!(
        "{date}T{:02}{:02}{:02}Z",
        now.hour(),
        now.minute(),
        now.second()
    );
    let scope = format!("{date}/{}/s3/aws4_request", credentials.region);

    let mut headers: Vec<(String, String)> = request
        .headers
        .iter()
        .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    headers.push(("host".into(), host(request.endpoint)));
    headers.sort();
    let signed_headers = headers
        .iter()
        .map(|(name, _)| name.as_str())
        .collect::<Vec<_>>()
        .join(";");
    let canonical_headers: String = headers
        .iter()
        .map(|(name, value)| format!("{name}:{value}\n"))
        .collect();

    // The canonical query is every parameter, encoded and sorted by name.
    let mut query: Vec<(String, String)> = [
        ("X-Amz-Algorithm", "AWS4-HMAC-SHA256".to_owned()),
        (
            "X-Amz-Credential",
            format!("{}/{scope}", credentials.access_key),
        ),
        ("X-Amz-Date", timestamp.clone()),
        ("X-Amz-Expires", request.expires_seconds.to_string()),
        ("X-Amz-SignedHeaders", signed_headers.clone()),
    ]
    .into_iter()
    .map(|(name, value)| (name.to_owned(), value))
    .chain(
        request
            .query
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned())),
    )
    .map(|(name, value)| (encode(&name, false), encode(&value, false)))
    .collect();
    query.sort_unstable();
    let query = query
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("&");

    let canonical_request = format!(
        "{}\n{}\n{query}\n{canonical_headers}\n{signed_headers}\nUNSIGNED-PAYLOAD",
        request.method, request.path
    );
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{timestamp}\n{scope}\n{}",
        hex(&Sha256::digest(canonical_request.as_bytes()))
    );
    let key = [credentials.region, "s3", "aws4_request"].iter().fold(
        hmac(format!("AWS4{}", credentials.secret_key).as_bytes(), &date),
        |key, part| hmac(&key, part),
    );
    let signature = hex(&hmac(&key, &string_to_sign));

    let origin = request.endpoint.origin().ascii_serialization();
    format!(
        "{origin}{}?{query}&X-Amz-Signature={signature}",
        request.path
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The worked example in AWS's documentation for presigned URLs.
    #[test]
    fn matches_the_aws_example() {
        let endpoint = reqwest::Url::parse("https://examplebucket.s3.amazonaws.com").unwrap();
        let url = presign(
            &Credentials {
                access_key: "AKIAIOSFODNN7EXAMPLE",
                secret_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
                region: "us-east-1",
            },
            &Request {
                method: "GET",
                endpoint: &endpoint,
                path: "/test.txt",
                headers: &[],
                query: &[],
                now: time::macros::datetime!(2013-05-24 00:00:00 UTC),
                expires_seconds: 86400,
            },
        );
        assert_eq!(
            url,
            "https://examplebucket.s3.amazonaws.com/test.txt\
             ?X-Amz-Algorithm=AWS4-HMAC-SHA256\
             &X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request\
             &X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host\
             &X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
        );
    }

    /// The signed query is canonical: every parameter, encoded, sorted by
    /// name. `response-content-disposition` sorts after the `X-Amz-*` ones,
    /// which is where the AWS example puts it too.
    #[test]
    fn extra_query_parameters_join_the_canonical_query() {
        let endpoint = reqwest::Url::parse("http://localhost:9000").unwrap();
        let url = presign(
            &Credentials {
                access_key: "key",
                secret_key: "secret",
                region: "us-east-1",
            },
            &Request {
                method: "GET",
                endpoint: &endpoint,
                path: "/oxidaw/exports/1/song.wav",
                headers: &[],
                query: &[(
                    "response-content-disposition",
                    "attachment; filename=\"a b.wav\"",
                )],
                now: time::macros::datetime!(2013-05-24 00:00:00 UTC),
                expires_seconds: 900,
            },
        );
        let query = url.split_once('?').unwrap().1;
        let names: Vec<&str> = query
            .split('&')
            .map(|pair| pair.split_once('=').unwrap().0)
            .collect();
        assert_eq!(
            names,
            [
                "X-Amz-Algorithm",
                "X-Amz-Credential",
                "X-Amz-Date",
                "X-Amz-Expires",
                "X-Amz-SignedHeaders",
                "response-content-disposition",
                "X-Amz-Signature",
            ]
        );
        // The signature covers the parameter, so it isn't just appended.
        assert!(query
            .contains("response-content-disposition=attachment%3B%20filename%3D%22a%20b.wav%22"));
        let without = presign(
            &Credentials {
                access_key: "key",
                secret_key: "secret",
                region: "us-east-1",
            },
            &Request {
                method: "GET",
                endpoint: &endpoint,
                path: "/oxidaw/exports/1/song.wav",
                headers: &[],
                query: &[],
                now: time::macros::datetime!(2013-05-24 00:00:00 UTC),
                expires_seconds: 900,
            },
        );
        assert_ne!(url, without);
    }

    #[test]
    fn encodes_like_sigv4() {
        assert_eq!(encode_path("/b/a key/ü~"), "/b/a%20key/%C3%BC~");
        assert_eq!(encode("a/b", false), "a%2Fb");
    }

    #[test]
    fn keeps_non_default_ports_in_the_host() {
        let url = |s| reqwest::Url::parse(s).unwrap();
        assert_eq!(host(&url("http://localhost:9000")), "localhost:9000");
        assert_eq!(host(&url("https://s3.example.com:443")), "s3.example.com");
    }
}
