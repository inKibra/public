//! The `Bun.serve()` adapter's host half (design v0.5): the host owns the
//! public port and proxies each request to the app process's private Unix
//! socket. Bodies stream in both directions, WebSocket upgrades are joined
//! end to end, a client that disconnects drops the upstream request, and a
//! graceful shutdown stops accepting and lets in-flight requests finish.

use anyhow::Result;
use bytes::Bytes;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Empty, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderValue, UPGRADE};
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::{TcpListener, UnixStream};
use tokio::sync::watch;

/// An error that ends a body early (the upstream's, or the reading of a file).
pub type BoxError = Box<dyn std::error::Error + Send + Sync>;
/// A response body, as it streams to the client.
pub type Body = UnsyncBoxBody<Bytes, BoxError>;

/// What the resolver lends a request: held until its response, body
/// included, is done (or its upgraded connection closes). A node counts
/// its environment's open requests with it.
pub type Lease = Box<dyn std::any::Any + Send + Sync>;

/// Where a request for `host` goes: an app process's socket and the lease
/// the request holds, or the status and message to answer (an unknown,
/// stopped or deleted environment).
pub type Resolve = Arc<
    dyn Fn(String) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(PathBuf, Lease), (u16, String)>> + Send>> + Send + Sync,
>;

/// What the node answers itself, before the app: `(host, method, path and
/// query, headers)` gives a whole response (a static asset), or `None` for
/// a request that goes on to the app.
pub type Intercept = Arc<
    dyn Fn(String, String, String, Vec<(String, String)>) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<(u16, Vec<(String, String)>, Body)>> + Send>>
        + Send
        + Sync,
>;

/// Where a debugger's request (`DEBUG_PATH`, `cell dev debug`) goes: an
/// answer the node gives itself (the targets, a refusal), the inspector of
/// a process on this node (its socket), or one on another node (its
/// internal address, and the path and signed headers to ask it with).
pub enum DebugRoute {
    Answer(u16, Vec<(String, String)>, Body),
    Socket(PathBuf),
    Peer { addr: String, path: String, headers: Vec<(String, String)> },
}

/// A debugger's requests: `(method, path and query, headers)`.
pub type Debugger = Arc<
    dyn Fn(String, String, Vec<(String, String)>) -> std::pin::Pin<Box<dyn std::future::Future<Output = DebugRoute> + Send>>
        + Send
        + Sync,
>;

/// The paths a debugger's requests take, on any hostname the node serves.
pub const DEBUG_PATH: &str = "/_cell/debug/";

#[derive(Clone)]
enum Upstream {
    /// One app process.
    Socket(PathBuf),
    /// One per environment, picked by the request's `Host` (docs/environments.md).
    Routed(Resolve, Option<Intercept>, Option<Debugger>),
}

pub struct Proxy {
    pub url: String,
    stop: watch::Sender<bool>,
    open: Arc<AtomicUsize>,
    pub upgraded: Arc<AtomicUsize>,
}

impl Proxy {
    pub async fn start(app_socket: &Path) -> Result<Self> {
        Self::start_on("127.0.0.1:0", app_socket, false).await
    }

    /// The proxy on a given address (spike 8: the node's public app port).
    /// `trust_forwarded_proto`: see `client_url`.
    pub async fn start_on(address: &str, app_socket: &Path, trust_forwarded_proto: bool) -> Result<Self> {
        Self::serve(address, Upstream::Socket(app_socket.to_path_buf()), trust_forwarded_proto).await
    }

    /// The proxy for a node that hosts several environments: each request
    /// goes to the app process `resolve` gives for its `Host`.
    pub async fn start_routed(address: &str, resolve: Resolve) -> Result<Self> {
        Self::serve(address, Upstream::Routed(resolve, None, None), false).await
    }

