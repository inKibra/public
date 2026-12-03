//! JSON over HTTP/1.1 between hosts (peer forwarding, adoption) and from
//! the harness (ingress, administration). Clients keep idle connections per
//! address, as celld's peer transport keeps them open.
//!
//! A failed request says how far it got, which is what celld's dispatcher
//! (`celld_logic::routing`) decides re-sending on: a connection that was
//! never established carried no request; anything later is ambiguous.

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::client::conn::http1::SendRequest;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use std::collections::HashMap;
use std::convert::Infallible;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};

#[derive(Debug)]
pub enum PostError {
    /// No connection: the request never left.
    NeverConnected(String),
    /// The request was (or may have been) sent: its outcome is unknown.
    Ambiguous(String),
}

impl std::fmt::Display for PostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NeverConnected(m) => write!(f, "never connected: {m}"),
            Self::Ambiguous(m) => write!(f, "outcome unknown: {m}"),
        }
    }
}

type Sender = SendRequest<Full<Bytes>>;

#[derive(Default, Clone)]
pub struct Pool {
    idle: Arc<Mutex<HashMap<String, Vec<Sender>>>>,
}

pub const CONNECT_TIMEOUT: Duration = Duration::from_millis(250);

impl Pool {
    async fn sender(&self, addr: &str) -> Result<Sender, PostError> {
        loop {
            let cached = self.idle.lock().unwrap().get_mut(addr).and_then(Vec::pop);
            match cached {
                Some(mut sender) => {
                    if sender.ready().await.is_ok() {
                        return Ok(sender);
                    }
                }
                None => break,
            }
        }
        let stream = match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => stream,
            Ok(Err(e)) => return Err(PostError::NeverConnected(format!("{addr}: {e}"))),
            Err(_) => {
                return Err(PostError::NeverConnected(format!(
                    "{addr}: connect timed out"
                )))
            }
        };
        let _ = stream.set_nodelay(true);
        let (sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|e| PostError::NeverConnected(format!("{addr}: handshake {e}")))?;
        tokio::spawn(connection);
        Ok(sender)
    }

    /// POSTs `body` to `http://addr/path` and decodes the JSON reply.
    pub async fn post(
        &self,
        addr: &str,
        path: &str,
        body: &Value,
        headers: &[(&str, String)],
        timeout: Duration,
    ) -> Result<Value, PostError> {
        let mut sender = self.sender(addr).await?;
        let mut builder = Request::builder()
            .method("POST")
            .uri(path)
            .header("host", addr)
            .header("content-type", "application/json");
        for (name, value) in headers {
            builder = builder.header(*name, value);
        }
        let request = builder
            .body(Full::new(Bytes::from(body.to_string())))
            .map_err(|e| PostError::NeverConnected(e.to_string()))?;
        let exchange = async {
            let response = sender
                .send_request(request)
                .await
                .map_err(|e| PostError::Ambiguous(format!("{addr}{path}: {e}")))?;
            let bytes = response
                .into_body()
                .collect()
                .await
                .map_err(|e| PostError::Ambiguous(format!("{addr}{path}: body {e}")))?
                .to_bytes();
            serde_json::from_slice::<Value>(&bytes)
                .map_err(|e| PostError::Ambiguous(format!("{addr}{path}: decode {e}")))
        };
        let value = tokio::time::timeout(timeout, exchange)
            .await
            .map_err(|_| {
                PostError::Ambiguous(format!("{addr}{path}: no reply within {timeout:?}"))
            })??;
        self.idle
            .lock()
            .unwrap()
            .entry(addr.to_string())
            .or_default()
            .push(sender);
        Ok(value)
    }
}

/// Serves JSON POSTs: `handler(path, headers, body)` returns the reply.
pub async fn serve<F, Fut>(listener: TcpListener, handler: F)
where
    F: Fn(String, hyper::HeaderMap, Value) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Value> + Send + 'static,
{
    while let Ok((stream, _)) = listener.accept().await {
        let _ = stream.set_nodelay(true);
        let handler = handler.clone();
        tokio::spawn(async move {
            let service = service_fn(move |req: Request<Incoming>| {
                let handler = handler.clone();
                async move {
                    let path = req.uri().path().to_string();
                    let headers = req.headers().clone();
                    let bytes = req
                        .into_body()
                        .collect()
                        .await
                        .map(|b| b.to_bytes())
                        .unwrap_or_default();
                    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                    let reply = handler(path, headers, body).await;
                    Ok::<_, Infallible>(
                        Response::builder()
                            .header("content-type", "application/json")
                            .body(Full::new(Bytes::from(reply.to_string())))
                            .expect("static response"),
                    )
                }
            });
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
}
