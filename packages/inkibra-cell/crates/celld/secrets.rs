//! Sealed secrets (docs/deployment-graph.md, "Secrets"; `cli/secrets.ts`
//! seals them). A value is sealed to the fleet's X25519 public key with its
//! deployment, its environment's id and its name bound into the seal: the
//! node, which holds the private key, opens it only as that environment's
//! value of that name.
//!
//! The seal: `ephemeral public key (32) || AES-256-GCM ciphertext || tag
//! (16)`, base64. The cipher key is HKDF-SHA-256 over the X25519 shared
//! secret, salted with both public keys, with the binding as its info; the
//! binding is also the cipher's associated data; the nonce is zero (each
//! seal has its own key).

use aes_gcm::aead::{Aead, KeyInit, Payload};
use anyhow::{Context, Result};
use base64::Engine;

/// The fleet's private key (`INKIBRA_CELL_FLEET_KEY_FILE`: 32 bytes, base64).
pub struct FleetKey(x25519_dalek::StaticSecret);

impl FleetKey {
    pub fn from_base64(text: &str) -> Result<Self> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(text.trim())
            .context("the fleet key is not base64")?;
        let bytes: [u8; 32] = bytes
            .try_into()
            .map_err(|_| anyhow::anyhow!("the fleet key is not 32 bytes"))?;
        Ok(Self(x25519_dalek::StaticSecret::from(bytes)))
    }

    pub fn from_file(path: &std::path::Path) -> Result<Self> {
        Self::from_base64(
            &std::fs::read_to_string(path)
                .with_context(|| format!("reading {}", path.display()))?,
        )
    }

    /// Opens `sealed` as `deployment`'s, `environment`'s value named `name`.
    /// An error when it was sealed for anything else, or for another fleet,
    /// or was altered.
    pub fn open(
        &self,
        deployment: &str,
        environment: &str,
        name: &str,
        sealed: &str,
    ) -> Result<String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(sealed)
            .context("the sealed value is not base64")?;
        anyhow::ensure!(bytes.len() >= 32 + 16, "the sealed value is too short");
        let ephemeral: [u8; 32] = bytes[..32].try_into().expect("32 bytes");
        let binding = format!("inkibra-cell secret v1\0{deployment}\0{environment}\0{name}");
        let shared = self
            .0
            .diffie_hellman(&x25519_dalek::PublicKey::from(ephemeral));
        let mut salt = Vec::with_capacity(64);
        salt.extend_from_slice(&ephemeral);
        salt.extend_from_slice(x25519_dalek::PublicKey::from(&self.0).as_bytes());
        let mut key = [0u8; 32];
        hkdf::Hkdf::<sha2::Sha256>::new(Some(&salt), shared.as_bytes())
            .expand(binding.as_bytes(), &mut key)
            .map_err(|_| anyhow::anyhow!("key derivation"))?;
        let cipher =
            aes_gcm::Aes256Gcm::new_from_slice(&key).map_err(|_| anyhow::anyhow!("cipher key"))?;
        let opened = cipher
            .decrypt(aes_gcm::Nonce::from_slice(&[0u8; 12]), Payload { msg: &bytes[32..], aad: binding.as_bytes() })
            .map_err(|_| anyhow::anyhow!("it does not open as {deployment}/{environment}'s {name}: sealed for another environment, name or fleet, or altered"))?;
        String::from_utf8(opened).context("the value is not text")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The vector `cli/secrets.test.ts` seals: the fleet's private key is the
    // bytes 1..=32.
    const SEALED: &str = "ja/P7q6QRe6aeNeKmfzzLneB5EHrBzCWw0K44tzDthK7/jqzbkj+xXkfsAiMABQnnZW9bohDceNOhrTjOicigMFJjI1nCLs1i8ARfQ==";

    fn fleet() -> FleetKey {
        let bytes: Vec<u8> = (1..=32).collect();
        FleetKey::from_base64(&base64::engine::general_purpose::STANDARD.encode(bytes)).unwrap()
    }

    #[test]
    fn opens_what_the_cli_sealed_for_this_environment_and_name() {
        assert_eq!(
            fleet()
                .open("web", "main-20261111-zvt5", "FILES_SECRET", SEALED)
                .unwrap(),
            "correct horse battery staple"
        );
    }

    #[test]
    fn a_value_does_not_open_as_another_environments_or_under_another_name() {
        let fleet = fleet();
        assert!(fleet
            .open("web", "pr-1-20261111-abcd", "FILES_SECRET", SEALED)
            .is_err());
        assert!(fleet
            .open("web", "main-20261111-zvt5", "FILES_KEY", SEALED)
            .is_err());
        assert!(fleet
            .open("billing", "main-20261111-zvt5", "FILES_SECRET", SEALED)
            .is_err());
        let other =
            FleetKey::from_base64(&base64::engine::general_purpose::STANDARD.encode([7u8; 32]))
                .unwrap();
        assert!(other
            .open("web", "main-20261111-zvt5", "FILES_SECRET", SEALED)
            .is_err());
        let mut altered = base64::engine::general_purpose::STANDARD
            .decode(SEALED)
            .unwrap();
        altered[40] ^= 1;
        assert!(fleet
            .open(
                "web",
                "main-20261111-zvt5",
                "FILES_SECRET",
                &base64::engine::general_purpose::STANDARD.encode(altered)
            )
            .is_err());
        assert!(fleet
            .open("web", "main-20261111-zvt5", "FILES_SECRET", "AAAA")
            .is_err());
    }
}
