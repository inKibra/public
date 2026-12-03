// Copyright 2026 inKibra. Apache-2.0 license.

//! The node's certificate authority for `interceptOutboundHttps`: a
//! container that trusts it (Cloudflare writes it to
//! `/etc/cloudflare/certs/cloudflare-containers-ca.crt`, and so does the
//! node) accepts a leaf the node mints for the server name it asked for, so
//! the node can read the request and hand it to the intercept's `Fetcher`.
//!
//! The authority lives as long as the process: a node that restarts reaps
//! every container it ran, so no container trusts an authority the node no
//! longer holds.

use anyhow::Context;
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair, KeyUsagePurpose};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::io::{AsyncRead, AsyncWrite};

/// The most leaves kept minted, and when one is minted again.
const LEAF_CACHE: usize = 1024;
const LEAF_REMINT_MS: i64 = 30 * 24 * 3600 * 1000;

/// Where Cloudflare puts the authority a container must trust.
pub const CA_PATH: &str = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";

struct Authority {
    issuer: Issuer<'static, KeyPair>,
    ca_der: CertificateDer<'static>,
    ca_pem: String,
    /// One key for every leaf: what a leaf proves is the authority's signature.
    leaf_key: KeyPair,
    leaf_signer: Arc<dyn rustls::sign::SigningKey>,
    /// Minted leaves by server name, with when they were minted.
    leaves: Mutex<HashMap<String, (Arc<CertifiedKey>, i64)>>,
    config: OnceLock<Arc<rustls::ServerConfig>>,
}

static AUTHORITY: OnceLock<Result<Authority, String>> = OnceLock::new();

fn authority() -> anyhow::Result<&'static Authority> {
    AUTHORITY
        .get_or_init(|| create().map_err(|error| format!("{error:#}")))
        .as_ref()
        .map_err(|error| anyhow::anyhow!("the node's container CA: {error}"))
}

fn create() -> anyhow::Result<Authority> {
    let ca_key = KeyPair::generate().context("generate the CA key")?;
    let mut params = CertificateParams::new(Vec::<String>::new()).context("CA parameters")?;
    params
        .distinguished_name
        .push(DnType::CommonName, "inKibra Cell containers CA");
    params
        .distinguished_name
        .push(DnType::OrganizationName, "inKibra Cell");
    params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    let now = time::OffsetDateTime::now_utc();
    params.not_before = now - time::Duration::days(1);
    params.not_after = now + time::Duration::days(3650);
    let ca = params.self_signed(&ca_key).context("sign the CA")?;
    let leaf_key = KeyPair::generate().context("generate the leaf key")?;
    let leaf_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der()));
    let leaf_signer =
        rustls::crypto::ring::sign::any_supported_type(&leaf_der).context("load the leaf key")?;
    Ok(Authority {
        ca_der: ca.der().clone(),
        ca_pem: ca.pem(),
        issuer: Issuer::new(params, ca_key),
        leaf_key,
        leaf_signer,
        leaves: Mutex::new(HashMap::new()),
        config: OnceLock::new(),
    })
}

/// The authority's certificate, PEM: what a container must trust.
pub fn ca_pem() -> anyhow::Result<String> {
    Ok(authority()?.ca_pem.clone())
}

impl Authority {
    fn leaf(&self, name: &str) -> anyhow::Result<Arc<CertifiedKey>> {
        let now_ms = crate::asyncrt::wall_ms();
        if let Some((leaf, minted)) = self.leaves.lock().unwrap().get(name) {
            // A leaf lives 90 days: minted again after 30.
            if now_ms - minted < LEAF_REMINT_MS {
                return Ok(leaf.clone());
            }
        }
        let mut params =
            CertificateParams::new(vec![name.to_string()]).context("leaf parameters")?;
        params.distinguished_name.push(DnType::CommonName, name);
        let now = time::OffsetDateTime::now_utc();
        params.not_before = now - time::Duration::days(1);
        params.not_after = now + time::Duration::days(90);
        let leaf = params
            .signed_by(&self.leaf_key, &self.issuer)
            .context("sign the leaf")?;
        let certified = Arc::new(CertifiedKey::new(
            vec![leaf.der().clone(), self.ca_der.clone()],
            self.leaf_signer.clone(),
        ));
        let mut leaves = self.leaves.lock().unwrap();
        // Bounded: names a container can make up do not grow it forever.
        if leaves.len() >= LEAF_CACHE {
            leaves.clear();
        }
        leaves.insert(name.to_string(), (certified.clone(), now_ms));
        Ok(certified)
    }
}

