// Copyright 2026 inKibra. Apache-2.0 license.

//! Outbound interception for the containers cells own: Cloudflare's
//! `interceptOutboundHttp`, `interceptAllOutboundHttp` and
//! `interceptOutboundHttps` (docs/environments.md, "Containers").
//!
//! Every container's TCP leaves through the node. The fence redirects each
//! new TCP connection a container opens to this module's proxy on its
//! bridge's gateway, and every DNS query to this module's resolver there
//! (the container's resolv.conf names the gateway). The proxy knows the
//! container by its address and the original destination from the
//! connection's NAT record, and then does what workerd's egress service
//! does for Cloudflare's sidecar:
//!
//! - a connection to a port some intercept names is read far enough to see
//!   the HTTP request's `Host` or the TLS ClientHello's server name; a
//!   matching intercept serves the connection as HTTP (over TLS with a leaf
//!   the node's CA signs, for HTTPS) and hands each request to the cell
//!   that owns the container, which runs the intercept's `Fetcher`;
//! - every other connection passes through to its destination when the
//!   container has the Internet (`enableInternet`) and the destination is
//!   public, and is closed otherwise.
//!
//! The intercept table follows workerd's (`container-client.c++`): a
//! target is a CIDR (an address is a /32 or /128) or a lowercase hostname
//! glob, with a port (80 for HTTP and 443 for HTTPS unless the target names
//! one); registering the same target, port and protocol again replaces its
//! `Fetcher`; the first match in registration order wins. Cloudflare's
//! production limit of 128 entries applies, a hostname costing two.

use futures_util::future::BoxFuture;
use inkibra_cell_executor::protocol::{WireRequest, WireResponse};
use serde_json::Value;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream, UdpSocket};

/// Where the fence redirects a container's TCP connections, on its gateway.
pub const PROXY_PORT: u16 = 15001;
/// Where the fence redirects a container's DNS queries, on its gateway.
pub const DNS_PORT: u16 = 15053;
/// Cloudflare's intercept entries per container.
pub const INTERCEPT_ENTRIES: u32 = 128;
/// The most of a request or response body an intercept carries.
const BODY_LIMIT: usize = 64 * 1024 * 1024;
/// The most of a request head or ClientHello read to classify a connection.
const PEEK_LIMIT: usize = 64 * 1024;
/// How long a connection to an intercepted port may wait to send its first bytes.
const PEEK_TIMEOUT: Duration = Duration::from_secs(10);
/// How long an intercepted connection may take to send a request's head
/// (and, kept alive, to start the next one), and a TLS handshake.
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
/// Connections one container may hold through the node at once, and all
/// containers together.
const CONNECTIONS_PER_CONTAINER: usize = 256;
const CONNECTIONS_PER_NODE: usize = 4096;
/// Intercepted requests one container may have in flight to its cell: each
/// holds its body (up to `BODY_LIMIT`) in memory.
const INTERCEPTS_PER_CONTAINER: usize = 8;
/// DNS queries in flight on the node, and per container each second.
const DNS_IN_FLIGHT: usize = 256;
/// What the node holds of intercepted bodies at once, requests' and
/// responses', across every container.
const NODE_BODY_BYTES: usize = 512 << 20;
/// How long a body waits for its bytes in that budget.
const BUDGET_WAIT: Duration = Duration::from_secs(10);
/// A container that reads nothing of what the node writes it for this long
/// loses the connection (and everything it held).
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);
/// One tenant's (one deployment's) share of each of the node's caps.
const TENANT_SHARE_DIVISOR: usize = 4;
const DNS_PER_CONTAINER_PER_SECOND: u32 = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Protocol {
    Http,
    Https,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Destination {
    /// An address range: an address alone is a /32 or /128.
    Cidr { network: IpAddr, prefix: u8 },
    /// A lowercase hostname or hostname glob (`*` matches any run of characters).
    Host(String),
}

/// One intercept: what it matches and the `Fetcher` it hands requests to,
/// as the cell described it (the cell resolves the description when a
/// request arrives, so the table survives the cell's eviction).
#[derive(Clone, Debug)]
pub struct Mapping {
    pub destination: Destination,
    pub port: u16,
    pub protocol: Protocol,
    pub target: Value,
}

impl Destination {
    /// Entries this target uses of the container's 128.
    fn entries(&self) -> u32 {
        match self {
            Destination::Cidr { .. } => 1,
            Destination::Host(_) => 2,
        }
    }

    fn matches(&self, ip: IpAddr, hostname: Option<&str>) -> bool {
        match self {
            Destination::Cidr { network, prefix } => cidr_contains(*network, *prefix, ip),
            Destination::Host(glob) => hostname.is_some_and(|name| glob_matches(glob, name)),
        }
    }
}

fn cidr_contains(network: IpAddr, prefix: u8, ip: IpAddr) -> bool {
    match (network, ip) {
        (IpAddr::V4(net), IpAddr::V4(ip)) => {
            let mask = if prefix == 0 {
                0
            } else {
                u32::MAX << (32 - u32::from(prefix))
            };
            u32::from(net) & mask == u32::from(ip) & mask
        }
        (IpAddr::V6(net), IpAddr::V6(ip)) => {
            let mask = if prefix == 0 {
                0
            } else {
                u128::MAX << (128 - u32::from(prefix))
            };
            u128::from(net) & mask == u128::from(ip) & mask
        }
        _ => false,
    }
}

/// workerd's `hostnameGlobMatches`: `*` matches any run of characters.
pub fn glob_matches(pattern: &str, hostname: &str) -> bool {
    let (pattern, hostname) = (pattern.as_bytes(), hostname.as_bytes());
    let (mut p, mut h, mut restart) = (0usize, 0usize, 0usize);
    let mut star: Option<usize> = None;
    while h < hostname.len() {
        if p < pattern.len() && pattern[p] == b'*' {
            star = Some(p);
            p += 1;
            restart = h;
            continue;
        }
        if p < pattern.len() && pattern[p] == hostname[h] {
            p += 1;
            h += 1;
            continue;
        }
        if let Some(s) = star {
            p = s + 1;
            restart += 1;
            h = restart;
            continue;
        }
        return false;
    }
    while p < pattern.len() && pattern[p] == b'*' {
        p += 1;
    }
    p == pattern.len()
}

/// A hostname as matching sees it: lowercase, without a port or a final dot.
fn normalize_hostname(host: &str) -> String {
    let host = host.trim();
    let host = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or(rest)
    } else if host.matches(':').count() == 1 {
        host.split(':').next().unwrap_or(host)
    } else {
        host
    };
    host.trim_end_matches('.').to_ascii_lowercase()
}

fn parse_cidr(host: &str) -> Option<(IpAddr, u8)> {
    let (address, prefix) = match host.split_once('/') {
        Some((address, prefix)) => (address, Some(prefix)),
        None => (host, None),
    };
    let ip: IpAddr = address.parse().ok()?;
    let max = if ip.is_ipv4() { 32 } else { 128 };
    let prefix = match prefix {
        Some(text) => {
            let value: u8 = text.parse().ok()?;
            (value <= max).then_some(value)?
        }
        None => max,
    };
    Some((ip, prefix))
}

/// workerd's `parseHostPort`: `host`, `*.glob`, an address, `address:port`,
/// a CIDR (`10.0.0.0/8`, `10.0.0.0/8:8080`), or a bracketed IPv6 address
/// with a port. The port defaults to the protocol's.
pub fn parse_target(address: &str, protocol: Protocol) -> Result<(Destination, u16), String> {
    let (host, port): (&str, Option<u16>) = if let Some(rest) = address.strip_prefix('[') {
        let close = rest
            .rfind(']')
            .ok_or_else(|| format!("Unclosed '[' in address string. {address}"))?;
        let host = &rest[..close];
        let after = &rest[close + 1..];
        if after.is_empty() {
            (host, None)
        } else {
            let port = after
                .strip_prefix(':')
                .ok_or_else(|| format!("Expected port suffix after ']'. {address}"))?;
            let port = port
                .parse::<u16>()
                .map_err(|_| format!("Invalid port number. {address}"))?;
            (host, Some(port))
        }
    } else {
        match address.rfind(':') {
            Some(colon)
                if !address[..colon].contains(':')
                    && address[colon + 1..].parse::<u16>().is_ok() =>
            {
                (&address[..colon], address[colon + 1..].parse::<u16>().ok())
            }
            _ => (address, None),
        }
    };
    if host.is_empty() {
        return Err(format!("Host must not be empty. {address}"));
    }
    let port = port.unwrap_or(match protocol {
        Protocol::Http => 80,
        Protocol::Https => 443,
    });
    if let Some((network, prefix)) = parse_cidr(host) {
        return Ok((Destination::Cidr { network, prefix }, port));
    }
    if protocol == Protocol::Https && host.contains('/') {
        return Err(format!(
            "Invalid HTTPS intercept target {address}: a hostname or hostname glob"
        ));
    }
    Ok((Destination::Host(host.to_ascii_lowercase()), port))
}

/// Add or replace one intercept, within the container's entries.
pub fn upsert(mappings: &mut Vec<Mapping>, mapping: Mapping) -> Result<(), String> {
    if let Some(existing) = mappings.iter_mut().find(|m| {
        m.port == mapping.port
            && m.protocol == mapping.protocol
            && m.destination == mapping.destination
    }) {
        existing.target = mapping.target;
        return Ok(());
    }
    let used: u32 = mappings.iter().map(|m| m.destination.entries()).sum();
    if used + mapping.destination.entries() > INTERCEPT_ENTRIES {
        return Err("You can't configure more than 128 egress interceptors, consider using a CIDR or filtering ports in the WorkerEntrypoint".to_string());
    }
    mappings.push(mapping);
    Ok(())
}

/// The intercept for a connection or request, the first in registration order.
pub fn find<'a>(
    mappings: &'a [Mapping],
    ip: IpAddr,
    port: u16,
    hostname: Option<&str>,
    protocol: Protocol,
) -> Option<&'a Mapping> {
    let hostname = hostname.map(normalize_hostname);
    mappings.iter().find(|m| {
        m.protocol == protocol && m.port == port && m.destination.matches(ip, hostname.as_deref())
    })
}

