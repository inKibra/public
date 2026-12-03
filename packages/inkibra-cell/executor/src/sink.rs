//! The outside world: an HTTP server on the host's network that records
//! every request that reaches it, with the host's release headers if any.

use crate::now_us;
use anyhow::Result;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;

#[derive(Clone, Serialize)]
pub struct Arrival {
    pub t_us: f64,
    pub method: String,
    pub path: String,
    /// The application's id for the write this request follows.
    pub id: Option<i64>,
    /// `x-cell-release`: the host's release decision for this request.
    pub release: Option<u64>,
    pub executor: Option<u64>,
    /// `x-cell-node`: the node session that released it (several hosts).
    pub node: Option<String>,
}

#[derive(Clone)]
pub struct Sink {
    pub url: String,
    arrivals: Arc<Mutex<Vec<Arrival>>>,
    /// How long every answer waits, unless the path names its own delay.
    delay_ms: Arc<std::sync::atomic::AtomicU64>,
}

impl Sink {
    pub async fn start() -> Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let arrivals = Arc::new(Mutex::new(Vec::new()));
        let delay_ms = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let recorded = arrivals.clone();
        let delay = delay_ms.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let recorded = recorded.clone();
                let delay = delay.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |req| {
                        let default = delay.load(std::sync::atomic::Ordering::SeqCst);
                        handle(req, recorded.clone(), default)
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Ok(Self {
            url,
            arrivals,
            delay_ms,
        })
    }

    /// Sets how long every answer waits (a slow webhook).
    pub fn set_delay_ms(&self, ms: u64) {
        self.delay_ms.store(ms, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn arrivals(&self) -> Vec<Arrival> {
        self.arrivals.lock().unwrap().clone()
    }
}

fn header<T: std::str::FromStr>(req: &Request<Incoming>, name: &str) -> Option<T> {
    req.headers().get(name)?.to_str().ok()?.parse().ok()
}

async fn handle(
    req: Request<Incoming>,
    arrivals: Arc<Mutex<Vec<Arrival>>>,
    default_delay_ms: u64,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let t_us = now_us();
    let method = req.method().to_string();
    let mut path = req.uri().path().to_string();
    // `/delay/<ms>/<path>`: a slow outside world (a model provider, say). The
    // arrival is recorded under `<path>` when the request arrives; the answer
    // leaves `<ms>` later.
    let mut delay_ms = default_delay_ms;
    if let Some(rest) = path.strip_prefix("/delay/") {
        if let Some((ms, tail)) = rest.split_once('/') {
            if let Ok(ms) = ms.parse() {
                delay_ms = ms;
                path = format!("/{tail}");
            }
        }
    }
    let release = header(&req, "x-cell-release");
    let executor = header(&req, "x-cell-executor");
    let node: Option<String> = header(&req, "x-cell-node");
    let mut id = req.uri().query().and_then(query_id);
    let body = req
        .into_body()
        .collect()
        .await
        .map(|b| b.to_bytes())
        .unwrap_or_default();
    if path.ends_with("/v1/responses") {
        // The OpenAI SDK's request: the fixture puts the id in `input`.
        id = serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| v["input"].as_str().and_then(|s| s.parse().ok()));
    }
    arrivals.lock().unwrap().push(Arrival {
        t_us,
        method,
        path: path.clone(),
        id,
        release,
        executor,
        node,
    });
    if delay_ms > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
    }
    let payload = if path.ends_with("/v1/responses") {
        serde_json::json!({
            "id": format!("resp_{}", id.unwrap_or(0)),
            "object": "response",
            "created_at": 0,
            "status": "completed",
            "model": "spike",
            "output": [],
        })
    } else {
        serde_json::json!({ "ok": true, "id": id })
    };
    Ok(Response::builder()
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(payload.to_string())))
        .expect("static response"))
}

pub fn query_id(query: &str) -> Option<i64> {
    query
        .split('&')
        .find_map(|pair| pair.strip_prefix("id=")?.parse().ok())
}