    /// `start_routed`, with what the node answers before the app, and
    /// where a debugger's requests go. `trust_forwarded_proto`: see `client_url`.
    pub async fn start_routed_with(
        address: &str,
        resolve: Resolve,
        intercept: Intercept,
        debugger: Option<Debugger>,
        trust_forwarded_proto: bool,
    ) -> Result<Self> {
        Self::serve(address, Upstream::Routed(resolve, Some(intercept), debugger), trust_forwarded_proto).await
    }

    async fn serve(address: &str, app: Upstream, trust_forwarded_proto: bool) -> Result<Self> {
        let listener = TcpListener::bind(address).await?;
        let url = format!("http://{}", listener.local_addr()?);
        let (stop, mut stopped) = watch::channel(false);
        let open = Arc::new(AtomicUsize::new(0));
        let upgraded = Arc::new(AtomicUsize::new(0));
        let counter = open.clone();
        let upgrades = upgraded.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        let app = app.clone();
                        let counter = counter.clone();
                        let upgrades = upgrades.clone();
                        let mut stopped = stopped.clone();
                        counter.fetch_add(1, Ordering::SeqCst);
                        tokio::spawn(async move {
                            let service = service_fn(move |req| route(req, app.clone(), upgrades.clone(), trust_forwarded_proto));
                            let conn = hyper::server::conn::http1::Builder::new()
                                .serve_connection(TokioIo::new(stream), service)
                                .with_upgrades();
                            tokio::pin!(conn);
                            tokio::select! {
                                _ = conn.as_mut() => {}
                                _ = stopped.changed() => {
                                    conn.as_mut().graceful_shutdown();
                                    let _ = conn.await;
                                }
                            }
                            counter.fetch_sub(1, Ordering::SeqCst);
                        });
                    }
                    _ = stopped.changed() => break,
                }
            }
            // The listener is dropped here: new connections are refused.
        });
        Ok(Self {
            url,
            stop,
            open,
            upgraded,
        })
    }

    /// Stops accepting; open connections finish their in-flight request.
    pub fn begin_shutdown(&self) {
        let _ = self.stop.send(true);
    }

    /// Waits until every connection has closed.
    pub async fn drained(&self, within: Duration) -> bool {
        let until = tokio::time::Instant::now() + within;
        while self.open.load(Ordering::SeqCst) > 0 {
            if tokio::time::Instant::now() >= until {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        true
    }
}

fn empty() -> Body {
    Empty::new().map_err(|never| match never {}).boxed_unsync()
}

fn text(status: StatusCode, message: String) -> Response<Body> {
    let mut response = Response::new(
        Full::new(Bytes::from(message))
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *response.status_mut() = status;
    response
}

/// The URL the client named, when a proxy in front of the node ended its TLS:
/// `https://` with the request's `Host`, path and query. An app process's
/// `Bun.serve()` builds `request.url` with `http://`, the scheme of the hop
/// it received, so an app that compares its own origin (`https://…`) with
/// the request's would refuse every request it gets through such a proxy.
///
/// Only when the node trusts the proxy (`trust_forwarded_proto`: it replaces
/// or appends `X-Forwarded-Proto`, as a load balancer or a Cloudflare Tunnel
/// does), and the last value says `https`. The host stays the `Host` the
/// node routed the request by. `None` leaves the app the URL Bun builds.
fn client_url<B>(req: &Request<B>, trust_forwarded_proto: bool) -> Option<String> {
    if !trust_forwarded_proto {
        return None;
    }
    let proto = req
        .headers()
        .get_all("x-forwarded-proto")
        .into_iter()
        .next_back()
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next_back())
        .map(str::trim)?;
    if !proto.eq_ignore_ascii_case("https") {
        return None;
    }
    // A hostname, an IPv4 or bracketed IPv6 address, and a port: nothing that
    // could move the path into the authority, a query or a fragment.
    let host = req.headers().get(hyper::header::HOST)?.to_str().ok()?;
    if host.is_empty() || !host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']')) {
        return None;
    }
    let target = req.uri().path_and_query().map_or("/", |target| target.as_str());
    Some(format!("https://{host}{target}"))
}