/// Whether a DNS name gets an answer from the intercepts (Cloudflare's
/// rules for a container without the Internet): an intercepted hostname
/// does, and every name does under `*`, `interceptAllOutboundHttp()`, or a
/// `0.0.0.0/0` or `::/0` target. Other address targets add no answers.
pub fn resolves(mappings: &[Mapping], name: &str) -> bool {
    let name = normalize_hostname(name);
    mappings.iter().any(|m| match &m.destination {
        Destination::Cidr { prefix, .. } => *prefix == 0,
        Destination::Host(glob) => glob_matches(glob, &name),
    })
}

/// Addresses a container never reaches through the node: the node itself,
/// the fleet, the VPC and the metadata service.
pub fn is_fenced(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let private = [
                (Ipv4Addr::new(0, 0, 0, 0), 8),
                (Ipv4Addr::new(10, 0, 0, 0), 8),
                (Ipv4Addr::new(100, 64, 0, 0), 10),
                (Ipv4Addr::new(127, 0, 0, 0), 8),
                (Ipv4Addr::new(169, 254, 0, 0), 16),
                (Ipv4Addr::new(172, 16, 0, 0), 12),
                (Ipv4Addr::new(192, 168, 0, 0), 16),
                (Ipv4Addr::new(224, 0, 0, 0), 3),
            ];
            private
                .iter()
                .any(|(net, prefix)| cidr_contains(IpAddr::V4(*net), *prefix, ip))
                || v4.is_broadcast()
        }
        IpAddr::V6(_) => {
            let private: [(Ipv6Addr, u8); 4] = [
                (Ipv6Addr::UNSPECIFIED, 127),
                (Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 0), 10),
                (Ipv6Addr::new(0xfc00, 0, 0, 0, 0, 0, 0, 0), 7),
                (Ipv6Addr::new(0xff00, 0, 0, 0, 0, 0, 0, 0), 8),
            ];
            private
                .iter()
                .any(|(net, prefix)| cidr_contains(IpAddr::V6(*net), *prefix, ip))
        }
    }
}

// ---- What the proxy needs of the node --------------------------------------

/// A container as the proxy sees it.
pub struct Egress {
    /// The cell that owns the container.
    pub scope: String,
    pub mappings: Vec<Mapping>,
    pub internet: bool,
    /// The container's bridge gateway: the placeholder DNS answers with.
    pub gateway: Ipv4Addr,
}

/// Hands one intercepted request to the cell at `scope`, whose runtime
/// resolves `target` to the `Fetcher` and answers with its response. A
/// WebSocket upgrade carries the bridge's token: a 101 answer means the
/// cell holds the `Fetcher`'s socket under it (`bridge`).
pub type OutboundCall = Arc<
    dyn Fn(
            String,
            Value,
            WireRequest,
            Option<String>,
        ) -> BoxFuture<'static, Result<WireResponse, String>>
        + Send
        + Sync,
>;

/// Hands one frame the container sent on a bridged WebSocket to the cell at
/// `scope` (`{ kind: 'text' | 'binary' | 'close', data, code?, reason? }`).
pub type OutboundFrame =
    Arc<dyn Fn(String, String, Value) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;

static OUTBOUND_FRAME: OnceLock<OutboundFrame> = OnceLock::new();

/// Set once by the engine that runs cells: how a bridged frame reaches one.
pub fn set_outbound_frame(call: OutboundFrame) {
    let _ = OUTBOUND_FRAME.set(call);
}

/// A frame the cell sends to the container on a bridged WebSocket.
pub enum CellFrame {
    Text(String),
    Binary(Vec<u8>),
    Close(u16, String),
}

/// Cloudflare's limit on a WebSocket message (32 MiB): a larger one closes
/// the socket with 1009, "Message is too large".
const BRIDGE_MESSAGE_LIMIT: usize = 32 << 20;
/// A bridge the container sends nothing on (a pong included) for this long
/// is closed; the node pings it at `BRIDGE_PING`.
const BRIDGE_IDLE: Duration = Duration::from_secs(90);
const BRIDGE_PING: Duration = Duration::from_secs(30);
/// Frames from the cell waiting to be written to the container, and how
/// long the cell's send waits for room before it fails.
const BRIDGE_QUEUE: usize = 8;
const BRIDGE_SEND_WAIT: Duration = Duration::from_secs(30);
/// Bridged WebSockets one container may hold at once.
const BRIDGES_PER_CONTAINER: usize = 32;

/// The bridged WebSockets: token → (the owning cell's scope, its frames to the container).
type Bridges = std::sync::Mutex<
    std::collections::HashMap<String, (String, tokio::sync::mpsc::Sender<CellFrame>)>,
>;

fn bridges() -> &'static Bridges {
    static BRIDGES: OnceLock<Bridges> = OnceLock::new();
    BRIDGES.get_or_init(Default::default)
}

/// A bridge's entry in `bridges()`, removed when this is dropped: when its
/// bridge ends, or when the request that made it ends without one (its
/// client went away, the cell refused the upgrade).
struct BridgeEntry(String);

impl BridgeEntry {
    fn insert(token: String, scope: String, sender: tokio::sync::mpsc::Sender<CellFrame>) -> Self {
        bridges()
            .lock()
            .unwrap()
            .insert(token.clone(), (scope, sender));
        Self(token)
    }
}

impl Drop for BridgeEntry {
    fn drop(&mut self) {
        bridges().lock().unwrap().remove(&self.0);
    }
}

/// What a bridge holds for its whole life: its entry, a connection's share
/// of the node's and the container's, and its place in the container's
/// bridges.
struct BridgeHold {
    entry: BridgeEntry,
    _connection: Permit,
    _bridge: tokio::sync::OwnedSemaphorePermit,
}

/// A close code the cell may send: Cloudflare's range, else a normal close.
fn close_code(code: Option<u64>) -> u16 {
    code.and_then(|code| u16::try_from(code).ok())
        .filter(|code| (1000..=4999).contains(code))
        .unwrap_or(1000)
}

/// A frame from the cell for the container on bridge `token`, which must be
/// one of that cell's. Waits for room (`BRIDGE_QUEUE`) up to
/// `BRIDGE_SEND_WAIT`: a container that reads nothing holds the cell's
/// sends back rather than the node's memory.
pub async fn deliver(scope: &str, token: &str, frame: &Value) -> Result<(), String> {
    deliver_within(scope, token, frame, BRIDGE_SEND_WAIT).await
}

async fn deliver_within(
    scope: &str,
    token: &str,
    frame: &Value,
    wait: Duration,
) -> Result<(), String> {
    use base64::Engine as _;
    let frame = match frame.get("kind").and_then(Value::as_str) {
        Some("text") => CellFrame::Text(
            frame
                .get("data")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        ),
        Some("binary") => CellFrame::Binary(
            base64::engine::general_purpose::STANDARD
                .decode(
                    frame
                        .get("data")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                )
                .map_err(|error| error.to_string())?,
        ),
        _ => CellFrame::Close(
            close_code(frame.get("code").and_then(Value::as_u64)),
            frame
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        ),
    };
    let size = match &frame {
        CellFrame::Text(text) => text.len(),
        CellFrame::Binary(bytes) => bytes.len(),
        CellFrame::Close(..) => 0,
    };
    if size > BRIDGE_MESSAGE_LIMIT {
        return Err("Message is too large".to_string());
    }
    let sender = {
        let bridges = bridges().lock().unwrap();
        let (owner, sender) = bridges
            .get(token)
            .ok_or_else(|| "the WebSocket is closed".to_string())?;
        if owner != scope {
            return Err("the WebSocket is another cell's".to_string());
        }
        sender.clone()
    };
    match sender.send_timeout(frame, wait).await {
        Ok(()) => Ok(()),
        Err(tokio::sync::mpsc::error::SendTimeoutError::Timeout(_)) => {
            Err("the container is not reading the WebSocket".to_string())
        }
        Err(tokio::sync::mpsc::error::SendTimeoutError::Closed(_)) => {
            Err("the WebSocket is closed".to_string())
        }
    }
}

/// One message from the container: its fragments joined, no larger than
/// `limit` in all (a frame's own cap does not bound a message of many).
/// Control frames come back as they arrive.
async fn read_message<S: tokio::io::AsyncRead + Unpin>(
    reader: &mut fastwebsockets::WebSocketRead<S>,
    limit: usize,
) -> Result<(fastwebsockets::OpCode, Vec<u8>), BridgeReadError> {
    use fastwebsockets::OpCode;
    let mut nothing =
        |_: fastwebsockets::Frame<'_>| async { Ok::<(), std::convert::Infallible>(()) };
    let mut message: Option<(OpCode, Vec<u8>)> = None;
    loop {
        let frame = reader
            .read_frame(&mut nothing)
            .await
            .map_err(|error| match error {
                fastwebsockets::WebSocketError::FrameTooLarge => BridgeReadError::TooLarge,
                _ => BridgeReadError::Closed,
            })?;
        match frame.opcode {
            OpCode::Ping | OpCode::Pong | OpCode::Close => {
                return Ok((frame.opcode, frame.payload.to_vec()));
            }
            OpCode::Text | OpCode::Binary => {
                if message.is_some() {
                    return Err(BridgeReadError::Closed);
                }
                if frame.payload.len() > limit {
                    return Err(BridgeReadError::TooLarge);
                }
                if frame.fin {
                    return Ok((frame.opcode, frame.payload.to_vec()));
                }
                message = Some((frame.opcode, frame.payload.to_vec()));
            }
            OpCode::Continuation => {
                let Some((_, buffer)) = message.as_mut() else {
                    return Err(BridgeReadError::Closed);
                };
                if buffer.len() + frame.payload.len() > limit {
                    return Err(BridgeReadError::TooLarge);
                }
                buffer.extend_from_slice(&frame.payload);
                if frame.fin {
                    return Ok(message.take().expect("checked above"));
                }
            }
        }
    }
}

#[derive(Debug, PartialEq)]
enum BridgeReadError {
    TooLarge,
    Closed,
}

