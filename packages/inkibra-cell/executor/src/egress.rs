//! Where code on a node may send, and the way out for a Worker's app
//! process (docs/environments.md, "Outbound").
//!
//! Two rules, applied to everything a deployment's code sends (a cell's
//! mediated `fetch` and sockets, an app process's requests):
//!
//! 1. **The release says where** (`outbound`: hosts, `any` or `none`), and
//!    the environment may narrow it (its effects switch).
//! 2. **The node's own network is not "anywhere".** A name is resolved
//!    here, and the address it resolves to decides: a loopback, private or
//!    carrier-grade address is reachable only when the release names that
//!    host itself (`db.internal:5432`, `10.0.0.5:9000`), never under `any`
//!    or a wildcard; a link-local address (a cloud's metadata server) is
//!    never reachable. The connection is made to the address that was
//!    checked, so a name cannot answer differently the second time.
//!
//! An app process has no network of its own. Its requests reach this
//! module's proxy on a socket in its sandbox: `CONNECT host:port` for TLS
//! and raw connections (the bytes pass through untouched), and plain HTTP
//! requests in the proxy form, each checked against the two rules.

use crate::host::Host;
use crate::manifest::split_address;
use bytes::Bytes;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::{TcpStream, UnixListener};

/// What an address is to a node.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Reach {
    /// The internet.
    Public,
    /// This machine or its private network: only for a host the release names itself.
    Private,
    /// Link-local and the like (a cloud's metadata server): never.
    Never,
}

fn v4(ip: Ipv4Addr) -> Reach {
    let [a, b, ..] = ip.octets();
    if ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_unspecified()
        || ip == Ipv4Addr::new(100, 100, 100, 200)
    {
        Reach::Never
    } else if ip.is_loopback()
        || ip.is_private()
        || a == 0
        || (a == 100 && (64..128).contains(&b))
        || (a == 192 && b == 0)
        || (a == 198 && (b == 18 || b == 19))
        || a >= 240
    {
        Reach::Private
    } else {
        Reach::Public
    }
}

pub fn reach(ip: IpAddr) -> Reach {
    match ip {
        IpAddr::V4(ip) => v4(ip),
        IpAddr::V6(ip) => {
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return v4(mapped);
            }
            let first = ip.segments()[0];
            if ip.is_unspecified()
                || ip.is_multicast()
                || (first & 0xffc0) == 0xfe80
                || ip == Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254)
            {
                Reach::Never
            } else if ip.is_loopback() || (first & 0xfe00) == 0xfc00 {
                Reach::Private
            } else {
                Reach::Public
            }
        }
    }
}

/// Names that are a cloud's metadata server whatever they resolve to.
const METADATA_NAMES: &[&str] = &[
    "metadata.google.internal",
    "metadata",
    "instance-data",
    "metadata.azure.internal",
];

/// The address to connect to for `host:port`, checked by rule 2.
/// `named`: the release named this host itself (not `any`, not a wildcard).
pub async fn destination(host: &str, port: u16, named: bool) -> Result<SocketAddr, String> {
    let name = host.trim_end_matches('.').to_ascii_lowercase();
    if METADATA_NAMES.contains(&name.as_str()) {
        return Err(format!(
            "{host} is a metadata server, which nothing on a node may reach"
        ));
    }
    let addresses: Vec<SocketAddr> = match name.parse::<IpAddr>() {
        Ok(ip) => vec![SocketAddr::new(ip, port)],
        Err(_) => tokio::time::timeout(
            Duration::from_secs(10),
            tokio::net::lookup_host((name.as_str(), port)),
        )
        .await
        .map_err(|_| format!("resolving {host} timed out"))?
        .map_err(|error| format!("resolving {host}: {error}"))?
        .collect(),
    };
    let mut refused = None;
    for address in addresses {
        match reach(address.ip()) {
            Reach::Public => return Ok(address),
            Reach::Private if named => return Ok(address),
            Reach::Private => {
                refused.get_or_insert(format!(
                    "{host} is on this node's own network ({}): a release reaches a private address only by naming the host itself in `outbound` ({host}:{port}), not under `any` or a wildcard",
                    address.ip()
                ));
            }
            Reach::Never => {
                refused = Some(format!(
                    "{host} is a link-local address ({}), which nothing on a node may reach",
                    address.ip()
                ));
            }
        }
    }
    Err(refused.unwrap_or_else(|| format!("{host} has no address")))
}

type Body = BoxBody<Bytes, hyper::Error>;