async fn route(req: Request<Incoming>, app: Upstream, upgrades: Arc<AtomicUsize>, trust_forwarded_proto: bool) -> Result<Response<Body>, hyper::Error> {
    let url = client_url(&req, trust_forwarded_proto);
    match app {
        Upstream::Socket(socket) => forward(req, socket, upgrades, Box::new(()), url).await,
        Upstream::Routed(resolve, intercept, debugger) => {
            if let Some(debugger) = debugger.filter(|_| req.uri().path().starts_with(DEBUG_PATH)) {
                let target = req.uri().path_and_query().map_or_else(|| req.uri().path().to_string(), |target| target.as_str().to_string());
                let headers = req.headers().iter().filter_map(|(name, value)| Some((name.as_str().to_string(), value.to_str().ok()?.to_string()))).collect();
                return match debugger(req.method().as_str().to_string(), target, headers).await {
                    DebugRoute::Answer(status, headers, body) => {
                        let mut response = Response::new(body);
                        *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
                        for (name, value) in headers {
                            if let (Ok(name), Ok(value)) = (hyper::header::HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
                                response.headers_mut().append(name, value);
                            }
                        }
                        Ok(response)
                    }
                    DebugRoute::Socket(socket) => forward_inspector(req, socket).await,
                    DebugRoute::Peer { addr, path, headers } => match tokio::net::TcpStream::connect(&addr).await {
                        Ok(stream) => forward_on(req, stream, upgrades, Box::new(()), Some(Rewrite { path, headers }), None).await,
                        Err(error) => Ok(text(StatusCode::BAD_GATEWAY, format!("{addr}: {error}"))),
                    },
                };
            }
            // The hostname without its port, lowercased.
            let host = req
                .headers()
                .get(hyper::header::HOST)
                .and_then(|value| value.to_str().ok())
                .map(|value| value.rsplit_once(':').map_or(value, |(name, port)| if port.bytes().all(|b| b.is_ascii_digit()) { name } else { value }).to_ascii_lowercase())
                .unwrap_or_default();
            // A read the node answers itself (a static asset); an upgrade is the app's.
            if let Some(intercept) = intercept.filter(|_| matches!(*req.method(), hyper::Method::GET | hyper::Method::HEAD) && !req.headers().contains_key(UPGRADE)) {
                let target = req.uri().path_and_query().map_or_else(|| req.uri().path().to_string(), |target| target.as_str().to_string());
                let headers = req.headers().iter().filter_map(|(name, value)| Some((name.as_str().to_string(), value.to_str().ok()?.to_string()))).collect();
                if let Some((status, headers, body)) = intercept(host.clone(), req.method().as_str().to_string(), target, headers).await {
                    let mut response = Response::new(body);
                    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
                    for (name, value) in headers {
                        if let (Ok(name), Ok(value)) = (hyper::header::HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
                            response.headers_mut().append(name, value);
                        }
                    }
                    return Ok(response);
                }
            }
            match resolve(host).await {
                Ok((socket, lease)) => forward(req, socket, upgrades, lease, url).await,
                Err((status, message)) => {
                    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
                    let mut response = text(status, message);
                    if status == StatusCode::NOT_FOUND {
                        // A new environment reaches every node within one poll.
                        response.headers_mut().insert(hyper::header::RETRY_AFTER, HeaderValue::from_static("30"));
                    }
                    Ok(response)
                }
            }
        }
    }
}

/// What only the node may tell an app process: who is calling (a
/// deployment of the fleet, verified by its signature), and the URL the
/// caller named. A client's own copy of these is dropped, so a public
/// request cannot name itself a caller.
const PLATFORM_HEADERS: &[&str] = &[crate::service::CALLER_HEADER, crate::service::FROM_HEADER, crate::service::SIGNATURE_HEADER, crate::service::URL_HEADER];

fn is_platform_header(name: &str) -> bool {
    PLATFORM_HEADERS.iter().any(|header| name.eq_ignore_ascii_case(header))
}