/// The container's side of a bridged WebSocket: what it sends goes to the
/// cell, message by message and in order; what the cell sends comes back.
async fn bridge(
    upgrade: hyper::upgrade::OnUpgrade,
    scope: String,
    hold: BridgeHold,
    mut from_cell: tokio::sync::mpsc::Receiver<CellFrame>,
) {
    use base64::Engine as _;
    use fastwebsockets::{Frame, OpCode, Payload};
    let token = hold.entry.0.clone();
    let to_cell = |frame: Value| {
        let (scope, token) = (scope.clone(), token.clone());
        async move {
            if let Some(call) = OUTBOUND_FRAME.get() {
                let _ = call(scope, token, frame).await;
            }
        }
    };
    let Ok(upgraded) = upgrade.await else {
        drop(hold);
        to_cell(serde_json::json!({ "kind": "close", "code": 1006, "reason": "" })).await;
        return;
    };
    let mut socket = fastwebsockets::WebSocket::after_handshake(
        hyper_util::rt::TokioIo::new(upgraded),
        fastwebsockets::Role::Server,
    );
    socket.set_auto_pong(false);
    socket.set_auto_close(false);
    // A frame's own cap, one byte past the message's (`read_message` caps
    // the message).
    socket.set_max_message_size(BRIDGE_MESSAGE_LIMIT + 1);
    let (mut reader, writer) = socket.split(tokio::io::split);
    let writer = Arc::new(tokio::sync::Mutex::new(writer));
    let outgoing = writer.clone();
    // The cell's frames to the container, until either side closes.
    let writing = crate::asyncrt::spawn(async move {
        while let Some(frame) = from_cell.recv().await {
            let mut writer = outgoing.lock().await;
            let done = match frame {
                CellFrame::Text(text) => writer
                    .write_frame(Frame::text(Payload::Owned(text.into_bytes())))
                    .await
                    .is_err(),
                CellFrame::Binary(bytes) => writer
                    .write_frame(Frame::binary(Payload::Owned(bytes)))
                    .await
                    .is_err(),
                CellFrame::Close(code, reason) => {
                    let _ = writer
                        .write_frame(Frame::close(code, reason.as_bytes()))
                        .await;
                    true
                }
            };
            if done {
                break;
            }
        }
    });
    // The node's pings: a container that answers nothing is closed below.
    let pinger = writer.clone();
    let pinging = crate::asyncrt::spawn(async move {
        loop {
            crate::asyncrt::sleep(BRIDGE_PING).await;
            let ping = Frame::new(true, OpCode::Ping, None, Payload::Owned(Vec::new()));
            if pinger.lock().await.write_frame(ping).await.is_err() {
                break;
            }
        }
    });
    let close_both = |code: u16, reason: &'static str| {
        let writer = writer.clone();
        async move {
            let _ = writer
                .lock()
                .await
                .write_frame(Frame::close(code, reason.as_bytes()))
                .await;
            to_cell(serde_json::json!({ "kind": "close", "code": code, "reason": reason })).await;
        }
    };
    loop {
        let read =
            crate::asyncrt::timeout(BRIDGE_IDLE, read_message(&mut reader, BRIDGE_MESSAGE_LIMIT))
                .await;
        let (opcode, payload) = match read {
            Err(_) => {
                close_both(1001, "the container sent nothing").await;
                break;
            }
            Ok(Err(BridgeReadError::TooLarge)) => {
                close_both(1009, "Message is too large").await;
                break;
            }
            Ok(Err(BridgeReadError::Closed)) => {
                to_cell(serde_json::json!({ "kind": "close", "code": 1006, "reason": "" })).await;
                break;
            }
            Ok(Ok(message)) => message,
        };
        match opcode {
            OpCode::Text => {
                let text = String::from_utf8_lossy(&payload).into_owned();
                to_cell(serde_json::json!({ "kind": "text", "data": text })).await;
            }
            OpCode::Binary => {
                let data = base64::engine::general_purpose::STANDARD.encode(&payload);
                to_cell(serde_json::json!({ "kind": "binary", "data": data })).await;
            }
            OpCode::Ping => {
                let pong = Frame::new(true, OpCode::Pong, None, Payload::Owned(payload));
                let _ = writer.lock().await.write_frame(pong).await;
            }
            OpCode::Close => {
                let (code, reason) = if payload.len() >= 2 {
                    (
                        u16::from_be_bytes([payload[0], payload[1]]),
                        String::from_utf8_lossy(&payload[2..]).into_owned(),
                    )
                } else {
                    (1005, String::new())
                };
                // The close is answered at once, as a server answers it; the
                // Fetcher's side learns of it next.
                let _ = writer
                    .lock()
                    .await
                    .write_frame(Frame::close(
                        if code == 1005 { 1000 } else { code },
                        reason.as_bytes(),
                    ))
                    .await;
                to_cell(serde_json::json!({ "kind": "close", "code": code, "reason": reason }))
                    .await;
                break;
            }
            _ => {}
        }
    }
    pinging.abort();
    // The cell's close may still be on its way: give it a moment to go out.
    let _ = crate::asyncrt::timeout(Duration::from_secs(2), writing).await;
    drop(hold);
}

/// The node's side: which container an address is, and the runtime's call.
pub trait Node: Send + Sync + 'static {
    fn egress(&self, ip: Ipv4Addr) -> Option<Egress>;
    fn upstream_dns(&self) -> Vec<SocketAddr>;
}

static OUTBOUND: OnceLock<OutboundCall> = OnceLock::new();

/// Set once by the engine that runs cells: how an intercepted request reaches one.
pub fn set_outbound(call: OutboundCall) {
    let _ = OUTBOUND.set(call);
}

/// The container at `ip`. A container can open its first connection before
/// the node has recorded its address (the start returns after the engine
/// started it), so an unknown address is asked again for a moment.
async fn egress_of(node: &Arc<dyn Node>, ip: Ipv4Addr) -> Option<Egress> {
    for _ in 0..40 {
        if let Some(egress) = node.egress(ip) {
            return Some(egress);
        }
        crate::asyncrt::sleep(Duration::from_millis(50)).await;
    }
    None
}

/// Serve the proxy and the resolver on one bridge gateway.
pub async fn serve(node: Arc<dyn Node>, gateway: Ipv4Addr) -> anyhow::Result<()> {
    let tcp = TcpListener::bind(SocketAddr::from((gateway, PROXY_PORT))).await?;
    let udp = Arc::new(UdpSocket::bind(SocketAddr::from((gateway, DNS_PORT))).await?);
    let proxy_node = node.clone();
    crate::asyncrt::spawn(async move {
        loop {
            let (stream, peer) = match tcp.accept().await {
                Ok(accepted) => accepted,
                Err(error) => {
                    // Out of descriptors, most likely: wait rather than spin.
                    tracing::warn!(event = "container_egress_accept_failed", %error);
                    crate::asyncrt::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            };
            let IpAddr::V4(source) = peer.ip() else {
                continue;
            };
            // (A container the node has not recorded yet counts as its own tenant.)
            let tenant = proxy_node
                .egress(source)
                .map_or_else(|| format!("ip:{source}"), |egress| tenant_of(&egress.scope));
            let Some(permit) = limits().connection(source, &tenant) else {
                // Over its share: refused, as a full backlog would.
                drop(stream);
                continue;
            };
            let node = proxy_node.clone();
            crate::asyncrt::spawn(async move {
                let _permit = permit;
                if let Err(error) = connection(node, stream, peer).await {
                    tracing::debug!(event = "container_egress_failed", %peer, error = %format!("{error:#}"));
                }
            })
            .detach();
        }
    })
    .detach();
    crate::asyncrt::spawn(async move {
        let mut buffer = vec![0u8; 4096];
        loop {
            let Ok((n, peer)) = udp.recv_from(&mut buffer).await else {
                crate::asyncrt::sleep(Duration::from_millis(10)).await;
                continue;
            };
            let IpAddr::V4(source) = peer.ip() else {
                continue;
            };
            let tenant = node
                .egress(source)
                .map_or_else(|| format!("ip:{source}"), |egress| tenant_of(&egress.scope));
            let Some(permit) = limits().dns(source, &tenant) else {
                continue;
            };
            let query = buffer[..n].to_vec();
            let (node, udp) = (node.clone(), udp.clone());
            crate::asyncrt::spawn(async move {
                let _permit = permit;
                if let Some(reply) = dns(node, &query, peer).await {
                    let _ = udp.send_to(&reply, peer).await;
                }
            })
            .detach();
        }
    })
    .detach();
    Ok(())
}

/// An intercept's response body (base64 from the cell), up to `BODY_LIMIT`
/// like a request's.
fn response_body(encoded: &str) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    if encoded.len() / 4 * 3 > BODY_LIMIT + 3 {
        return Err("the intercept's response body is larger than 64 MiB".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.as_bytes())
        .map_err(|error| format!("the intercept's response body: {error}"))?;
    if bytes.len() > BODY_LIMIT {
        return Err("the intercept's response body is larger than 64 MiB".to_string());
    }
    Ok(bytes)
}

/// The tenant a container's scope belongs to: its deployment
/// (`class:deployment$environment$name`).
fn tenant_of(scope: &str) -> String {
    let key = scope.split_once(':').map_or(scope, |(_, key)| key);
    key.split('$').next().unwrap_or(key).to_string()
}

/// A response body that keeps what it holds (its request's share, its
/// bytes in the node's budget) until the last of it is taken, handing it
/// over a part at a time so the last part is taken as it is written.
pub(crate) struct HeldBody {
    rest: bytes::Bytes,
    held: Vec<Box<dyn std::any::Any + Send + Sync>>,
}

impl HeldBody {
    fn new(bytes: bytes::Bytes, held: Vec<Box<dyn std::any::Any + Send + Sync>>) -> Self {
        Self { rest: bytes, held }
    }
}

impl hyper::body::Body for HeldBody {
    type Data = bytes::Bytes;
    type Error = std::convert::Infallible;

    fn poll_frame(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<hyper::body::Frame<Self::Data>, Self::Error>>> {
        let this = self.get_mut();
        if this.rest.is_empty() {
            this.held.clear();
            return std::task::Poll::Ready(None);
        }
        let part = this.rest.split_to(this.rest.len().min(64 << 10));
        std::task::Poll::Ready(Some(Ok(hyper::body::Frame::data(part))))
    }

    fn is_end_stream(&self) -> bool {
        self.rest.is_empty()
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        hyper::body::SizeHint::with_exact(self.rest.len() as u64)
    }
}

/// A connection whose writes fail once one waits longer than `limit` (a
/// peer that reads nothing): what the node holds for it then goes.
pub(crate) struct WriteDeadline<S> {
    inner: S,
    limit: Duration,
    waiting: Option<std::pin::Pin<Box<tokio::time::Sleep>>>,
}

impl<S> WriteDeadline<S> {
    pub(crate) fn new(inner: S, limit: Duration) -> Self {
        Self {
            inner,
            limit,
            waiting: None,
        }
    }

    // The proxy is node plumbing beside the engine (its sockets are the
    // containers'), outside the execution boundary.
    #[allow(clippy::disallowed_methods)]
    fn pending<T>(
        &mut self,
        context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<T>> {
        let limit = self.limit;
        let sleep = self
            .waiting
            .get_or_insert_with(|| Box::pin(tokio::time::sleep(limit)));
        if std::future::Future::poll(sleep.as_mut(), context).is_ready() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "the container read nothing of what the node wrote",
            )));
        }
        std::task::Poll::Pending
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for WriteDeadline<S> {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
        buffer: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_read(context, buffer)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for WriteDeadline<S> {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
        bytes: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let this = self.get_mut();
        match std::pin::Pin::new(&mut this.inner).poll_write(context, bytes) {
            std::task::Poll::Pending => this.pending(context),
            ready => {
                this.waiting = None;
                ready
            }
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        match std::pin::Pin::new(&mut this.inner).poll_flush(context) {
            std::task::Poll::Pending => this.pending(context),
            ready => {
                this.waiting = None;
                ready
            }
        }
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().inner).poll_shutdown(context)
    }
}

/// What one container, one tenant, and the node may hold of the proxy and
/// resolver.
struct Limits {
    node: Arc<tokio::sync::Semaphore>,
    /// Each tenant's share of the node's connections, queries and bytes.
    tenant_connections:
        std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Semaphore>>>,
    tenant_dns: std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Semaphore>>>,
    tenant_bytes: std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Semaphore>>>,
    bytes: Arc<tokio::sync::Semaphore>,
    containers: std::sync::Mutex<std::collections::HashMap<Ipv4Addr, Arc<tokio::sync::Semaphore>>>,
    intercepts: std::sync::Mutex<std::collections::HashMap<Ipv4Addr, Arc<tokio::sync::Semaphore>>>,
    bridges: std::sync::Mutex<std::collections::HashMap<Ipv4Addr, Arc<tokio::sync::Semaphore>>>,
    dns: Arc<tokio::sync::Semaphore>,
    /// Queries per container in the current second: `(second, count)`.
    dns_rate: std::sync::Mutex<std::collections::HashMap<Ipv4Addr, (u64, u32)>>,
}

/// A held share: the connection's, its tenant's, and the node's.
pub(crate) struct Permit {
    _node: tokio::sync::OwnedSemaphorePermit,
    _tenant: Option<tokio::sync::OwnedSemaphorePermit>,
    _container: Option<tokio::sync::OwnedSemaphorePermit>,
}

fn limits() -> &'static Limits {
    static LIMITS: OnceLock<Limits> = OnceLock::new();
    LIMITS.get_or_init(|| Limits {
        node: Arc::new(tokio::sync::Semaphore::new(CONNECTIONS_PER_NODE)),
        tenant_connections: Default::default(),
        tenant_dns: Default::default(),
        tenant_bytes: Default::default(),
        bytes: Arc::new(tokio::sync::Semaphore::new(NODE_BODY_BYTES)),
        containers: Default::default(),
        intercepts: Default::default(),
        bridges: Default::default(),
        dns: Arc::new(tokio::sync::Semaphore::new(DNS_IN_FLIGHT)),
        dns_rate: Default::default(),
    })
}

