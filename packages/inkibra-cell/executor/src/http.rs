//! The host's outbound HTTP: the broker performs a cell's mediated fetch
//! after the output gate releases it.

use anyhow::{bail, Context, Result};
use base64::Engine;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1;
use hyper::Request;
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;

/// The request and response that cross the host↔process boundary: the
/// protocol defines them (`protocol.rs`); this module performs them.
pub use crate::protocol::{WireRequest, WireResponse};

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

impl WireRequest {
    pub fn body_bytes(&self) -> Vec<u8> {
        self.body
            .as_deref()
            .and_then(|b| B64.decode(b).ok())
            .unwrap_or_default()
    }
}

/// The length a Worker's response names (`content-length`), as the app
/// process sends it beside the response: Bun drops a response's own
/// `content-length` when it sends a streamed body it does not hold whole,
/// and Workers keeps it (a download, a release file whose reader checks its
/// size). `cloudflare/worker.ts` sets this header; the node takes it off and
/// answers with the length (`restore_declared_length`).
pub const DECLARED_LENGTH_HEADER: &str = "x-cell-declared-length";

/// An app's response headers as the node passes them on: the declared length
/// (`DECLARED_LENGTH_HEADER`) taken off, and set as `content-length` when the
/// response carries none of its own (a body Bun sent chunked; one it measured
/// keeps Bun's length) and frames none (`transfer-encoding` goes, the length
/// frames it).
pub fn restore_declared_length(headers: &mut Vec<(String, String)>) {
    let declared = headers
        .iter()
        .position(|(name, _)| name.eq_ignore_ascii_case(DECLARED_LENGTH_HEADER))
        .map(|at| headers.remove(at).1);
    headers.retain(|(name, _)| !name.eq_ignore_ascii_case(DECLARED_LENGTH_HEADER));
    let Some(declared) =
        declared.filter(|value| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
    else {
        return;
    };
    if headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("content-length"))
    {
        return;
    }
    headers.retain(|(name, _)| !name.eq_ignore_ascii_case("transfer-encoding"));
    headers.push(("content-length".into(), declared));
}

/// The harness's outside world (spike 8): `INKIBRA_CELL_OUTBOUND_REWRITE`
/// maps URL prefixes to others (`https://api.example=http://127.0.0.1:1/x`,
/// comma-separated), as Miniflare's `outboundService` routes a Worker's
/// fetches, so a composition whose services name fixed hosts runs offline.
/// Whether the node's operator routes this URL elsewhere: where it goes is
/// then the operator's choice, not the code's.
pub fn rewritten(url: &str) -> bool {
    rewrite(url) != url
}

/// Where the node's operator routes this URL, when elsewhere.
pub fn rewritten_to(url: &str) -> Option<String> {
    let to = rewrite(url);
    (to != url).then_some(to)
}

/// Whether `address` (`host:port`) is where the operator routes some URL: a
/// cell's WebSocket to a routed URL connects there (the cell is told the
/// routes, `host::told`), and the operator's choice needs no namespace's
/// leave.
pub fn rewrite_target(address: &str) -> bool {
    rewrites().iter().any(|(_, to)| {
        let rest = to.split("://").nth(1).unwrap_or("");
        let authority = rest.split(['/', '?']).next().unwrap_or("");
        let port = if to.starts_with("https://") { 443 } else { 80 };
        authority == address
            || (!authority.contains(':') && format!("{authority}:{port}") == address)
    })
}

fn rewrites() -> &'static Vec<(String, String)> {
    static REWRITES: std::sync::OnceLock<Vec<(String, String)>> = std::sync::OnceLock::new();
    REWRITES.get_or_init(|| {
        std::env::var("INKIBRA_CELL_OUTBOUND_REWRITE")
            .unwrap_or_default()
            .split(',')
            .filter_map(|pair| pair.split_once('='))
            .map(|(from, to)| (from.to_string(), to.to_string()))
            .collect()
    })
}

fn rewrite(url: &str) -> String {
    for (from, to) in rewrites() {
        if let Some(rest) = url.strip_prefix(from.as_str()) {
            return format!("{to}{rest}");
        }
    }
    url.to_string()
}

/// Sends `request`: plain HTTP for the spike's local outside world, and
/// HTTPS (rustls, webpki roots) for a real provider (spike 7's real-model run).
pub async fn send(request: &WireRequest, extra: &[(&str, String)]) -> Result<WireResponse> {
    send_to(request, extra, None).await
}

/// `send`, to an address already resolved and checked for the request's
/// host (egress.rs): the connection goes there, whatever the name answers now.
pub async fn send_to(
    request: &WireRequest,
    extra: &[(&str, String)],
    resolved: Option<std::net::SocketAddr>,
) -> Result<WireResponse> {
    let (status, headers, body) = open_to(request, extra, resolved).await?;
    let body = body.collect().await?.to_bytes();
    Ok(WireResponse {
        status,
        headers,
        body: B64.encode(body),
    })
}