fn answer(status: StatusCode, message: String) -> Response<Body> {
    let mut response = Response::new(
        Full::new(Bytes::from(message.clone()))
            .map_err(|never| match never {})
            .boxed(),
    );
    *response.status_mut() = status;
    response.headers_mut().insert(
        "content-type",
        hyper::header::HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    // The app's `fetch` reads this to say why (a refused CONNECT has no body it can see).
    if let Ok(value) = hyper::header::HeaderValue::from_str(&message.replace(['\r', '\n'], " ")) {
        response.headers_mut().insert(REFUSED_HEADER, value);
    }
    response
}

/// On the proxy's own answers: why a request was not sent.
pub const REFUSED_HEADER: &str = "x-cell-outbound-refused";
/// A request to this host asks the proxy whether `?to=host:port` may be reached (an app's `fetch` asks after a failure).
pub const ASK_HOST: &str = "outbound.cell.internal";

/// The checked address for an app process's request to `authority`, or why not.
async fn admit(host: &Arc<Host>, authority: &str, default_port: u16) -> Result<SocketAddr, String> {
    let (name, port) = split_address(authority);
    let port = port.unwrap_or(default_port);
    let named = host
        .check_app_outbound(&format!("{name}:{port}"))
        .map_err(|error| error.message)?;
    destination(&name, port, named).await
}

/// A query value as it was before it was escaped (`%3A` is `:`).
fn unescaped(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let hex = |byte: u8| (byte as char).to_digit(16);
        if bytes[at] == b'%' && at + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex(bytes[at + 1]), hex(bytes[at + 2])) {
                out.push((high * 16 + low) as u8);
                at += 3;
                continue;
            }
        }
        out.push(bytes[at]);
        at += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The sockets one app process was given for its destinations (`?open=`).
pub struct Outlets {
    /// The directory the process sees as `/run/cell`.
    dir: std::path::PathBuf,
    made: std::sync::Mutex<std::collections::HashMap<String, String>>,
}

/// A process has at most this many destinations open as sockets of their own.
const MAX_OUTLETS: usize = 256;

impl Outlets {
    /// A socket in the process's sandbox that leads to `authority` and
    /// nowhere else, for the sockets its runtime opens itself (`node:net`,
    /// `node:tls`, `Bun.connect`): each connection to it is checked as a
    /// CONNECT is, connected to the address that was checked, and carried.
    /// The bytes, and any TLS, are the process's.
    async fn open(self: &Arc<Self>, host: &Arc<Host>, authority: &str) -> Result<String, String> {
        admit(host, authority, 443).await?;
        let mut made = self.made.lock().unwrap();
        if let Some(path) = made.get(authority) {
            return Ok(path.clone());
        }
        if made.len() >= MAX_OUTLETS {
            return Err(format!(
                "this process already has {MAX_OUTLETS} destinations open"
            ));
        }
        let name = format!("to-{}.sock", made.len());
        let file = self.dir.join(&name);
        let listener = crate::ns::bind_unix(&file)
            .map_err(|error| format!("a socket for {authority}: {error}"))?;
        let inside = format!("/run/cell/{name}");
        made.insert(authority.to_string(), inside.clone());
        let (host, authority) = (host.clone(), authority.to_string());
        tokio::spawn(async move {
            loop {
                // (The process's directory goes when the process does.)
                let accepted = tokio::select! {
                    accepted = listener.accept() => accepted,
                    () = tokio::time::sleep(Duration::from_secs(30)) => {
                        if file.exists() { continue } else { return }
                    }
                };
                let Ok((mut client, _)) = accepted else {
                    return;
                };
                let (host, authority) = (host.clone(), authority.clone());
                tokio::spawn(async move {
                    // Checked again for each connection: an environment's switch may have changed since.
                    let Ok(address) = admit(&host, &authority, 443).await else {
                        return;
                    };
                    let Ok(Ok(mut upstream)) =
                        tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(address))
                            .await
                    else {
                        return;
                    };
                    let _ = upstream.set_nodelay(true);
                    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
                });
            }
        });
        Ok(inside)
    }

    /// A socket in the process's sandbox that leads to one of the node's
    /// services (`ai`: a WebSocket run of the fleet's AI), for `connect()`
    /// with `node`: each connection to it is the node's connection to the
    /// service. Nothing leaves the node.
    async fn open_node(
        self: &Arc<Self>,
        host: &Arc<Host>,
        service: &str,
    ) -> Result<String, String> {
        // (Refused now, rather than at each connection, where the node provides no such service.)
        drop(
            host.connect_node(service)
                .await
                .map_err(|error| error.message)?,
        );
        let key = format!("node:{service}");
        let mut made = self.made.lock().unwrap();
        if let Some(path) = made.get(&key) {
            return Ok(path.clone());
        }
        if made.len() >= MAX_OUTLETS {
            return Err(format!(
                "this process already has {MAX_OUTLETS} destinations open"
            ));
        }
        let name = format!("to-{}.sock", made.len());
        let file = self.dir.join(&name);
        let listener = crate::ns::bind_unix(&file)
            .map_err(|error| format!("a socket for the node's {service}: {error}"))?;
        let inside = format!("/run/cell/{name}");
        made.insert(key, inside.clone());
        let (host, service) = (host.clone(), service.to_string());
        tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    accepted = listener.accept() => accepted,
                    () = tokio::time::sleep(Duration::from_secs(30)) => {
                        if file.exists() { continue } else { return }
                    }
                };
                let Ok((mut client, _)) = accepted else {
                    return;
                };
                let (host, service) = (host.clone(), service.clone());
                tokio::spawn(async move {
                    let Ok(mut upstream) = host.connect_node(&service).await else {
                        return;
                    };
                    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
                });
            }
        });
        Ok(inside)
    }
}