impl Limits {
    fn share(
        map: &std::sync::Mutex<std::collections::HashMap<Ipv4Addr, Arc<tokio::sync::Semaphore>>>,
        ip: Ipv4Addr,
        size: usize,
    ) -> Arc<tokio::sync::Semaphore> {
        map.lock()
            .unwrap()
            .entry(ip)
            .or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(size)))
            .clone()
    }

    fn tenant_share(
        map: &std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Semaphore>>>,
        tenant: &str,
        size: usize,
    ) -> Arc<tokio::sync::Semaphore> {
        let mut map = map.lock().unwrap();
        // Shares nobody holds are dropped once there are many.
        if map.len() > 4096 {
            map.retain(|_, share| share.available_permits() < size);
        }
        map.entry(tenant.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(size)))
            .clone()
    }

    fn connection(&self, ip: Ipv4Addr, tenant: &str) -> Option<Permit> {
        let tenant = Self::tenant_share(
            &self.tenant_connections,
            tenant,
            CONNECTIONS_PER_NODE / TENANT_SHARE_DIVISOR,
        )
        .try_acquire_owned()
        .ok()?;
        let node = self.node.clone().try_acquire_owned().ok()?;
        let container = Self::share(&self.containers, ip, CONNECTIONS_PER_CONTAINER)
            .try_acquire_owned()
            .ok()?;
        Some(Permit {
            _node: node,
            _tenant: Some(tenant),
            _container: Some(container),
        })
    }

    /// `bytes` of a body, in the tenant's share of the node's budget and in
    /// the budget, waiting up to `BUDGET_WAIT` for them.
    // Node plumbing beside the engine, outside the execution boundary.
    #[allow(clippy::disallowed_methods)]
    async fn body_bytes(&self, tenant: &str, bytes: usize) -> Result<Permit, String> {
        let count = u32::try_from(bytes).map_err(|_| "a body is too large".to_string())?;
        let share = Self::tenant_share(
            &self.tenant_bytes,
            tenant,
            NODE_BODY_BYTES / TENANT_SHARE_DIVISOR,
        );
        let wait = async {
            let tenant = share.acquire_many_owned(count).await.ok()?;
            let node = self.bytes.clone().acquire_many_owned(count).await.ok()?;
            Some(Permit {
                _node: node,
                _tenant: Some(tenant),
                _container: None,
            })
        };
        tokio::time::timeout(BUDGET_WAIT, wait)
            .await
            .ok()
            .flatten()
            .ok_or_else(|| "the node holds too much of intercepted bodies: try again".to_string())
    }

    async fn intercept(&self, ip: Ipv4Addr) -> tokio::sync::OwnedSemaphorePermit {
        Self::share(&self.intercepts, ip, INTERCEPTS_PER_CONTAINER)
            .acquire_owned()
            .await
            .expect("the semaphore is never closed")
    }

    fn bridge(&self, ip: Ipv4Addr) -> Option<tokio::sync::OwnedSemaphorePermit> {
        Self::share(&self.bridges, ip, BRIDGES_PER_CONTAINER)
            .try_acquire_owned()
            .ok()
    }

    fn dns(&self, ip: Ipv4Addr, tenant: &str) -> Option<Permit> {
        let second = (crate::asyncrt::wall_ms() / 1000) as u64;
        {
            let mut rate = self.dns_rate.lock().unwrap();
            if rate.len() > 4096 {
                rate.retain(|_, (at, _)| *at == second);
            }
            let entry = rate.entry(ip).or_insert((second, 0));
            if entry.0 != second {
                *entry = (second, 0);
            }
            entry.1 += 1;
            if entry.1 > DNS_PER_CONTAINER_PER_SECOND {
                return None;
            }
        }
        let tenant = Self::tenant_share(
            &self.tenant_dns,
            tenant,
            DNS_IN_FLIGHT / TENANT_SHARE_DIVISOR,
        )
        .try_acquire_owned()
        .ok()?;
        let node = self.dns.clone().try_acquire_owned().ok()?;
        Some(Permit {
            _node: node,
            _tenant: Some(tenant),
            _container: None,
        })
    }
}

/// Whether `ip` is one of this host's own addresses (any interface): a
/// container never reaches the node through its public address either.
/// Whether `ip` is one of the node's own addresses (its interfaces').
pub fn is_node_address(ip: IpAddr) -> bool {
    is_local(ip)
}

fn is_local(ip: IpAddr) -> bool {
    static LOCAL: std::sync::Mutex<Option<(u64, Vec<IpAddr>)>> = std::sync::Mutex::new(None);
    let now = crate::asyncrt::wall_ms() as u64;
    let mut cached = LOCAL.lock().unwrap();
    let fresh = cached
        .as_ref()
        .is_some_and(|(at, _)| now.saturating_sub(*at) < 10_000);
    if !fresh {
        *cached = Some((now, local_addresses()));
    }
    cached
        .as_ref()
        .is_some_and(|(_, addresses)| addresses.contains(&ip))
}

fn local_addresses() -> Vec<IpAddr> {
    let mut addresses = Vec::new();
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `list`, which freeifaddrs releases; each
    // entry's address is read only for the family it names.
    unsafe {
        if libc::getifaddrs(&mut list) != 0 {
            return addresses;
        }
        let mut entry = list;
        while !entry.is_null() {
            let address = (*entry).ifa_addr;
            if !address.is_null() {
                match i32::from((*address).sa_family) {
                    libc::AF_INET => {
                        let v4 = &*(address as *const libc::sockaddr_in);
                        addresses
                            .push(IpAddr::V4(Ipv4Addr::from(u32::from_be(v4.sin_addr.s_addr))));
                    }
                    libc::AF_INET6 => {
                        let v6 = &*(address as *const libc::sockaddr_in6);
                        addresses.push(IpAddr::V6(Ipv6Addr::from(v6.sin6_addr.s6_addr)));
                    }
                    _ => {}
                }
            }
            entry = (*entry).ifa_next;
        }
        libc::freeifaddrs(list);
    }
    addresses
}

// ---- The proxy -------------------------------------------------------------

/// The destination a redirected connection was opened to.
fn original_destination(stream: &TcpStream) -> std::io::Result<SocketAddrV4> {
    use std::os::fd::AsRawFd;
    let mut address: libc::sockaddr_in = unsafe { std::mem::zeroed() };
    let mut length = std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t;
    // SAFETY: the buffer and its length describe a sockaddr_in the kernel fills.
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_IP,
            libc::SO_ORIGINAL_DST,
            (&mut address as *mut libc::sockaddr_in).cast(),
            &mut length,
        )
    };
    if result != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(SocketAddrV4::new(
        Ipv4Addr::from(u32::from_be(address.sin_addr.s_addr)),
        u16::from_be(address.sin_port),
    ))
}