async fn forward(
    req: Request<Incoming>,
    app: PathBuf,
    upgrades: Arc<AtomicUsize>,
    lease: Lease,
    url: Option<String>,
) -> Result<Response<Body>, hyper::Error> {
    let stream = match UnixStream::connect(&app).await {
        Ok(stream) => stream,
        Err(error) => {
            return Ok(text(
                StatusCode::BAD_GATEWAY,
                format!("app process unavailable: {error}"),
            ))
        }
    };
    forward_on(req, stream, upgrades, lease, None, url).await
}

/// A request forwarded somewhere other than as it came: another path, and
/// headers of its own (a peer's signature) instead of the client's
/// credentials.
struct Rewrite {
    path: String,
    headers: Vec<(String, String)>,
}

/// A debugger's WebSocket to a process's inspector (`ws+unix://`, which
/// answers at `/`), without the credentials it came with.
pub async fn forward_inspector(req: Request<Incoming>, socket: PathBuf) -> Result<Response<Body>, hyper::Error> {
    match UnixStream::connect(&socket).await {
        Ok(stream) => forward_on(req, stream, Arc::new(AtomicUsize::new(0)), Box::new(()), Some(Rewrite { path: "/".into(), headers: Vec::new() }), None).await,
        Err(error) => Ok(text(StatusCode::BAD_GATEWAY, format!("the inspector is not listening: {error}"))),
    }
}

/// `url`: the URL the client named (`client_url`), told to the app as
/// `URL_HEADER`, which a Worker's `request.url` takes.
async fn forward_on<S>(
    mut req: Request<Incoming>,
    stream: S,
    upgrades: Arc<AtomicUsize>,
    lease: Lease,
    rewrite: Option<Rewrite>,
    url: Option<String>,
) -> Result<Response<Body>, hyper::Error>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (mut sender, connection) =
        match hyper::client::conn::http1::handshake(TokioIo::new(stream)).await {
            Ok(pair) => pair,
            Err(error) => {
                return Ok(text(
                    StatusCode::BAD_GATEWAY,
                    format!("app handshake: {error}"),
                ))
            }
        };
    tokio::spawn(connection.with_upgrades());

    if req.headers().contains_key(UPGRADE) {
        // Forward the handshake, then join the two upgraded connections.
        let client_upgrade = hyper::upgrade::on(&mut req);
        let mut upstream = Request::builder().method(req.method());
        upstream = match &rewrite {
            Some(rewrite) => upstream.uri(rewrite.path.as_str()),
            None => upstream.uri(req.uri().clone()),
        };
        for (name, value) in req.headers() {
            if !is_platform_header(name.as_str()) && !(rewrite.is_some() && name == hyper::header::AUTHORIZATION) {
                upstream = upstream.header(name, value);
            }
        }
        for (name, value) in rewrite.iter().flat_map(|rewrite| rewrite.headers.iter()) {
            upstream = upstream.header(name.as_str(), value.as_str());
        }
        if let Some(url) = &url {
            upstream = upstream.header(crate::service::URL_HEADER, url.as_str());
        }
        let upstream = upstream.body(empty()).expect("valid request");
        let mut response = sender.send_request(upstream).await?;
        if response.status() == StatusCode::SWITCHING_PROTOCOLS {
            let app_upgrade = hyper::upgrade::on(&mut response);
            upgrades.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                if let (Ok(client), Ok(app)) = (client_upgrade.await, app_upgrade.await) {
                    let mut client = TokioIo::new(client);
                    let mut app = TokioIo::new(app);
                    let _ = tokio::io::copy_bidirectional(&mut client, &mut app).await;
                }
                drop(lease);
            });
        }
        let (parts, _) = response.into_parts();
        return Ok(Response::from_parts(parts, empty()));
    }

    let (mut parts, body) = req.into_parts();
    for name in PLATFORM_HEADERS {
        parts.headers.remove(*name);
    }
    if let Some(value) = url.and_then(|url| HeaderValue::from_str(&url).ok()) {
        parts.headers.insert(crate::service::URL_HEADER, value);
    }
    parts.headers.insert(
        "x-forwarded-by",
        HeaderValue::from_static("inkibra-cell-host"),
    );
    let upstream = Request::from_parts(parts, body.map_err(|error| -> BoxError { error.into() }).boxed_unsync());
    let mut response = sender.send_request(upstream).await?;
    // The length a Worker's streamed response declared (Bun sent it chunked).
    let mut listed: Vec<(String, String)> = response
        .headers()
        .iter()
        .filter_map(|(name, value)| Some((name.as_str().to_string(), value.to_str().ok()?.to_string())))
        .collect();
    if listed.iter().any(|(name, _)| name.eq_ignore_ascii_case(crate::http::DECLARED_LENGTH_HEADER)) {
        crate::http::restore_declared_length(&mut listed);
        let headers = response.headers_mut();
        headers.remove(crate::http::DECLARED_LENGTH_HEADER);
        headers.remove(hyper::header::TRANSFER_ENCODING);
        for (name, value) in listed.into_iter().filter(|(name, _)| name.eq_ignore_ascii_case("content-length")) {
            if let (Ok(name), Ok(value)) = (hyper::header::HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
                headers.insert(name, value);
            }
        }
    }
    // The response body streams through; when the client goes away hyper
    // drops it, which closes the upstream connection and the app sees the
    // request abort. The lease goes with the body: held until it is done.
    Ok(response.map(move |body| {
        body.map_frame(move |frame| {
            let _held = &lease;
            frame
        })
        .map_err(|error| -> BoxError { error.into() })
        .boxed_unsync()
    }))
}