async fn serve_one(
    host: Arc<Host>,
    outlets: Arc<Outlets>,
    mut request: Request<Incoming>,
) -> Result<Response<Body>, hyper::Error> {
    if request.method() == Method::CONNECT {
        let authority = request
            .uri()
            .authority()
            .map(|a| a.as_str().to_string())
            .unwrap_or_default();
        let address = match admit(&host, &authority, 443).await {
            Ok(address) => address,
            Err(why) => return Ok(answer(StatusCode::FORBIDDEN, why)),
        };
        let upstream = match tokio::time::timeout(
            Duration::from_secs(10),
            TcpStream::connect(address),
        )
        .await
        {
            Ok(Ok(stream)) => stream,
            Ok(Err(error)) => {
                return Ok(answer(
                    StatusCode::BAD_GATEWAY,
                    format!("connect {authority}: {error}"),
                ))
            }
            Err(_) => {
                return Ok(answer(
                    StatusCode::GATEWAY_TIMEOUT,
                    format!("connect {authority}: timed out"),
                ))
            }
        };
        let _ = upstream.set_nodelay(true);
        let upgrade = hyper::upgrade::on(&mut request);
        tokio::spawn(async move {
            if let Ok(client) = upgrade.await {
                let mut client = TokioIo::new(client);
                let mut upstream = upstream;
                let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
            }
        });
        return Ok(Response::new(
            http_body_util::Empty::new()
                .map_err(|never| match never {})
                .boxed(),
        ));
    }
    // A plain HTTP request in the proxy's form: `GET http://host/path`.
    let uri = request.uri().clone();
    let Some(authority) = uri.authority().map(|a| a.as_str().to_string()) else {
        return Ok(answer(
            StatusCode::BAD_REQUEST,
            "an outbound request names its host (the proxy form)".into(),
        ));
    };
    if uri.scheme_str() != Some("http") {
        return Ok(answer(
            StatusCode::BAD_REQUEST,
            "only http:// requests come in the proxy form; https:// is a CONNECT".into(),
        ));
    }
    if uri.host() == Some(ASK_HOST) {
        let open = uri
            .query()
            .and_then(|query| query.split('&').find_map(|pair| pair.strip_prefix("open=")))
            .map(unescaped);
        let node = uri
            .query()
            .and_then(|query| query.split('&').find_map(|pair| pair.strip_prefix("node=")))
            .map(unescaped);
        if let Some(service) = node {
            return Ok(match outlets.open_node(&host, &service).await {
                Ok(path) => {
                    let mut response = answer(StatusCode::OK, path);
                    response.headers_mut().remove(REFUSED_HEADER);
                    response
                }
                Err(why) => answer(StatusCode::FORBIDDEN, why),
            });
        }
        if let Some(open) = open {
            return Ok(match outlets.open(&host, &open).await {
                Ok(path) => {
                    let mut response = answer(StatusCode::OK, path);
                    response.headers_mut().remove(REFUSED_HEADER);
                    response
                }
                Err(why) => answer(StatusCode::FORBIDDEN, why),
            });
        }
        let to = unescaped(
            uri.query()
                .and_then(|query| query.split('&').find_map(|pair| pair.strip_prefix("to=")))
                .unwrap_or_default(),
        );
        return Ok(match admit(&host, &to, 443).await {
            Ok(_) => answer(StatusCode::OK, String::new()),
            Err(why) => answer(StatusCode::FORBIDDEN, why),
        });
    }
    let address = match admit(&host, &authority, 80).await {
        Ok(address) => address,
        Err(why) => return Ok(answer(StatusCode::FORBIDDEN, why)),
    };
    let stream =
        match tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(address)).await {
            Ok(Ok(stream)) => stream,
            Ok(Err(error)) => {
                return Ok(answer(
                    StatusCode::BAD_GATEWAY,
                    format!("connect {authority}: {error}"),
                ))
            }
            Err(_) => {
                return Ok(answer(
                    StatusCode::GATEWAY_TIMEOUT,
                    format!("connect {authority}: timed out"),
                ))
            }
        };
    let _ = stream.set_nodelay(true);
    let (mut sender, connection) =
        match hyper::client::conn::http1::handshake(TokioIo::new(stream)).await {
            Ok(pair) => pair,
            Err(error) => {
                return Ok(answer(
                    StatusCode::BAD_GATEWAY,
                    format!("{authority}: {error}"),
                ))
            }
        };
    tokio::spawn(connection);
    let (mut parts, body) = request.into_parts();
    // The origin's form: the path, and the host in its header.
    parts.uri = uri.path_and_query().map_or_else(
        || "/".parse().expect("a path"),
        |path| path.as_str().parse().expect("a path"),
    );
    for name in ["proxy-connection", "proxy-authorization"] {
        parts.headers.remove(name);
    }
    if let Ok(value) = hyper::header::HeaderValue::from_str(&authority) {
        parts.headers.insert(hyper::header::HOST, value);
    }
    let response = sender
        .send_request(Request::from_parts(parts, body.boxed()))
        .await?;
    let (parts, body) = response.into_parts();
    Ok(Response::from_parts(parts, body.boxed()))
}