async fn connection(
    node: Arc<dyn Node>,
    mut stream: TcpStream,
    peer: SocketAddr,
) -> anyhow::Result<()> {
    let IpAddr::V4(source) = peer.ip() else {
        return Ok(());
    };
    let Some(egress) = egress_of(&node, source).await else {
        // Not a container of this node's: nothing to do with it.
        return Ok(());
    };
    let original = original_destination(&stream)?;
    let ip = IpAddr::V4(*original.ip());
    let port = original.port();
    // DNS over TCP to the resolver the container's resolv.conf names.
    if port == 53 && *original.ip() == egress.gateway {
        return tcp_dns(node, stream, peer).await;
    }
    if !egress.mappings.iter().any(|m| m.port == port) {
        return pass_through(stream, original, Vec::new(), &egress).await;
    }
    // Read far enough to know what the connection is for.
    let mut head = Vec::with_capacity(4096);
    let classified = crate::asyncrt::timeout(PEEK_TIMEOUT, async {
        loop {
            let mut chunk = [0u8; 4096];
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                return Ok::<_, std::io::Error>(None);
            }
            head.extend_from_slice(&chunk[..n]);
            if let Some(kind) = classify(&head) {
                return Ok(Some(kind));
            }
            if head.len() >= PEEK_LIMIT {
                return Ok(Some(Kind::Other));
            }
        }
    })
    .await;
    let kind = match classified {
        Ok(Ok(Some(kind))) => kind,
        Ok(Ok(None)) => return Ok(()),
        Ok(Err(error)) => return Err(error.into()),
        Err(_) => Kind::Other,
    };
    match kind {
        Kind::Http(host) => {
            if find(&egress.mappings, ip, port, host.as_deref(), Protocol::Http).is_some() {
                let io = Rewind::new(head, stream);
                return serve_http(io, node, source, original, false).await;
            }
        }
        Kind::Tls(sni) => {
            if let Some(name) = sni.as_deref() {
                if find(&egress.mappings, ip, port, Some(name), Protocol::Https).is_some() {
                    let io = Rewind::new(head, stream);
                    let tls = crate::asyncrt::timeout(
                        HEAD_TIMEOUT,
                        crate::container_egress_tls::accept(io, name),
                    )
                    .await
                    .map_err(|_| anyhow::anyhow!("TLS handshake timed out"))??;
                    return serve_http(tls, node, source, original, true).await;
                }
            } else if !egress.internet
                && egress.mappings.iter().any(|m| {
                    m.protocol == Protocol::Https && m.destination == Destination::Host("*".into())
                })
            {
                // Cloudflare: HTTPS to a bare address fails while `*` is intercepted.
                return Ok(());
            }
        }
        Kind::Other => {}
    }
    pass_through(stream, original, head, &egress).await
}

enum Kind {
    /// An HTTP request head, with its `Host`.
    Http(Option<String>),
    /// A TLS ClientHello, with its server name.
    Tls(Option<String>),
    Other,
}

fn classify(head: &[u8]) -> Option<Kind> {
    if head.first() == Some(&0x16) {
        if head.len() < 5 {
            return None;
        }
        let length = usize::from(u16::from_be_bytes([head[3], head[4]]));
        if head.len() < 5 + length {
            return None;
        }
        return Some(Kind::Tls(server_name(&head[5..5 + length])));
    }
    let end = head.windows(4).position(|w| w == b"\r\n\r\n")?;
    let text = String::from_utf8_lossy(&head[..end]);
    let mut lines = text.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    if !request_line.ends_with("HTTP/1.1") && !request_line.ends_with("HTTP/1.0") {
        return Some(Kind::Other);
    }
    let host = lines.find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case("host")
            .then(|| value.trim().to_string())
    });
    // An absolute-form request names its host in the URI.
    let host = host.or_else(|| {
        let uri = request_line.split(' ').nth(1)?;
        let rest = uri.strip_prefix("http://")?;
        Some(rest.split('/').next()?.to_string())
    });
    Some(Kind::Http(host))
}

/// The server name of a TLS ClientHello handshake message.
fn server_name(message: &[u8]) -> Option<String> {
    let mut at = 0usize;
    let take = |at: &mut usize, n: usize| -> Option<&[u8]> {
        let slice = message.get(*at..*at + n)?;
        *at += n;
        Some(slice)
    };
    let header = take(&mut at, 4)?;
    if header[0] != 1 {
        return None;
    }
    take(&mut at, 2 + 32)?; // version, random
    let session = usize::from(take(&mut at, 1)?[0]);
    take(&mut at, session)?;
    let suites = take(&mut at, 2)?;
    take(
        &mut at,
        usize::from(u16::from_be_bytes([suites[0], suites[1]])),
    )?;
    let compression = usize::from(take(&mut at, 1)?[0]);
    take(&mut at, compression)?;
    let total = take(&mut at, 2)?;
    let end = at + usize::from(u16::from_be_bytes([total[0], total[1]]));
    while at + 4 <= end {
        let kind = take(&mut at, 2)?;
        let length = take(&mut at, 2)?;
        let length = usize::from(u16::from_be_bytes([length[0], length[1]]));
        let body = take(&mut at, length)?;
        if kind == [0, 0] {
            // server_name_list: length, then (type, length, name)*
            let mut i = 2usize;
            while i + 3 <= body.len() {
                let name_type = body[i];
                let name_length = usize::from(u16::from_be_bytes([body[i + 1], body[i + 2]]));
                let name = body.get(i + 3..i + 3 + name_length)?;
                if name_type == 0 {
                    return Some(String::from_utf8_lossy(name).to_ascii_lowercase());
                }
                i += 3 + name_length;
            }
        }
    }
    None
}

/// DNS over TCP: each query framed by its length, answered as over UDP.
async fn tcp_dns(
    node: Arc<dyn Node>,
    mut stream: TcpStream,
    peer: SocketAddr,
) -> anyhow::Result<()> {
    loop {
        let mut length = [0u8; 2];
        match crate::asyncrt::timeout(HEAD_TIMEOUT, stream.read_exact(&mut length)).await {
            Ok(Ok(_)) => {}
            _ => return Ok(()),
        }
        let mut query = vec![0u8; usize::from(u16::from_be_bytes(length))];
        crate::asyncrt::timeout(HEAD_TIMEOUT, stream.read_exact(&mut query))
            .await
            .map_err(|_| anyhow::anyhow!("a DNS query timed out"))??;
        let IpAddr::V4(source) = peer.ip() else {
            return Ok(());
        };
        let tenant = node
            .egress(source)
            .map_or_else(|| format!("ip:{source}"), |egress| tenant_of(&egress.scope));
        let Some(_permit) = limits().dns(source, &tenant) else {
            return Ok(());
        };
        let Some(reply) = dns(node.clone(), &query, peer).await else {
            return Ok(());
        };
        let mut framed = (reply.len() as u16).to_be_bytes().to_vec();
        framed.extend_from_slice(&reply);
        stream.write_all(&framed).await?;
    }
}

/// Whether a passed-through connection to `destination` is refused: a
/// container without the Internet, a fenced address, one of the node's own
/// (`local`: a public address on one of its interfaces, which the fence's
/// ranges do not cover), or its gateway.
fn refused_destination(
    internet: bool,
    gateway: Ipv4Addr,
    destination: Ipv4Addr,
    local: impl Fn(IpAddr) -> bool,
) -> bool {
    let ip = IpAddr::V4(destination);
    !internet || is_fenced(ip) || local(ip) || destination == gateway
}

/// A connection no intercept serves: to its destination when the container
/// has the Internet and the destination is public, else closed.
async fn pass_through(
    mut stream: TcpStream,
    original: SocketAddrV4,
    head: Vec<u8>,
    egress: &Egress,
) -> anyhow::Result<()> {
    if refused_destination(egress.internet, egress.gateway, *original.ip(), is_local) {
        let _ = stream.shutdown().await;
        return Ok(());
    }
    let mut upstream = TcpStream::connect(original).await?;
    upstream.write_all(&head).await?;
    tokio::io::copy_bidirectional(&mut stream, &mut upstream).await?;
    Ok(())
}

/// HTTP on an intercepted connection: each request goes to the intercept
/// that matches it now (a replaced `Fetcher` takes the next request).
async fn serve_http<S>(
    io: S,
    node: Arc<dyn Node>,
    source: Ipv4Addr,
    original: SocketAddrV4,
    tls: bool,
) -> anyhow::Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    use hyper::service::service_fn;
    let service = service_fn(move |request: hyper::Request<hyper::body::Incoming>| {
        let node = node.clone();
        async move {
            let answer = intercepted(node, source, original, tls, request).await;
            let response = match answer {
                Ok(response) => response,
                Err(error) => {
                    tracing::warn!(event = "container_intercept_failed", error = %error);
                    let mut response =
                        hyper::Response::new(HeldBody::new(bytes::Bytes::from(error), Vec::new()));
                    *response.status_mut() = hyper::StatusCode::BAD_GATEWAY;
                    response
                }
            };
            Ok::<_, std::convert::Infallible>(response)
        }
    });
    // A request's head must arrive within `HEAD_TIMEOUT` (an idle kept-alive
    // connection too): a slow client holds no share for long.
    hyper::server::conn::http1::Builder::new()
        .timer(hyper_util::rt::TokioTimer::new())
        .header_read_timeout(HEAD_TIMEOUT)
        .serve_connection(
            hyper_util::rt::TokioIo::new(WriteDeadline::new(io, WRITE_TIMEOUT)),
            service,
        )
        .with_upgrades()
        .await?;
    Ok(())
}