/// `send`, its response's body left to read as it arrives.
pub async fn open(
    request: &WireRequest,
    extra: &[(&str, String)],
) -> Result<(u16, Vec<(String, String)>, hyper::body::Incoming)> {
    open_to(request, extra, None).await
}

async fn open_to(
    request: &WireRequest,
    extra: &[(&str, String)],
    resolved: Option<std::net::SocketAddr>,
) -> Result<(u16, Vec<(String, String)>, hyper::body::Incoming)> {
    let url = rewrite(&request.url);
    let (tls, rest) = if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else {
        bail!(
            "only http:// and https:// are supported by the broker: {}",
            request.url
        );
    };
    let (authority, path) = match rest.find('/') {
        Some(slash) => (&rest[..slash], &rest[slash..]),
        None => (rest, "/"),
    };
    let host = authority.split(':').next().unwrap_or(authority).to_string();
    let address = if authority.contains(':') {
        authority.to_string()
    } else {
        format!("{authority}:{}", if tls { 443 } else { 80 })
    };
    let stream = match resolved {
        Some(checked) => TcpStream::connect(checked).await,
        None => TcpStream::connect(&address).await,
    }
    .with_context(|| format!("connect {address}"))?;
    let mut sender = if tls {
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        // And the authorities this node's deployments trust (`INKIBRA_CELL_CA_FILE`),
        // as their own processes do for the TLS they make themselves.
        if let Ok(file) = std::env::var("INKIBRA_CELL_CA_FILE") {
            use rustls::pki_types::pem::PemObject;
            for certificate in rustls::pki_types::CertificateDer::pem_file_iter(&file)
                .with_context(|| format!("INKIBRA_CELL_CA_FILE {file}"))?
            {
                roots.add(certificate.with_context(|| format!("INKIBRA_CELL_CA_FILE {file}"))?)?;
            }
        }
        let config = rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
        let connector = tokio_rustls::TlsConnector::from(std::sync::Arc::new(config));
        let name = rustls::pki_types::ServerName::try_from(host.clone())?;
        let stream = connector
            .connect(name, stream)
            .await
            .with_context(|| format!("tls {host}"))?;
        let (sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
        tokio::spawn(connection);
        sender
    } else {
        let (sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
        tokio::spawn(connection);
        sender
    };
    let mut builder = Request::builder()
        .method(request.method.as_str())
        .uri(path)
        // (A `host` among `extra` is the one sent: a request to an address
        // on behalf of another name, as to a container's port.)
        .header(
            "host",
            extra
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case("host"))
                .map_or(authority, |(_, value)| value.as_str()),
        );
    for (name, value) in &request.headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "connection" | "transfer-encoding" | "content-length"
        ) {
            continue;
        }
        builder = builder.header(name, value);
    }
    for (name, value) in extra {
        if !name.eq_ignore_ascii_case("host") {
            builder = builder.header(*name, value);
        }
    }
    let response = sender
        .send_request(builder.body(Full::new(Bytes::from(request.body_bytes())))?)
        .await?;
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
        .collect();
    Ok((status, headers, response.into_body()))
}

/// One request to a server of the node's own, on a Unix socket: its status,
/// headers and whole body.
pub async fn over_unix(
    socket: &std::path::Path,
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body: Bytes,
) -> Result<(u16, Vec<(String, String)>, Bytes)> {
    let stream = tokio::net::UnixStream::connect(socket).await?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
    let connection = tokio::spawn(connection);
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("host", "node.internal");
    for (name, value) in headers {
        if !matches!(
            name.to_ascii_lowercase().as_str(),
            "host" | "connection" | "transfer-encoding" | "content-length"
        ) {
            builder = builder.header(name.as_str(), value.as_str());
        }
    }
    let response = sender.send_request(builder.body(Full::new(body))?).await?;
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
        .collect();
    let body = response.into_body().collect().await?.to_bytes();
    connection.abort();
    Ok((status, headers, body))
}

#[cfg(test)]
mod declared_length_tests {
    use super::*;

    fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter()
            .map(|(n, v)| (n.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn a_streamed_response_answers_with_its_declared_length() {
        // Bun sent it chunked: the declared length frames it instead.
        let mut headers = pairs(&[
            ("etag", "\"x\""),
            ("x-cell-declared-length", "4096"),
            ("transfer-encoding", "chunked"),
        ]);
        restore_declared_length(&mut headers);
        assert_eq!(
            headers,
            pairs(&[("etag", "\"x\""), ("content-length", "4096")])
        );
        // A body Bun measured keeps Bun's length.
        let mut measured = pairs(&[("Content-Length", "11"), ("X-Cell-Declared-Length", "12")]);
        restore_declared_length(&mut measured);
        assert_eq!(measured, pairs(&[("Content-Length", "11")]));
        // A declared length that is no length is dropped.
        let mut bad = pairs(&[
            ("x-cell-declared-length", "NaN"),
            ("transfer-encoding", "chunked"),
        ]);
        restore_declared_length(&mut bad);
        assert_eq!(bad, pairs(&[("transfer-encoding", "chunked")]));
    }
}
