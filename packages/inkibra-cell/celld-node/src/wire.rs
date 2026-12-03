//! The harness's HTTP/1.1 client, with kept-alive connections per address.
//! A failure says whether the request ever left: a connection that was never
//! established carried nothing, anything later is an unknown outcome.

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1::SendRequest;
use hyper::Request;
use hyper_util::rt::TokioIo;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpStream;

#[derive(Debug)]
pub enum PostError {
    NeverConnected(String),
    Ambiguous(String),
    /// The peer answered, but not with JSON: celld's own refusals.
    Status(u16, String),
}

type Sender = SendRequest<Full<Bytes>>;

#[derive(Default, Clone)]
pub struct Pool {
    idle: Arc<Mutex<HashMap<String, Vec<Sender>>>>,
}

const CONNECT_TIMEOUT: Duration = Duration::from_millis(500);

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

    async fn send(
        &self,
        addr: &str,
        request: Request<Full<Bytes>>,
        timeout: Duration,
    ) -> Result<(u16, Bytes), PostError> {
        let mut sender = self.sender(addr).await?;
        let exchange = async {
            let response = sender
                .send_request(request)
                .await
                .map_err(|e| PostError::Ambiguous(format!("{addr}: {e}")))?;
            let status = response.status().as_u16();
            let body = response
                .into_body()
                .collect()
                .await
                .map_err(|e| PostError::Ambiguous(format!("{addr}: body {e}")))?
                .to_bytes();
            Ok::<_, PostError>((status, body))
        };
        let reply = tokio::time::timeout(timeout, exchange)
            .await
            .map_err(|_| PostError::Ambiguous(format!("{addr}: no reply within {timeout:?}")))??;
        self.idle
            .lock()
            .unwrap()
            .entry(addr.to_string())
            .or_default()
            .push(sender);
        Ok(reply)
    }

    pub async fn post(
        &self,
        addr: &str,
        path: &str,
        body: &Value,
        timeout: Duration,
    ) -> Result<Value, PostError> {
        let request = Request::builder()
            .method("POST")
            .uri(path)
            .header("host", addr)
            .header("content-type", "application/json")
            .body(Full::new(Bytes::from(body.to_string())))
            .map_err(|e| PostError::NeverConnected(e.to_string()))?;
        let (status, bytes) = self.send(addr, request, timeout).await?;
        serde_json::from_slice::<Value>(&bytes).map_err(|_| {
            PostError::Status(
                status,
                String::from_utf8_lossy(&bytes).chars().take(300).collect(),
            )
        })
    }

    /// `GET http://<addr/path>`, answered with JSON whatever the status.
    #[allow(dead_code)]
    pub async fn get_json(&self, url: &str, timeout: Duration) -> Result<Value, PostError> {
        let (addr, path) = match url.find('/') {
            Some(slash) => (&url[..slash], &url[slash..]),
            None => (url, "/"),
        };
        let request = Request::builder()
            .method("GET")
            .uri(path)
            .header("host", addr)
            .body(Full::new(Bytes::new()))
            .map_err(|e| PostError::NeverConnected(e.to_string()))?;
        let (status, bytes) = self.send(addr, request, timeout).await?;
        serde_json::from_slice::<Value>(&bytes).map_err(|_| {
            PostError::Status(
                status,
                String::from_utf8_lossy(&bytes).chars().take(300).collect(),
            )
        })
    }

    /// `GET http://<addr/path>`; succeeds on a 2xx.
    pub async fn get(&self, url: &str, timeout: Duration) -> Result<(), PostError> {
        let (addr, path) = match url.find('/') {
            Some(slash) => (&url[..slash], &url[slash..]),
            None => (url, "/"),
        };
        let request = Request::builder()
            .method("GET")
            .uri(path)
            .header("host", addr)
            .body(Full::new(Bytes::new()))
            .map_err(|e| PostError::NeverConnected(e.to_string()))?;
        let (status, body) = self.send(addr, request, timeout).await?;
        if (200..300).contains(&status) {
            Ok(())
        } else {
            Err(PostError::Status(
                status,
                String::from_utf8_lossy(&body).into_owned(),
            ))
        }
    }
}