#[cfg(test)]
mod tests {
    use super::client_url;
    use hyper::Request;

    fn request(target: &str, headers: &[(&str, &str)]) -> Request<()> {
        let mut builder = Request::builder().uri(target);
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        builder.body(()).unwrap()
    }

    #[test]
    fn names_https_when_the_trusted_proxy_ended_tls() {
        let req = request("/mcp?x=1", &[("host", "work.example.dev"), ("x-forwarded-proto", "https")]);
        assert_eq!(client_url(&req, true).as_deref(), Some("https://work.example.dev/mcp?x=1"));
    }

    #[test]
    fn leaves_the_url_alone_without_trust() {
        let req = request("/mcp", &[("host", "work.example.dev"), ("x-forwarded-proto", "https")]);
        assert_eq!(client_url(&req, false), None);
    }

    #[test]
    fn leaves_the_url_alone_for_http_or_no_header() {
        assert_eq!(client_url(&request("/", &[("host", "a.dev"), ("x-forwarded-proto", "http")]), true), None);
        assert_eq!(client_url(&request("/", &[("host", "a.dev")]), true), None);
    }

    #[test]
    fn takes_the_last_value_the_proxy_appended() {
        let client_said_http = request("/", &[("host", "a.dev"), ("x-forwarded-proto", "http, https")]);
        assert_eq!(client_url(&client_said_http, true).as_deref(), Some("https://a.dev/"));
        let client_said_https = request("/", &[("host", "a.dev"), ("x-forwarded-proto", "https"), ("x-forwarded-proto", "http")]);
        assert_eq!(client_url(&client_said_https, true), None);
    }

    #[test]
    fn refuses_a_host_that_could_reshape_the_url() {
        for host in ["", "evil.dev/x", "a.dev?q", "a.dev#f", "user@a.dev", "a.dev\\b"] {
            let req = request("/", &[("host", host), ("x-forwarded-proto", "https")]);
            assert_eq!(client_url(&req, true), None, "{host:?}");
        }
        let port = request("/", &[("host", "[::1]:8443"), ("x-forwarded-proto", "HTTPS")]);
        assert_eq!(client_url(&port, true).as_deref(), Some("https://[::1]:8443/"));
    }
}