#[derive(Debug)]
struct Leaves;

impl ResolvesServerCert for Leaves {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let name = hello.server_name()?.to_ascii_lowercase();
        authority().ok()?.leaf(&name).ok()
    }
}

/// Terminate TLS on an intercepted connection, as the server `name`.
pub async fn accept<S>(io: S, name: &str) -> anyhow::Result<tokio_rustls::server::TlsStream<S>>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let authority = authority()?;
    // Mint before the handshake, so a failure says why.
    authority.leaf(name)?;
    let config = authority
        .config
        .get_or_init(|| {
            let mut config = rustls::ServerConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .expect("ring supports the default protocol versions")
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(Leaves));
            config.alpn_protocols = vec![b"http/1.1".to_vec()];
            Arc::new(config)
        })
        .clone();
    Ok(tokio_rustls::TlsAcceptor::from(config).accept(io).await?)
}

/// A tar holding the authority at Cloudflare's path, for `PUT
/// /containers/{id}/archive?path=/etc` (workerd's `createTarWithFile`).
pub fn ca_archive() -> anyhow::Result<Vec<u8>> {
    Ok(single_file_tar(
        "cloudflare/certs/cloudflare-containers-ca.crt",
        ca_pem()?.as_bytes(),
        0o644,
    ))
}

/// A tar of one regular file (a name under 100 bytes).
pub fn single_file_tar(name: &str, content: &[u8], mode: u32) -> Vec<u8> {
    let mut header = [0u8; 512];
    header[..name.len()].copy_from_slice(name.as_bytes());
    header[100..107].copy_from_slice(format!("{mode:07o}").as_bytes());
    header[108..115].copy_from_slice(b"0000000");
    header[116..123].copy_from_slice(b"0000000");
    header[124..135].copy_from_slice(format!("{:011o}", content.len()).as_bytes());
    header[136..147].copy_from_slice(b"00000000000");
    header[156] = b'0';
    header[257..262].copy_from_slice(b"ustar");
    header[263..265].copy_from_slice(b"00");
    header[148..156].fill(b' ');
    let checksum: u32 = header.iter().map(|byte| u32::from(*byte)).sum();
    header[148..155].copy_from_slice(format!("{checksum:06o}\0").as_bytes());
    let mut tar = header.to_vec();
    tar.extend_from_slice(content);
    tar.resize(512 + content.len().div_ceil(512) * 512 + 1024, 0);
    tar
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_leaf_chains_to_the_authority() {
        let authority = authority().unwrap();
        let leaf = authority.leaf("api.example.com").unwrap();
        assert_eq!(leaf.cert.len(), 2);
        let mut roots = rustls::RootCertStore::empty();
        roots.add(authority.ca_der.clone()).unwrap();
        let verifier = rustls::client::WebPkiServerVerifier::builder_with_provider(
            Arc::new(roots),
            Arc::new(rustls::crypto::ring::default_provider()),
        )
        .build()
        .unwrap();
        use rustls::client::danger::ServerCertVerifier;
        verifier
            .verify_server_cert(
                &leaf.cert[0],
                &leaf.cert[1..],
                &rustls::pki_types::ServerName::try_from("api.example.com").unwrap(),
                &[],
                rustls::pki_types::UnixTime::now(),
            )
            .unwrap();
        let tar = ca_archive().unwrap();
        assert_eq!(tar.len() % 512, 0);
        // A leaf is kept, up to a bound, and minted again when old.
        let again = authority.leaf("api.example.com").unwrap();
        assert!(Arc::ptr_eq(&leaf, &again));
        for i in 0..LEAF_CACHE + 5 {
            authority.leaf(&format!("h{i}.example")).unwrap();
        }
        assert!(authority.leaves.lock().unwrap().len() <= LEAF_CACHE);
        authority
            .leaves
            .lock()
            .unwrap()
            .insert("old.example".into(), (leaf.clone(), 0));
        let fresh = authority.leaf("old.example").unwrap();
        assert!(!Arc::ptr_eq(&leaf, &fresh), "an old leaf was served again");
    }
}
