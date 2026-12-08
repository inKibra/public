//! Calls between deployments (spike 11, `service()`): Cell's own transport,
//! like a Cloudflare service binding. The calling host routes a cell's call
//! (or a request for the other deployment's app process) to one of that
//! deployment's nodes, at its internal `/svc/` route:
//!
//! - **Routing.** The service directory names each deployment's nodes; a
//!   request that never reached one tries the next. The receiving node
//!   routes a cell call to the cell's owner with its own dispatch.
//! - **Policy.** The caller's namespace must grant the service; the callee's
//!   namespace must list `deployment:<caller>` among its callers.
//! - **Gating.** The call is an output of the calling cell: it leaves only
//!   once the cell's writes before it are durable and the cell still owned.
//! - **Deadlines and cycles.** The call's chain travels with it; its stack
//!   names each cell with its deployment, so a cycle across deployments is
//!   refused like one within a deployment.
//! - **Caller identity.** The request is signed (HMAC-SHA-256) with the
//!   environment's service key over the deployment, the target, the method
//!   and the chain; the receiving node verifies it and names the caller
//!   `deployment:<name>` itself.

use crate::host::Chain;
use bytes::Bytes;
use hmac::{Hmac, Mac};
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper_util::rt::TokioIo;
use sha2::Sha256;
use std::time::Duration;
use tokio::net::TcpStream;

/// The header carrying the calling deployment, and its signature.
pub const FROM_HEADER: &str = "x-cell-service-from";
pub const SIGNATURE_HEADER: &str = "x-cell-service-signature";
/// What the receiving node passes the app process: the verified caller.
pub const CALLER_HEADER: &str = "x-cell-caller";
/// The URL the caller's request named, whole: a service request reaches the
/// app by its path, and the app's own request would otherwise name the
/// node's private socket. (A Worker's service binding hands the callee the
/// caller's URL.)
pub const URL_HEADER: &str = "x-cell-url";
/// The service name by which a cell reaches its own deployment's app
/// process (a Queue hands a batch to its consumer this way). It needs no
/// declaration, and the app sees the caller `SELF_CALLER`.
pub const SELF_SERVICE: &str = "$app";
pub const SELF_CALLER: &str = "self";

/// What is signed: the calling deployment, the target (a cell scope, or the
/// app request's method and path), and the chain's id and deadline.
pub fn signing_input(deployment: &str, target: &str, chain: &Chain) -> String {
    format!(
        "{deployment}\n{target}\n{}\n{}",
        chain.id, chain.deadline as u64
    )
}

pub fn sign(key: &str, input: &str) -> String {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("HMAC takes a key of any length");
    mac.update(input.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

pub fn verify(key: &str, input: &str, signature: &str) -> bool {
    let Ok(expected) = hex::decode(signature) else {
        return false;
    };
    let mut mac =
        Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("HMAC takes a key of any length");
    mac.update(input.as_bytes());
    mac.verify_slice(&expected).is_ok()
}

#[derive(Debug)]
pub enum PostError {
    /// The request never reached the node: nothing ran.
    NeverConnected(String),
    /// It may have run.
    Ambiguous(String),
}

/// One request to a node's internal port: `(status, headers, body)`.
pub async fn post(
    address: &str,
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body: Vec<u8>,
    timeout: Duration,
) -> Result<(u16, Vec<(String, String)>, Bytes), PostError> {
    let stream = match tokio::time::timeout(
        Duration::from_millis(500).min(timeout),
        TcpStream::connect(address),
    )
    .await
    {
        Ok(Ok(stream)) => stream,
        Ok(Err(e)) => return Err(PostError::NeverConnected(format!("{address}: {e}"))),
        Err(_) => {
            return Err(PostError::NeverConnected(format!(
                "{address}: connect timed out"
            )))
        }
    };
    let _ = stream.set_nodelay(true);
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|e| PostError::NeverConnected(format!("{address}: handshake {e}")))?;
    tokio::spawn(connection);
    let exchange = async {
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header("host", address);
        for (name, value) in headers {
            let lower = name.to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "host" | "connection" | "transfer-encoding" | "content-length"
            ) {
                continue;
            }
            builder = builder.header(name.as_str(), value.as_str());
        }
        let request = builder
            .body(Full::new(Bytes::from(body)))
            .map_err(|e| PostError::NeverConnected(format!("{address}: {e}")))?;
        let response = sender
            .send_request(request)
            .await
            .map_err(|e| PostError::Ambiguous(format!("{address}: {e}")))?;
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
            .collect();
        let body = response
            .into_body()
            .collect()
            .await
            .map_err(|e| PostError::Ambiguous(format!("{address}: body {e}")))?
            .to_bytes();
        Ok((status, headers, body))
    };
    match tokio::time::timeout(timeout, exchange).await {
        Ok(result) => result,
        Err(_) => Err(PostError::Ambiguous(format!(
            "{address}: no answer within {timeout:?}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signatures() {
        let chain = Chain {
            id: "c1".into(),
            stack: vec![],
            deadline: 1000.0,
            caller: None,
        };
        let input = signing_input("web", "ledger:1", &chain);
        let signature = sign("k", &input);
        assert!(verify("k", &input, &signature));
        assert!(!verify("other", &input, &signature));
        assert!(!verify(
            "k",
            &signing_input("evil", "ledger:1", &chain),
            &signature
        ));
    }
}