async fn intercepted(
    node: Arc<dyn Node>,
    source: Ipv4Addr,
    original: SocketAddrV4,
    tls: bool,
    mut request: hyper::Request<hyper::body::Incoming>,
) -> Result<hyper::Response<HeldBody>, String> {
    // A WebSocket upgrade: the connection is bridged to the `Fetcher`'s
    // socket once it answers 101.
    let websocket = fastwebsockets::upgrade::is_upgrade_request(&request);
    let upgrade = websocket.then(|| hyper::upgrade::on(&mut request));
    let accept_key = request
        .headers()
        .get("sec-websocket-key")
        .and_then(|value| value.to_str().ok())
        .map(|key| {
            use base64::Engine as _;
            use sha1::Digest as _;
            let mut digest = sha1::Sha1::new();
            digest.update(key.as_bytes());
            digest.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
            base64::engine::general_purpose::STANDARD.encode(digest.finalize())
        });
    // Its body is held in memory until the cell answers: a few at a time.
    // (A bridge gives this back at its 101: it holds a connection's share
    // and its own place among the container's bridges instead.)
    let permit = limits().intercept(source).await;
    use base64::Engine as _;
    use http_body_util::BodyExt;
    let egress = node
        .egress(source)
        .ok_or_else(|| "the container is gone".to_string())?;
    let tenant = tenant_of(&egress.scope);
    let host = request
        .headers()
        .get(hyper::header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
        .or_else(|| request.uri().authority().map(|a| a.to_string()));
    let protocol = if tls { Protocol::Https } else { Protocol::Http };
    let mapping = find(
        &egress.mappings,
        IpAddr::V4(*original.ip()),
        original.port(),
        host.as_deref(),
        protocol,
    )
    .ok_or_else(|| "egress mapping disappeared during active tunnel".to_string())?
    .clone();
    // workerd's: an origin-form request is resolved against the Host.
    let scheme = if tls { "https" } else { "http" };
    let url = if request.uri().scheme().is_some() {
        request.uri().to_string()
    } else {
        let authority = host.clone().unwrap_or_else(|| original.to_string());
        format!("{scheme}://{authority}{}", request.uri())
    };
    let method = request.method().to_string();
    let headers: Vec<(String, String)> = request
        .headers()
        .iter()
        .filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_string())))
        .collect();
    // Each part of the body takes its bytes in the node's budget (and its
    // tenant's share of it) as it arrives.
    let mut held: Vec<Box<dyn std::any::Any + Send + Sync>> = vec![Box::new(permit)];
    let mut incoming = request.into_body();
    let mut collected = bytes::BytesMut::new();
    while let Some(frame) = incoming.frame().await {
        let frame = frame.map_err(|error| format!("read the request body: {error}"))?;
        let Ok(data) = frame.into_data() else {
            continue;
        };
        if collected.len() + data.len() > BODY_LIMIT {
            return Err("read the request body: length limit exceeded".to_string());
        }
        held.push(Box::new(limits().body_bytes(&tenant, data.len()).await?));
        collected.extend_from_slice(&data);
    }
    let body = collected.freeze();
    let has_body = !(body.is_empty() && (method == "GET" || method == "HEAD"));
    let wire = WireRequest {
        url,
        method,
        headers,
        body: has_body.then(|| base64::engine::general_purpose::STANDARD.encode(&body)),
    };
    let call = OUTBOUND
        .get()
        .ok_or_else(|| "this node runs no cells to intercept for".to_string())?;
    let token = upgrade.as_ref().map(|_| {
        use rand::RngCore as _;
        let mut rng = crate::asyncrt::rng("container_egress_bridge");
        format!("{:016x}{:016x}", rng.next_u64(), rng.next_u64())
    });
    // Its entry goes when this request ends without a bridge (a client that
    // went away drops it here).
    let from_cell = token.as_ref().map(|token| {
        let (sender, receiver) = tokio::sync::mpsc::channel(BRIDGE_QUEUE);
        (
            BridgeEntry::insert(token.clone(), egress.scope.clone(), sender),
            receiver,
        )
    });
    let answer = call(
        egress.scope.clone(),
        mapping.target.clone(),
        wire,
        token.clone(),
    )
    .await;
    if let (Some(upgrade), Some((entry, from_cell))) = (upgrade, from_cell) {
        match &answer {
            Ok(answer) if answer.status == 101 => {
                // For its whole life: a connection's share (the request's
                // own went with hyper's upgrade) and a place among the
                // container's bridges.
                let refuse = |why: &'static str| {
                    let (scope, token) = (egress.scope.clone(), entry.0.clone());
                    async move {
                        // The cell's side opened: it hears the bridge close.
                        if let Some(call) = OUTBOUND_FRAME.get() {
                            let close =
                                serde_json::json!({ "kind": "close", "code": 1013, "reason": why });
                            let _ = call(scope, token, close).await;
                        }
                        Err(why.to_string())
                    }
                };
                let Some(connection) = limits().connection(source, &tenant) else {
                    return refuse("the container has too many connections").await;
                };
                let Some(bridge_permit) = limits().bridge(source) else {
                    return refuse("the container has too many WebSockets").await;
                };
                let hold = BridgeHold {
                    entry,
                    _connection: connection,
                    _bridge: bridge_permit,
                };
                let scope = egress.scope.clone();
                crate::asyncrt::spawn(bridge(upgrade, scope, hold, from_cell)).detach();
                let mut response =
                    hyper::Response::new(HeldBody::new(bytes::Bytes::new(), Vec::new()));
                *response.status_mut() = hyper::StatusCode::SWITCHING_PROTOCOLS;
                let headers = response.headers_mut();
                headers.insert(
                    hyper::header::UPGRADE,
                    hyper::header::HeaderValue::from_static("websocket"),
                );
                headers.insert(
                    hyper::header::CONNECTION,
                    hyper::header::HeaderValue::from_static("Upgrade"),
                );
                if let Some(accept) = accept_key
                    .as_deref()
                    .and_then(|key| hyper::header::HeaderValue::from_str(key).ok())
                {
                    headers.insert("sec-websocket-accept", accept);
                }
                for (name, value) in &answer.headers {
                    if name.eq_ignore_ascii_case("sec-websocket-protocol") {
                        if let Ok(value) = hyper::header::HeaderValue::from_str(value) {
                            headers.insert("sec-websocket-protocol", value);
                        }
                    }
                }
                return Ok(response);
            }
            _ => drop(entry),
        }
    }
    let answer = answer?;
    let bytes = response_body(&answer.body)?;
    // The response holds the request's share and its own bytes' until it
    // is written (`HeldBody`, under the connection's `WRITE_TIMEOUT`).
    held.push(Box::new(limits().body_bytes(&tenant, bytes.len()).await?));
    let mut response = hyper::Response::new(HeldBody::new(bytes::Bytes::from(bytes), held));
    *response.status_mut() =
        hyper::StatusCode::from_u16(answer.status).unwrap_or(hyper::StatusCode::BAD_GATEWAY);
    for (name, value) in answer.headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "content-length" | "transfer-encoding" | "connection" | "keep-alive"
        ) {
            continue;
        }
        if let (Ok(name), Ok(value)) = (
            hyper::header::HeaderName::from_bytes(name.as_bytes()),
            hyper::header::HeaderValue::from_str(&value),
        ) {
            response.headers_mut().append(name, value);
        }
    }
    Ok(response)
}

/// A stream whose first bytes were already read: they are read again first.
pub struct Rewind<S> {
    prefix: Vec<u8>,
    offset: usize,
    inner: S,
}

