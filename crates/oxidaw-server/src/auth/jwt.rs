//! Access tokens: HS256 JWTs valid for 15 minutes (ADR-0017 §2).
//!
//! `jsonwebtoken` is built without a crypto backend: its RustCrypto
//! backend links the `rsa` crate (RUSTSEC-2023-0071, a timing side
//! channel) for algorithms this server never uses. [`install`] registers a
//! provider that knows HS256 and refuses everything else.

use hmac::{Hmac, KeyInit, Mac};
use jsonwebtoken::crypto::{CryptoProvider, JwtSigner, JwtVerifier, KeyUtils};
use jsonwebtoken::errors::ErrorKind;
use jsonwebtoken::signature::{self, Signer, Verifier};
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use uuid::Uuid;

pub const ISSUER: &str = "oxidaw";
pub const ACCESS_TOKEN_SECONDS: u64 = 15 * 60;

type HmacSha256 = Hmac<Sha256>;

struct Hs256(HmacSha256);

impl Hs256 {
    fn new(algorithm: Algorithm, secret: &[u8]) -> jsonwebtoken::errors::Result<Self> {
        if algorithm != Algorithm::HS256 {
            return Err(ErrorKind::InvalidAlgorithm.into());
        }
        HmacSha256::new_from_slice(secret)
            .map(Self)
            .map_err(|_| ErrorKind::InvalidKeyFormat.into())
    }
}

impl Signer<Vec<u8>> for Hs256 {
    fn try_sign(&self, message: &[u8]) -> Result<Vec<u8>, signature::Error> {
        // `finalize` consumes the MAC, so each signature starts from a copy
        // of the keyed state.
        let mut mac = self.0.clone();
        mac.update(message);
        Ok(mac.finalize().into_bytes().to_vec())
    }
}

impl JwtSigner for Hs256 {
    fn algorithm(&self) -> Algorithm {
        Algorithm::HS256
    }
}

impl Verifier<Vec<u8>> for Hs256 {
    fn verify(&self, message: &[u8], tag: &Vec<u8>) -> Result<(), signature::Error> {
        let mut mac = self.0.clone();
        mac.update(message);
        // Constant-time comparison.
        mac.verify_slice(tag).map_err(signature::Error::from_source)
    }
}

impl JwtVerifier for Hs256 {
    fn algorithm(&self) -> Algorithm {
        Algorithm::HS256
    }
}

static PROVIDER: CryptoProvider = CryptoProvider {
    signer_factory: |algorithm, key| Ok(Box::new(Hs256::new(*algorithm, key.as_bytes())?)),
    verifier_factory: |algorithm, key| {
        Ok(Box::new(Hs256::new(*algorithm, key.try_get_as_bytes()?)?))
    },
    key_utils: KeyUtils::new_unimplemented(),
};

/// Registers the HS256 provider with `jsonwebtoken`. Safe to call more than
/// once: after the first call the provider is already in place.
pub fn install() {
    let _ = PROVIDER.install_default();
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub sub: Uuid,
    pub iat: u64,
    pub exp: u64,
    pub iss: String,
}

/// The signing and verification keys, made once from the secret.
#[derive(Clone)]
pub struct Keys {
    encoding: EncodingKey,
    decoding: DecodingKey,
    validation: Validation,
}

impl Keys {
    pub fn new(secret: &[u8]) -> Self {
        install();
        let mut validation = Validation::new(Algorithm::HS256);
        validation.set_issuer(&[ISSUER]);
        validation.set_required_spec_claims(&["exp", "iat", "iss", "sub"]);
        // The default 60 s of leeway would let an expired token live on.
        validation.leeway = 0;
        Self {
            encoding: EncodingKey::from_secret(secret),
            decoding: DecodingKey::from_secret(secret),
            validation,
        }
    }

    pub fn issue(&self, user: Uuid) -> jsonwebtoken::errors::Result<String> {
        self.issue_at(user, jsonwebtoken::get_current_timestamp())
    }

    fn issue_at(&self, user: Uuid, now: u64) -> jsonwebtoken::errors::Result<String> {
        let claims = Claims {
            sub: user,
            iat: now,
            exp: now + ACCESS_TOKEN_SECONDS,
            iss: ISSUER.to_owned(),
        };
        jsonwebtoken::encode(&Header::new(Algorithm::HS256), &claims, &self.encoding)
    }

    /// The user a token was issued to, if it's ours, unexpired and HS256.
    pub fn verify(&self, token: &str) -> Option<Uuid> {
        jsonwebtoken::decode::<Claims>(token, &self.decoding, &self.validation)
            .ok()
            .map(|data| data.claims.sub)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &[u8] = b"0123456789abcdef0123456789abcdef";

    #[test]
    fn issued_tokens_verify() {
        let keys = Keys::new(SECRET);
        let user = Uuid::from_u128(7);
        let token = keys.issue(user).unwrap();
        assert_eq!(keys.verify(&token), Some(user));
    }

    #[test]
    fn expired_forged_and_foreign_tokens_are_refused() {
        let keys = Keys::new(SECRET);
        let user = Uuid::from_u128(7);
        let now = jsonwebtoken::get_current_timestamp();
        let expired = keys.issue_at(user, now - ACCESS_TOKEN_SECONDS - 1).unwrap();
        assert_eq!(keys.verify(&expired), None);

        let other = Keys::new(b"another secret, also 32 bytes long");
        assert_eq!(keys.verify(&other.issue(user).unwrap()), None);

        // A token with its payload swapped keeps a signature that no longer
        // matches.
        let token = keys.issue(user).unwrap();
        let other_user = keys.issue(Uuid::from_u128(8)).unwrap();
        let mut parts: Vec<&str> = token.split('.').collect();
        parts[1] = other_user.split('.').nth(1).unwrap();
        assert_eq!(keys.verify(&parts.join(".")), None);

        // `alg: none` and other algorithms never reach the signature check.
        let none = format!("eyJhbGciOiJub25lIn0.{}.", parts[1]);
        assert_eq!(keys.verify(&none), None);
    }
}