/// The proxy for one app process, on `listener` (a socket in its sandbox).
pub async fn serve(host: Arc<Host>, listener: UnixListener, dir: std::path::PathBuf) {
    let outlets = Arc::new(Outlets {
        dir,
        made: std::sync::Mutex::new(std::collections::HashMap::new()),
    });
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            return;
        };
        let (host, outlets) = (host.clone(), outlets.clone());
        tokio::spawn(async move {
            let service =
                service_fn(move |request| serve_one(host.clone(), outlets.clone(), request));
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .with_upgrades()
                .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        let of = |text: &str| reach(text.parse().unwrap());
        for public in [
            "8.8.8.8",
            "1.1.1.1",
            "172.15.0.1",
            "172.32.0.1",
            "100.63.0.1",
            "100.128.0.1",
            "2606:4700::1111",
        ] {
            assert_eq!(of(public), Reach::Public, "{public}");
        }
        for private in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "100.64.0.1",
            "0.1.2.3",
            "::1",
            "fc00::1",
            "fd12::1",
            "::ffff:10.0.0.1",
            "::ffff:127.0.0.1",
        ] {
            assert_eq!(of(private), Reach::Private, "{private}");
        }
        for never in [
            "169.254.169.254",
            "169.254.0.1",
            "255.255.255.255",
            "224.0.0.1",
            "0.0.0.0",
            "100.100.100.200",
            "fe80::1",
            "fd00:ec2::254",
            "ff02::1",
            "::",
            "::ffff:169.254.169.254",
        ] {
            assert_eq!(of(never), Reach::Never, "{never}");
        }
    }

    #[tokio::test]
    async fn destinations() {
        assert!(destination("127.0.0.1", 9000, true).await.is_ok());
        assert!(destination("127.0.0.1", 9000, false)
            .await
            .unwrap_err()
            .contains("naming the host itself"));
        assert!(destination("localhost", 9000, false).await.is_err());
        assert!(destination("localhost", 9000, true).await.is_ok());
        // Named or not, a metadata server is out of reach.
        assert!(destination("169.254.169.254", 80, true)
            .await
            .unwrap_err()
            .contains("link-local"));
        assert!(destination("metadata.google.internal", 80, true)
            .await
            .unwrap_err()
            .contains("metadata server"));
        assert!(destination("Metadata.Google.Internal.", 80, true)
            .await
            .is_err());
        assert_eq!(
            destination("8.8.8.8", 53, false).await.unwrap().to_string(),
            "8.8.8.8:53"
        );
        assert_eq!(unescaped("localhost%3A5432"), "localhost:5432");
        assert_eq!(unescaped("%5B%3A%3A1%5D%3A80"), "[::1]:80");
        assert_eq!(unescaped("plain:1%"), "plain:1%");
    }
}