impl<S> Rewind<S> {
    pub fn new(prefix: Vec<u8>, inner: S) -> Self {
        Self {
            prefix,
            offset: 0,
            inner,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Rewind<S> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if self.offset < self.prefix.len() {
            let n = (self.prefix.len() - self.offset).min(buf.remaining());
            let start = self.offset;
            buf.put_slice(&self.prefix[start..start + n]);
            self.offset += n;
            return std::task::Poll::Ready(Ok(()));
        }
        std::pin::Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Rewind<S> {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.inner).poll_write(cx, buf)
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

// ---- The resolver ----------------------------------------------------------

/// The question of a DNS query: its name and type, and where it ends.
fn question(query: &[u8]) -> Option<(String, u16, usize)> {
    if query.len() < 12 || u16::from_be_bytes([query[4], query[5]]) != 1 {
        return None;
    }
    let mut at = 12usize;
    let mut labels = Vec::new();
    loop {
        let length = usize::from(*query.get(at)?);
        at += 1;
        if length == 0 {
            break;
        }
        if length > 63 {
            return None;
        }
        labels.push(String::from_utf8_lossy(query.get(at..at + length)?).to_string());
        at += length;
    }
    // The type and the class: a query that stops short of them is no query.
    if at + 4 > query.len() || at - 12 > 255 {
        return None;
    }
    let kind = u16::from_be_bytes([query[at], query[at + 1]]);
    Some((labels.join("."), kind, at + 4))
}

/// An answer for a placeholder name: the gateway for `A`, nothing (but
/// success) for the rest; a container's bridge has no IPv6.
fn placeholder(query: &[u8], end: usize, kind: u16, gateway: Ipv4Addr) -> Vec<u8> {
    // `question` bounds `end`; never trust it here either.
    let end = end.min(query.len()).max(12.min(query.len()));
    if query.len() < 12 {
        return Vec::new();
    }
    let mut reply = Vec::with_capacity(end + 16);
    reply.extend_from_slice(&query[..2]);
    // QR, the query's RD, RA; no error.
    reply.push(0x80 | (query[2] & 0x01));
    reply.push(0x80);
    let answers: u16 = if kind == 1 { 1 } else { 0 };
    reply.extend_from_slice(&[0, 1]);
    reply.extend_from_slice(&answers.to_be_bytes());
    reply.extend_from_slice(&[0, 0, 0, 0]);
    reply.extend_from_slice(&query[12..end]);
    if kind == 1 {
        reply.extend_from_slice(&[0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4]);
        reply.extend_from_slice(&gateway.octets());
    }
    reply
}

async fn dns(node: Arc<dyn Node>, query: &[u8], peer: SocketAddr) -> Option<Vec<u8>> {
    let IpAddr::V4(source) = peer.ip() else {
        return None;
    };
    let (name, kind, end) = question(query)?;
    let egress = egress_of(&node, source).await?;
    let intercepted = resolves(&egress.mappings, &name);
    if !egress.internet {
        // Cloudflare: every other lookup times out.
        return intercepted.then(|| placeholder(query, end, kind, egress.gateway));
    }
    let answer = forward(&node.upstream_dns(), query).await;
    match answer {
        // NOERROR, or a name no intercept answers for.
        Some(reply) if reply.len() > 3 && (reply[3] & 0x0f == 0 || !intercepted) => Some(reply),
        _ if intercepted => Some(placeholder(query, end, kind, egress.gateway)),
        other => other,
    }
}

async fn forward(upstreams: &[SocketAddr], query: &[u8]) -> Option<Vec<u8>> {
    for upstream in upstreams {
        let bind: SocketAddr = if upstream.is_ipv4() {
            (Ipv4Addr::UNSPECIFIED, 0).into()
        } else {
            (Ipv6Addr::UNSPECIFIED, 0).into()
        };
        let Ok(socket) = UdpSocket::bind(bind).await else {
            continue;
        };
        if socket.send_to(query, upstream).await.is_err() {
            continue;
        }
        let mut buffer = vec![0u8; 4096];
        if let Ok(Ok((n, _))) =
            crate::asyncrt::timeout(Duration::from_secs(3), socket.recv_from(&mut buffer)).await
        {
            if n >= 2 && buffer[..2] == query[..2] {
                buffer.truncate(n);
                return Some(buffer);
            }
        }
    }
    None
}

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
mod tests {
    use super::*;

    fn mapping(address: &str, protocol: Protocol) -> Mapping {
        let (destination, port) = parse_target(address, protocol).unwrap();
        Mapping {
            destination,
            port,
            protocol,
            target: Value::Null,
        }
    }

    #[test]
    fn targets_parse_as_workerd_parses_them() {
        let host = |s: &str| Destination::Host(s.to_string());
        assert_eq!(
            parse_target("API.example.com", Protocol::Http).unwrap(),
            (host("api.example.com"), 80)
        );
        assert_eq!(
            parse_target("*.example.com", Protocol::Https).unwrap(),
            (host("*.example.com"), 443)
        );
        assert_eq!(
            parse_target("api.example.com:8443", Protocol::Https).unwrap(),
            (host("api.example.com"), 8443)
        );
        let v4 = |a: [u8; 4], prefix| Destination::Cidr {
            network: IpAddr::V4(Ipv4Addr::from(a)),
            prefix,
        };
        assert_eq!(
            parse_target("15.0.0.1:80", Protocol::Http).unwrap(),
            (v4([15, 0, 0, 1], 32), 80)
        );
        assert_eq!(
            parse_target("203.0.113.0/24", Protocol::Http).unwrap(),
            (v4([203, 0, 113, 0], 24), 80)
        );
        assert_eq!(
            parse_target("10.0.0.0/8:8080", Protocol::Http).unwrap(),
            (v4([10, 0, 0, 0], 8), 8080)
        );
        assert_eq!(
            parse_target("[::1]:8080", Protocol::Http).unwrap(),
            (
                Destination::Cidr {
                    network: "::1".parse().unwrap(),
                    prefix: 128
                },
                8080
            )
        );
        assert_eq!(
            parse_target("fe80::/10", Protocol::Http).unwrap().0,
            Destination::Cidr {
                network: "fe80::".parse().unwrap(),
                prefix: 10
            }
        );
        assert!(parse_target("", Protocol::Http).is_err());
        assert!(parse_target("[::1", Protocol::Http).is_err());
    }

    #[test]
    fn globs_match_as_workerd_matches_them() {
        assert!(glob_matches("*", "anything.example"));
        assert!(glob_matches("*.example.com", "api.example.com"));
        assert!(!glob_matches("*.example.com", "example.com"));
        assert!(glob_matches("cloudflare.*.com", "cloudflare.dev.com"));
        assert!(glob_matches("repo.internal", "repo.internal"));
        assert!(!glob_matches("repo.internal", "repo.internal.evil"));
    }

    #[test]
    fn the_first_registered_match_wins_and_reregistering_replaces() {
        let mut table = Vec::new();
        let mut host = mapping("api.example.com", Protocol::Http);
        host.target = Value::from("host");
        upsert(&mut table, host).unwrap();
        for cidr in ["0.0.0.0/0", "::/0"] {
            let mut all = mapping(cidr, Protocol::Http);
            all.target = Value::from("all");
            upsert(&mut table, all).unwrap();
        }
        let ip: IpAddr = "93.184.216.34".parse().unwrap();
        assert_eq!(
            find(&table, ip, 80, Some("API.example.com:80"), Protocol::Http)
                .unwrap()
                .target,
            "host"
        );
        assert_eq!(
            find(&table, ip, 80, Some("other.example"), Protocol::Http)
                .unwrap()
                .target,
            "all"
        );
        assert!(find(&table, ip, 8080, Some("other.example"), Protocol::Http).is_none());
        assert!(find(&table, ip, 80, Some("api.example.com"), Protocol::Https).is_none());
        let mut again = mapping("api.example.com", Protocol::Http);
        again.target = Value::from("replaced");
        upsert(&mut table, again).unwrap();
        assert_eq!(table.len(), 3);
        assert_eq!(
            find(&table, ip, 80, Some("api.example.com"), Protocol::Http)
                .unwrap()
                .target,
            "replaced"
        );
    }

    #[test]
    fn the_table_holds_128_entries() {
        let mut table = Vec::new();
        for i in 0..64 {
            upsert(
                &mut table,
                mapping(&format!("h{i}.example"), Protocol::Http),
            )
            .unwrap();
        }
        let error = upsert(&mut table, mapping("one-more.example", Protocol::Http)).unwrap_err();
        assert_eq!(
            error,
            "You can't configure more than 128 egress interceptors, consider using a CIDR or filtering ports in the WorkerEntrypoint"
        );
        // An existing target fits again; an address does not.
        upsert(&mut table, mapping("h3.example", Protocol::Http)).unwrap();
        assert!(upsert(&mut table, mapping("10.0.0.1", Protocol::Http)).is_err());
        let mut addresses = Vec::new();
        for i in 0..128 {
            upsert(
                &mut addresses,
                mapping(&format!("10.0.{}.{}", i / 256, i % 256), Protocol::Http),
            )
            .unwrap();
        }
        assert!(upsert(&mut addresses, mapping("10.1.0.0", Protocol::Http)).is_err());
    }

    #[test]
    fn names_resolve_as_cloudflare_resolves_them_offline() {
        let table = vec![
            mapping("repo.internal", Protocol::Http),
            mapping("10.0.0.0/8", Protocol::Http),
        ];
        assert!(resolves(&table, "repo.internal"));
        assert!(resolves(&table, "REPO.internal."));
        assert!(!resolves(&table, "example.com"));
        let all = vec![mapping("0.0.0.0/0", Protocol::Http)];
        assert!(resolves(&all, "does-not-exist.example"));
    }

    #[test]
    fn a_connection_is_classified_by_its_first_bytes() {
        let Some(Kind::Http(Some(host))) =
            classify(b"GET /x HTTP/1.1\r\nHost: repo.internal\r\n\r\n")
        else {
            panic!("not HTTP");
        };
        assert_eq!(host, "repo.internal");
        assert!(classify(b"GET /x HTTP/1.1\r\nHost: re").is_none());
        assert!(matches!(
            classify(b"SSH-2.0-OpenSSH\r\n\r\n"),
            Some(Kind::Other)
        ));
    }

    #[test]
    fn no_dns_packet_panics() {
        // A query for repo.internal, type A, class IN; then every
        // truncation of it, and noise, through both halves of the resolver.
        let mut query = vec![0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0];
        for label in ["repo", "internal"] {
            query.push(label.len() as u8);
            query.extend_from_slice(label.as_bytes());
        }
        query.extend_from_slice(&[0, 0, 1, 0, 1]);
        let gateway = Ipv4Addr::new(172, 30, 0, 1);
        for end in 0..=query.len() {
            let cut = &query[..end];
            if let Some((_, kind, at)) = question(cut) {
                assert!(at <= cut.len(), "question() named an end past the packet");
                let _ = placeholder(cut, at, kind, gateway);
            }
            let _ = placeholder(cut, end + 8, 1, gateway);
        }
        // The class missing: refused, where it once answered past the packet.
        assert!(question(&query[..query.len() - 2]).is_none());
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        for _ in 0..20_000 {
            let length = (seed % 64) as usize;
            let mut packet = Vec::with_capacity(length);
            for _ in 0..length {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                packet.push(seed as u8);
            }
            if packet.len() >= 6 {
                packet[4] = 0;
                packet[5] = 1;
            }
            if let Some((_, kind, at)) = question(&packet) {
                let _ = placeholder(&packet, at, kind, gateway);
            }
        }
    }

    struct NoNode;
    impl Node for NoNode {
        fn egress(&self, _: Ipv4Addr) -> Option<Egress> {
            None
        }
        fn upstream_dns(&self) -> Vec<SocketAddr> {
            Vec::new()
        }
    }

    #[tokio::test]
    async fn a_slow_request_head_is_cut_off() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let original = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 80);
            serve_http(
                stream,
                Arc::new(NoNode),
                Ipv4Addr::LOCALHOST,
                original,
                false,
            )
            .await
        });
        let mut client = TcpStream::connect(address).await.unwrap();
        // Half a request head, then nothing: a slow-loris client.
        client.write_all(b"GET / HTTP/1.1\r\nHo").await.unwrap();
        let started = tokio::time::Instant::now();
        let mut buffer = Vec::new();
        let read = tokio::time::timeout(HEAD_TIMEOUT * 3, client.read_to_end(&mut buffer)).await;
        assert!(
            read.is_ok(),
            "the node kept a slow head open past {HEAD_TIMEOUT:?}"
        );
        assert!(started.elapsed() >= HEAD_TIMEOUT);
        let _ = server.await;
    }

    #[test]
    fn the_hosts_own_addresses_are_local() {
        assert!(is_local("127.0.0.1".parse().unwrap()));
        assert!(!is_local("93.184.216.34".parse().unwrap()));
    }

    #[test]
    fn a_public_address_of_the_node_is_refused_like_a_fenced_one() {
        // A node with a public address on an interface: no fence range
        // covers it, only the node's own address list does.
        let node = Ipv4Addr::new(93, 184, 216, 34);
        let gateway = Ipv4Addr::new(172, 30, 0, 1);
        let mine = |ip: IpAddr| ip == IpAddr::V4(node);
        assert!(!is_fenced(IpAddr::V4(node)));
        assert!(refused_destination(true, gateway, node, mine));
        assert!(!refused_destination(
            true,
            gateway,
            Ipv4Addr::new(1, 1, 1, 1),
            mine
        ));
        assert!(refused_destination(true, gateway, gateway, mine));
        assert!(refused_destination(
            false,
            gateway,
            Ipv4Addr::new(1, 1, 1, 1),
            mine
        ));
    }

    #[test]
    fn a_container_has_its_share_of_connections_and_queries() {
        let ip = Ipv4Addr::new(10, 99, 0, 7);
        let held: Vec<_> = (0..CONNECTIONS_PER_CONTAINER)
            .map(|_| limits().connection(ip, "t-one").expect("within the share"))
            .collect();
        assert!(
            limits().connection(ip, "t-one").is_none(),
            "one past the share"
        );
        assert!(
            limits()
                .connection(Ipv4Addr::new(10, 99, 0, 8), "t-one")
                .is_some(),
            "another container's share"
        );
        drop(held);
        assert!(
            limits().connection(ip, "t-one").is_some(),
            "freed when they close"
        );
        let other = Ipv4Addr::new(10, 99, 0, 9);
        let answered = (0..DNS_PER_CONTAINER_PER_SECOND + 50)
            .filter(|_| limits().dns(other, "t-one").is_some())
            .count();
        assert!(answered as u32 <= DNS_PER_CONTAINER_PER_SECOND);
    }

    #[test]
    fn a_placeholder_answer_names_the_gateway() {
        // A query for repo.internal, type A.
        let mut query = vec![0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0];
        for label in ["repo", "internal"] {
            query.push(label.len() as u8);
            query.extend_from_slice(label.as_bytes());
        }
        query.extend_from_slice(&[0, 0, 1, 0, 1]);
        let (name, kind, end) = question(&query).unwrap();
        assert_eq!(
            (name.as_str(), kind, end),
            ("repo.internal", 1, query.len())
        );
        let reply = placeholder(&query, end, kind, Ipv4Addr::new(172, 30, 0, 1));
        assert_eq!(&reply[..2], &[0x12, 0x34]);
        assert_eq!(u16::from_be_bytes([reply[6], reply[7]]), 1);
        assert_eq!(&reply[reply.len() - 4..], &[172, 30, 0, 1]);
    }

    /// A client WebSocket that writes raw frames, and the bridge's reader of it.
    async fn frames_to_reader() -> (
        tokio::io::DuplexStream,
        fastwebsockets::WebSocketRead<tokio::io::ReadHalf<tokio::io::DuplexStream>>,
    ) {
        let (client, server) = tokio::io::duplex(1 << 20);
        let mut socket =
            fastwebsockets::WebSocket::after_handshake(server, fastwebsockets::Role::Server);
        socket.set_auto_pong(false);
        socket.set_auto_close(false);
        socket.set_max_message_size(BRIDGE_MESSAGE_LIMIT + 1);
        let (reader, _writer) = socket.split(tokio::io::split);
        (client, reader)
    }

    /// A masked client frame (`fin`, `opcode`) carrying `len` bytes.
    fn client_frame(fin: bool, opcode: u8, len: usize) -> Vec<u8> {
        let mut frame = vec![(if fin { 0x80 } else { 0 }) | opcode];
        if len < 126 {
            frame.push(0x80 | len as u8);
        } else if len < 65536 {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }
        frame.extend_from_slice(&[0, 0, 0, 0]);
        frame.resize(frame.len() + len, b'x');
        frame
    }

    #[tokio::test]
    async fn a_message_of_many_fragments_is_held_to_the_limit() {
        let (mut client, mut reader) = frames_to_reader().await;
        let limit = 64 << 10;
        tokio::spawn(async move {
            // 100 fragments of 1 KiB, then 40 KiB more: each frame small, the message not.
            let mut bytes = client_frame(false, 0x1, 1024);
            for _ in 0..99 {
                bytes.extend(client_frame(false, 0x0, 1024));
            }
            bytes.extend(client_frame(true, 0x0, 40 << 10));
            let _ = client.write_all(&bytes).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        assert_eq!(
            read_message(&mut reader, limit).await.unwrap_err(),
            BridgeReadError::TooLarge
        );

        let (mut client, mut reader) = frames_to_reader().await;
        tokio::spawn(async move {
            let mut bytes = client_frame(false, 0x2, 1000);
            bytes.extend(client_frame(true, 0x0, 1000));
            let _ = client.write_all(&bytes).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        let (opcode, payload) = read_message(&mut reader, limit).await.unwrap();
        assert_eq!(opcode, fastwebsockets::OpCode::Binary);
        assert_eq!(payload.len(), 2000);
    }

    #[tokio::test]
    async fn one_frame_past_cloudflares_limit_is_too_large() {
        let (mut client, mut reader) = frames_to_reader().await;
        tokio::spawn(async move {
            let _ = client
                .write_all(&client_frame(true, 0x2, BRIDGE_MESSAGE_LIMIT + 1))
                .await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        assert_eq!(
            read_message(&mut reader, BRIDGE_MESSAGE_LIMIT)
                .await
                .unwrap_err(),
            BridgeReadError::TooLarge
        );
        assert_eq!(BRIDGE_MESSAGE_LIMIT, 32 << 20, "Cloudflare's: 32 MiB");
    }

    #[test]
    fn a_close_code_is_one_cloudflare_takes() {
        assert_eq!(close_code(Some(4000)), 4000);
        assert_eq!(close_code(Some(1000)), 1000);
        assert_eq!(
            close_code(Some(65536 + 1000)),
            1000,
            "not truncated to 1000 by chance"
        );
        assert_eq!(close_code(Some(70_000)), 1000);
        assert_eq!(close_code(Some(999)), 1000);
        assert_eq!(close_code(None), 1000);
    }

    #[tokio::test]
    async fn a_bridge_entry_goes_with_its_request() {
        let (sender, _receiver) = tokio::sync::mpsc::channel(BRIDGE_QUEUE);
        let entry = BridgeEntry::insert("t-drop".into(), "cell:a$e$x".into(), sender);
        assert!(bridges().lock().unwrap().contains_key("t-drop"));
        // The request's future dropped (its client went away) drops the entry.
        let request = async move {
            let _entry = entry;
            std::future::pending::<()>().await;
        };
        let task = tokio::spawn(request);
        tokio::task::yield_now().await;
        task.abort();
        let _ = task.await;
        assert!(!bridges().lock().unwrap().contains_key("t-drop"));
    }

    #[tokio::test]
    async fn a_cells_frames_wait_for_a_container_that_reads() {
        let wait = Duration::from_millis(100);
        let (sender, mut receiver) = tokio::sync::mpsc::channel(BRIDGE_QUEUE);
        let _entry = BridgeEntry::insert("t-queue".into(), "cell:a$e$x".into(), sender);
        let frame = serde_json::json!({ "kind": "text", "data": "x" });
        for _ in 0..BRIDGE_QUEUE {
            deliver_within("cell:a$e$x", "t-queue", &frame, wait)
                .await
                .unwrap();
        }
        // Full: the next waits, then fails rather than queue without bound.
        let error = deliver_within("cell:a$e$x", "t-queue", &frame, wait)
            .await
            .unwrap_err();
        assert!(error.contains("not reading"), "{error}");
        receiver.recv().await.unwrap();
        deliver_within("cell:a$e$x", "t-queue", &frame, wait)
            .await
            .unwrap();
        assert!(
            deliver_within("cell:b$e$x", "t-queue", &frame, wait)
                .await
                .is_err(),
            "another cell's"
        );
        let big =
            serde_json::json!({ "kind": "text", "data": "x".repeat(BRIDGE_MESSAGE_LIMIT + 1) });
        assert_eq!(
            deliver_within("cell:a$e$x", "t-queue", &big, wait)
                .await
                .unwrap_err(),
            "Message is too large"
        );
    }

    #[test]
    fn a_tenant_has_its_share_of_the_nodes_connections() {
        let share = CONNECTIONS_PER_NODE / TENANT_SHARE_DIVISOR;
        // One tenant, many containers: its share, then nothing more.
        let held: Vec<_> = (0..share)
            .map(|n| {
                let ip = Ipv4Addr::new(10, 98, (n / CONNECTIONS_PER_CONTAINER) as u8, 2);
                limits()
                    .connection(ip, "t-greedy")
                    .expect("within its share")
            })
            .collect();
        assert!(limits()
            .connection(Ipv4Addr::new(10, 98, 200, 2), "t-greedy")
            .is_none());
        assert!(limits()
            .connection(Ipv4Addr::new(10, 98, 201, 2), "t-other")
            .is_some());
        drop(held);
        assert!(limits()
            .dns(Ipv4Addr::new(10, 98, 202, 2), "t-greedy")
            .is_some());
    }

    #[tokio::test]
    async fn a_tenant_has_its_share_of_the_nodes_body_bytes() {
        let share = NODE_BODY_BYTES / TENANT_SHARE_DIVISOR;
        let held = limits().body_bytes("t-bytes", share).await.unwrap();
        let more = tokio::time::timeout(
            Duration::from_millis(200),
            limits().body_bytes("t-bytes", 1),
        )
        .await;
        assert!(more.is_err(), "past its share, a body waits");
        limits().body_bytes("t-bytes-other", 1 << 20).await.unwrap();
        drop(held);
        limits().body_bytes("t-bytes", 1).await.unwrap();
    }

    #[tokio::test]
    async fn a_response_holds_its_share_until_it_is_taken() {
        use http_body_util::BodyExt;
        let semaphore = Arc::new(tokio::sync::Semaphore::new(1));
        let permit = semaphore.clone().try_acquire_owned().unwrap();
        let mut body = HeldBody::new(
            bytes::Bytes::from(vec![7u8; 200 << 10]),
            vec![Box::new(permit)],
        );
        let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
        assert_eq!(first.len(), 64 << 10, "a part at a time");
        assert_eq!(semaphore.available_permits(), 0, "held while parts remain");
        while body.frame().await.is_some() {}
        assert_eq!(
            semaphore.available_permits(),
            1,
            "given back once all is taken"
        );
    }

    #[tokio::test]
    async fn a_peer_that_reads_nothing_loses_the_connection() {
        let (client, _server) = tokio::io::duplex(1024);
        let mut writer = WriteDeadline::new(client, Duration::from_millis(100));
        let written = writer.write_all(&vec![0u8; 1 << 20]).await;
        assert_eq!(written.unwrap_err().kind(), std::io::ErrorKind::TimedOut);
    }

    #[tokio::test]
    async fn a_container_has_eight_intercepts_in_flight() {
        let ip = Ipv4Addr::new(10, 97, 0, 2);
        let mut held = Vec::new();
        for _ in 0..INTERCEPTS_PER_CONTAINER {
            held.push(limits().intercept(ip).await);
        }
        let ninth = tokio::time::timeout(Duration::from_millis(100), limits().intercept(ip)).await;
        assert!(ninth.is_err(), "the ninth waits");
        drop(held.pop());
        let _admitted = tokio::time::timeout(Duration::from_secs(1), limits().intercept(ip))
            .await
            .expect("one freed, one admitted");
    }

    #[test]
    fn a_response_body_is_held_to_the_limit() {
        use base64::Engine as _;
        let small = base64::engine::general_purpose::STANDARD.encode(b"hello");
        assert_eq!(response_body(&small).unwrap(), b"hello");
        let over = "A".repeat((BODY_LIMIT + 3) / 3 * 4 + 8);
        assert!(response_body(&over).is_err());
    }
}
