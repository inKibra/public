//! The host-pooled database (spike 11, `database()`): a Bun-native driver in
//! a cell (Bun's own `SQL`) connects to the host's local socket for its
//! process; the host holds the database's credentials and a pool of server
//! connections, and passes the cell's bytes on only after the output gate
//! releases them.
//!
//! - **Identity.** The cell's startup message names a token the host issued
//!   it at activation (as the user); the host maps it to the cell's executor
//!   and the database its namespace grants, and answers the startup itself
//!   (no password is asked: the token is the credential, and the socket is
//!   only inside the cell's sandbox).
//! - **Pooling.** Server connections are opened, authenticated (SCRAM-SHA-256,
//!   MD5 or cleartext) and kept per database, up to `pool` for the node.
//!   Pooling is per transaction: a cell's session takes a server connection
//!   when it sends and returns it once the server is idle again
//!   (`ReadyForQuery 'I'`, nothing outstanding). Bun's `SQL` uses
//!   unnamed statements (`prepare: false`, which `database().options()`
//!   sets), so nothing of its session outlives a transaction on the
//!   connection; a driver's named statements are followed from one
//!   connection to the next (`Statements`). An idle connection is closed after 30 s without use,
//!   by a sweep every `SWEEP_EVERY` (`Pool::sweep`): a pool nobody uses
//!   again must not keep its connections, since every environment on a node
//!   has pools and the node's address has few ports for one server. Session state (`SET`, `LISTEN`, advisory locks held across
//!   transactions) is not available. Spike 11's first version pooled per
//!   session, and 20 cells queued for 8 connections (writes p50 2 s).
//! - **TLS.** The connection to the server is encrypted as the URL's
//!   `sslmode` says: `disable`; `prefer` and `require` (encrypted, the
//!   certificate not checked, as libpq means them; `prefer` falls back to
//!   plain when the server has no TLS); `verify-ca` and `verify-full` (the
//!   certificate checked against the public roots, or the PEM file
//!   `sslrootcert` names, and against the host's name). A URL that does not
//!   say gets `verify-full`, or `disable` for a host on this machine.
//! - **Gating.** Before each chunk the cell sends goes to the database, the
//!   host asks the executor for its write position (taken after the chunk
//!   arrived, so it covers every write the cell made before sending it) and
//!   waits for the output gate, exactly as for a socket write. A fenced cell
//!   sends nothing more; fencing closes its sessions, and the database rolls
//!   back whatever transaction they had open.
//! - **Reading** is not gated: replies go straight back.

use crate::host::{Executor, Host};
use crate::manifest::DatabaseEntry;
use anyhow::{bail, Context, Result};
use base64::Engine;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpStream, UnixListener, UnixStream};
use tokio::sync::Semaphore;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// A parsed `postgres://user:password@host:port/database` URL.
#[derive(Clone, Debug)]
pub struct Target {
    pub user: String,
    pub password: String,
    pub address: String,
    pub database: String,
    pub tls: Tls,
    /// A PEM file of the roots to trust in place of the public ones.
    pub root_cert: Option<String>,
}

/// How the connection to the server is protected (the URL's `sslmode`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tls {
    Disable,
    /// Encrypted if the server can; the certificate is not checked.
    Prefer,
    /// Encrypted; the certificate is not checked.
    Require,
    /// Encrypted, to a server whose certificate names the host.
    Verify,
}

/// The host of `host:port` (an IPv6 literal in brackets).
fn host_of(address: &str) -> &str {
    match address.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or(rest),
        None => address.rsplit_once(':').map_or(address, |(host, _)| host),
    }
}

fn is_local(host: &str) -> bool {
    host == "localhost"
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&text[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_url(url: &str) -> Result<Target> {
    let rest = url
        .strip_prefix("postgres://")
        .or_else(|| url.strip_prefix("postgresql://"))
        .context("a database URL starts with postgres://")?;
    let (rest, query) = rest.split_once('?').unwrap_or((rest, ""));
    let parameter = |name: &str| {
        query.split('&').find_map(|pair| {
            pair.split_once('=')
                .filter(|(k, _)| *k == name)
                .map(|(_, v)| percent_decode(v))
        })
    };
    let (credentials, location) = rest
        .rsplit_once('@')
        .context("a database URL names its user")?;
    let (user, password) = credentials.split_once(':').unwrap_or((credentials, ""));
    let (address, database) = location.split_once('/').unwrap_or((location, "postgres"));
    let has_port = address
        .rsplit_once(':')
        .is_some_and(|(_, port)| !port.contains(']'));
    let address = if has_port {
        address.to_string()
    } else {
        format!("{address}:5432")
    };
    let tls = match parameter("sslmode").as_deref() {
        Some("disable") => Tls::Disable,
        Some("allow" | "prefer") => Tls::Prefer,
        Some("require") => Tls::Require,
        Some("verify-ca" | "verify-full") => Tls::Verify,
        Some(other) => bail!("a database URL's sslmode is disable, prefer, require, verify-ca or verify-full, not {other}"),
        // Unsaid: checked, unless the server is on this machine.
        None if is_local(host_of(&address)) => Tls::Disable,
        None => Tls::Verify,
    };
    Ok(Target {
        tls,
        root_cert: parameter("sslrootcert").filter(|path| path != "system"),
        user: percent_decode(user),
        password: percent_decode(password),
        address,
        database: percent_decode(database),
    })
}

// ---- the wire protocol ---------------------------------------------------------

/// One backend message: its type byte and its body.
async fn read_message<R: AsyncRead + Unpin>(reader: &mut R) -> Result<(u8, Vec<u8>)> {
    let kind = reader.read_u8().await?;
    let len = reader.read_i32().await?;
    anyhow::ensure!((4..1 << 30).contains(&len), "bad message length {len}");
    let mut body = vec![0u8; (len - 4) as usize];
    reader.read_exact(&mut body).await?;
    Ok((kind, body))
}

fn message(kind: u8, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len() + 5);
    out.push(kind);
    out.extend(((body.len() + 4) as i32).to_be_bytes());
    out.extend(body);
    out
}

fn cstr(text: &str) -> Vec<u8> {
    let mut out = text.as_bytes().to_vec();
    out.push(0);
    out
}

fn startup(params: &[(&str, &str)]) -> Vec<u8> {
    let mut body = 196608i32.to_be_bytes().to_vec();
    for (k, v) in params {
        body.extend(cstr(k));
        body.extend(cstr(v));
    }
    body.push(0);
    let mut out = ((body.len() + 4) as i32).to_be_bytes().to_vec();
    out.extend(body);
    out
}

fn error_response(code: &str, text: &str) -> Vec<u8> {
    let mut body = Vec::new();
    body.push(b'S');
    body.extend(cstr("ERROR"));
    body.push(b'C');
    body.extend(cstr(code));
    body.push(b'M');
    body.extend(cstr(text));
    body.push(0);
    message(b'E', &body)
}

fn hmac256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// SCRAM-SHA-256's client side (RFC 5802 / 7677), no channel binding.
async fn scram<S: AsyncRead + AsyncWrite + Unpin>(stream: &mut S, password: &str) -> Result<()> {
    let nonce = B64.encode(rand::random::<[u8; 18]>());
    let first_bare = format!("n=,r={nonce}");
    let mut body = cstr("SCRAM-SHA-256");
    let initial = format!("n,,{first_bare}");
    body.extend((initial.len() as i32).to_be_bytes());
    body.extend(initial.as_bytes());
    stream.write_all(&message(b'p', &body)).await?;
    let (kind, reply) = read_message(stream).await?;
    anyhow::ensure!(
        kind == b'R' && reply.get(..4) == Some(&11i32.to_be_bytes()),
        "SCRAM: expected server-first"
    );
    let server_first = String::from_utf8(reply[4..].to_vec())?;
    let field = |name: &str| {
        server_first
            .split(',')
            .find_map(|part| part.strip_prefix(&format!("{name}=")))
            .map(str::to_string)
    };
    let server_nonce = field("r").context("SCRAM: no nonce")?;
    anyhow::ensure!(
        server_nonce.starts_with(&nonce),
        "SCRAM: the server's nonce does not extend ours"
    );
    let salt = B64.decode(field("s").context("SCRAM: no salt")?)?;
    let iterations: u32 = field("i").context("SCRAM: no iterations")?.parse()?;
    let mut salted = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(password.as_bytes(), &salt, iterations, &mut salted);
    let client_key = hmac256(&salted, b"Client Key");
    let stored_key = Sha256::digest(&client_key);
    let without_proof = format!("c=biws,r={server_nonce}");
    let auth_message = format!("{first_bare},{server_first},{without_proof}");
    let signature = hmac256(&stored_key, auth_message.as_bytes());
    let proof: Vec<u8> = client_key
        .iter()
        .zip(signature.iter())
        .map(|(a, b)| a ^ b)
        .collect();
    let last = format!("{without_proof},p={}", B64.encode(proof));
    stream.write_all(&message(b'p', last.as_bytes())).await?;
    let (kind, reply) = read_message(stream).await?;
    if kind == b'E' {
        bail!("SCRAM: {}", String::from_utf8_lossy(&reply));
    }
    anyhow::ensure!(
        kind == b'R' && reply.get(..4) == Some(&12i32.to_be_bytes()),
        "SCRAM: expected server-final"
    );
    let server_key = hmac256(&salted, b"Server Key");
    let expected = B64.encode(hmac256(&server_key, auth_message.as_bytes()));
    let final_message = String::from_utf8_lossy(&reply[4..]).into_owned();
    anyhow::ensure!(
        final_message == format!("v={expected}"),
        "SCRAM: the server's signature does not verify"
    );
    Ok(())
}

/// An authenticated server connection and the parameters it reported.
pub struct ServerConn {
    stream: Box<dyn Io>,
    pub params: Vec<(String, String)>,
    /// The named statements prepared on this connection (`Statements`).
    prepared: std::collections::HashSet<String>,
}

/// The connection to the server: TCP, or TLS over it.
pub trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

/// Accepts any certificate (`sslmode=require`: encrypted, the server not
/// identified), still checking the handshake's signatures.
#[derive(Debug)]
struct Unchecked(Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for Unchecked {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> std::result::Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> std::result::Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> std::result::Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn tls_config(target: &Target) -> Result<rustls::ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let builder = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()?;
    if target.tls != Tls::Verify {
        return Ok(builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Unchecked(provider)))
            .with_no_client_auth());
    }
    let mut roots = rustls::RootCertStore::empty();
    match &target.root_cert {
        None => roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned()),
        Some(path) => {
            use rustls::pki_types::pem::PemObject;
            let certs = rustls::pki_types::CertificateDer::pem_file_iter(path)
                .map_err(|error| anyhow::anyhow!("sslrootcert {path}: {error}"))?;
            for cert in certs {
                roots.add(cert.map_err(|error| anyhow::anyhow!("sslrootcert {path}: {error}"))?)?;
            }
            anyhow::ensure!(
                !roots.is_empty(),
                "sslrootcert {path}: no certificate in it"
            );
        }
    }
    Ok(builder.with_root_certificates(roots).with_no_client_auth())
}

/// Opens the connection, encrypted as the target says (Postgres's
/// `SSLRequest`, then TLS before anything else is sent).
async fn open(target: &Target) -> Result<Box<dyn Io>> {
    let mut stream = TcpStream::connect(&target.address)
        .await
        .with_context(|| format!("connect {}", target.address))?;
    let _ = stream.set_nodelay(true);
    if target.tls == Tls::Disable {
        return Ok(Box::new(stream));
    }
    let mut request = 8i32.to_be_bytes().to_vec();
    request.extend(80877103i32.to_be_bytes());
    stream.write_all(&request).await?;
    match stream.read_u8().await? {
        b'S' => {}
        b'N' if target.tls == Tls::Prefer => return Ok(Box::new(stream)),
        b'N' => bail!(
            "the database at {} does not offer TLS, and its URL's sslmode asks for it",
            target.address
        ),
        other => bail!("the database answered the TLS request with {other:#x}"),
    }
    let host = host_of(&target.address).to_string();
    let connector = tokio_rustls::TlsConnector::from(Arc::new(tls_config(target)?));
    let name = rustls::pki_types::ServerName::try_from(host.clone())?;
    let stream = connector
        .connect(name, stream)
        .await
        .with_context(|| format!("tls {host}"))?;
    Ok(Box::new(stream))
}

async fn connect(target: &Target) -> Result<ServerConn> {
    let mut stream = tokio::time::timeout(Duration::from_secs(10), open(target))
        .await
        .context("database connect timed out")??;
    stream
        .write_all(&startup(&[
            ("user", &target.user),
            ("database", &target.database),
            ("application_name", "inkibra-cell"),
        ]))
        .await?;
    let mut params = Vec::new();
    loop {
        let (kind, body) = read_message(&mut stream).await?;
        match kind {
            b'R' => {
                let code = i32::from_be_bytes(body.get(..4).context("short auth")?.try_into()?);
                match code {
                    0 => {}
                    3 => stream.write_all(&message(b'p', &cstr(&target.password))).await?,
                    5 => {
                        let salt = body.get(4..8).context("md5 salt")?;
                        let inner = format!("{:x}", md5::Md5::digest(format!("{}{}", target.password, target.user).as_bytes()));
                        let mut outer = md5::Md5::new();
                        outer.update(inner.as_bytes());
                        outer.update(salt);
                        let reply = format!("md5{:x}", outer.finalize());
                        stream.write_all(&message(b'p', &cstr(&reply))).await?;
                    }
                    10 => scram(&mut stream, &target.password).await?,
                    other => bail!("the database asks for authentication {other}, which the host does not speak"),
                }
            }
            b'S' => {
                let mut parts = body.split(|b| *b == 0);
                let k = String::from_utf8_lossy(parts.next().unwrap_or_default()).into_owned();
                let v = String::from_utf8_lossy(parts.next().unwrap_or_default()).into_owned();
                params.push((k, v));
            }
            b'K' | b'N' => {}
            b'Z' => {
                return Ok(ServerConn {
                    stream,
                    params,
                    prepared: Default::default(),
                })
            }
            b'E' => bail!("database: {}", String::from_utf8_lossy(&body)),
            other => bail!("unexpected message {} during startup", other as char),
        }
    }
}

// ---- named statements ------------------------------------------------------------

/// The most statements a server connection keeps before it is closed.
const MAX_PREPARED: usize = 2000;

/// What the server will answer, in order, for what was sent it: enough to
/// find the answers the cell must not see.
enum Expect {
    /// A `Parse`. `hidden`: one the host sent on its own account, whose
    /// `ParseComplete` is not passed on. `name`: the statement it prepares
    /// on the connection.
    Parse { hidden: bool, name: Option<String> },
    /// What ends a batch (`Sync`, a simple query): the server answers `ReadyForQuery`.
    Ready,
}

/// A session's named prepared statements, over connections it holds only
/// for a transaction (as PgBouncer's and Hyperdrive's transaction pooling
/// keep them). A driver prepares a statement once on what it takes for one
/// connection, and binds it by name for as long as that connection lives;
/// here each transaction may be on a different server connection.
///
/// - A statement's name on the server is made from its text and parameter
///   types, so sessions that prepare the same statement share it.
/// - A `Parse` for a statement the connection already has is replaced by
///   one of the empty statement: the cell gets its `ParseComplete`, and the
///   server is not asked to prepare it twice.
/// - A `Bind` or `Describe` of a statement the connection does not have is
///   preceded by its `Parse`, whose `ParseComplete` is withheld.
/// - A `Close` forgets the session's name; the server's statement stays for
///   the other sessions (it goes when the connection does).
///
/// `PREPARE` and `DEALLOCATE` as SQL text are not followed.
#[derive(Default)]
struct Statements {
    /// The session's names: the rest of each `Parse` (query, parameter types).
    names: HashMap<String, Vec<u8>>,
    expected: std::collections::VecDeque<Expect>,
    /// The server is discarding messages after an error, until the batch's end.
    failed: bool,
    /// Messages sent since the last batch's end (`Sync`, a simple query):
    /// the batch they begin is the cell's, on this connection, until it ends.
    open: bool,
}

fn take_cstr(body: &[u8]) -> Option<(&[u8], &[u8])> {
    let end = body.iter().position(|b| *b == 0)?;
    Some((&body[..end], &body[end + 1..]))
}

impl Statements {
    /// What the server still owes the cell: a batch not yet ended by its
    /// `ReadyForQuery`, or a `Parse` not yet answered. A driver pipelines
    /// several batches on one connection (postgres.js does, for queries
    /// made at once), so the first `ReadyForQuery` does not make the
    /// connection idle: it goes back to the pool only when nothing is owed.
    fn owed(&self) -> bool {
        self.open || !self.expected.is_empty()
    }

    fn server_name(rest: &[u8]) -> String {
        let hash = Sha256::digest(rest);
        format!(
            "cell_{}",
            hash[..12]
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        )
    }

    fn expect(&mut self, expect: Expect, prepared: &mut std::collections::HashSet<String>) {
        match expect {
            Expect::Ready => {
                self.failed = false;
                self.expected.push_back(Expect::Ready);
            }
            // The server is skipping to the batch's end: it will not answer, nor prepare.
            Expect::Parse { name, .. } if self.failed => {
                if let Some(name) = name {
                    prepared.remove(&name);
                }
            }
            parse => self.expected.push_back(parse),
        }
    }

    /// The server's name for the session's statement `name`, prepared on
    /// this connection first if it is not there.
    fn ensure(
        &mut self,
        name: &[u8],
        prepared: &mut std::collections::HashSet<String>,
        out: &mut Vec<u8>,
    ) -> Option<String> {
        let rest = self
            .names
            .get(&String::from_utf8_lossy(name).into_owned())?
            .clone();
        let server = Self::server_name(&rest);
        if prepared.insert(server.clone()) {
            let mut body = cstr(&server);
            body.extend_from_slice(&rest);
            out.extend(message(b'P', &body));
            self.expect(
                Expect::Parse {
                    hidden: true,
                    name: Some(server.clone()),
                },
                prepared,
            );
        }
        Some(server)
    }

    /// One message from the cell, as it goes to the server connection whose statements are `prepared`.
    fn client(
        &mut self,
        kind: u8,
        body: &[u8],
        prepared: &mut std::collections::HashSet<String>,
        out: &mut Vec<u8>,
    ) {
        self.open = !matches!(kind, b'S' | b'Q' | b'F');
        match kind {
            b'P' => {
                let Some((name, rest)) = take_cstr(body) else {
                    return out.extend(message(kind, body));
                };
                if name.is_empty() {
                    out.extend(message(kind, body));
                    return self.expect(
                        Expect::Parse {
                            hidden: false,
                            name: None,
                        },
                        prepared,
                    );
                }
                self.names
                    .insert(String::from_utf8_lossy(name).into_owned(), rest.to_vec());
                let server = Self::server_name(rest);
                if prepared.insert(server.clone()) {
                    let mut renamed = cstr(&server);
                    renamed.extend_from_slice(rest);
                    out.extend(message(b'P', &renamed));
                    self.expect(
                        Expect::Parse {
                            hidden: false,
                            name: Some(server),
                        },
                        prepared,
                    );
                } else {
                    // Already here: the empty statement, for its ParseComplete.
                    out.extend(message(b'P', &[0, 0, 0, 0]));
                    self.expect(
                        Expect::Parse {
                            hidden: false,
                            name: None,
                        },
                        prepared,
                    );
                }
            }
            b'B' => {
                let parts = take_cstr(body).and_then(|(portal, after)| {
                    take_cstr(after).map(|(statement, rest)| (portal, statement, rest))
                });
                match parts {
                    Some((portal, statement, rest)) if !statement.is_empty() => {
                        match self.ensure(statement, prepared, out) {
                            Some(server) => {
                                let mut renamed = portal.to_vec();
                                renamed.push(0);
                                renamed.extend(cstr(&server));
                                renamed.extend_from_slice(rest);
                                out.extend(message(b'B', &renamed));
                            }
                            None => out.extend(message(kind, body)),
                        }
                    }
                    _ => out.extend(message(kind, body)),
                }
            }
            b'D' | b'C' if body.first() == Some(&b'S') && body.len() > 2 => {
                let name = &body[1..body.len() - 1];
                let server = if kind == b'C' {
                    // The session's name goes; the server's statement is other sessions' too.
                    self.names
                        .remove(&String::from_utf8_lossy(name).into_owned())
                        .map(|_| "cell_closed".to_string())
                } else {
                    self.ensure(name, prepared, out)
                };
                match server {
                    Some(server) => {
                        let mut renamed = vec![b'S'];
                        renamed.extend(cstr(&server));
                        out.extend(message(kind, &renamed));
                    }
                    None => out.extend(message(kind, body)),
                }
            }
            b'S' | b'Q' | b'F' => {
                out.extend(message(kind, body));
                self.expect(Expect::Ready, prepared);
            }
            _ => out.extend(message(kind, body)),
        }
    }

    /// One message from the server: whether the cell is to see it.
    fn server(&mut self, kind: u8, prepared: &mut std::collections::HashSet<String>) -> bool {
        match kind {
            b'1' => match self.expected.front() {
                Some(Expect::Parse { hidden, .. }) => {
                    let hidden = *hidden;
                    self.expected.pop_front();
                    !hidden
                }
                _ => true,
            },
            b'E' => {
                // Nothing more of this batch is answered, or prepared.
                loop {
                    match self.expected.front() {
                        Some(Expect::Parse { .. }) => {
                            if let Some(Expect::Parse {
                                name: Some(name), ..
                            }) = self.expected.pop_front()
                            {
                                prepared.remove(&name);
                            }
                        }
                        Some(Expect::Ready) => break,
                        None => {
                            self.failed = true;
                            break;
                        }
                    }
                }
                true
            }
            b'Z' => {
                if matches!(self.expected.front(), Some(Expect::Ready)) {
                    self.expected.pop_front();
                }
                true
            }
            _ => true,
        }
    }
}

// ---- the pool --------------------------------------------------------------------

/// How long an idle server connection is kept.
const IDLE_LIMIT: Duration = Duration::from_secs(30);
/// How often a pool closes the idle connections it no longer needs.
pub const SWEEP_EVERY: Duration = Duration::from_secs(10);

pub struct Pool {
    pub name: String,
    target: Target,
    /// Idle connections and when each was returned; the last returned is
    /// lent first, so the ones a quiet pool does not need grow old.
    idle: Mutex<Vec<(ServerConn, std::time::Instant)>>,
    permits: Arc<Semaphore>,
    /// The server's parameters, for answering a client's startup.
    params: Mutex<Option<Vec<(String, String)>>>,
    pub max: usize,
    pub opened: AtomicUsize,
    pub reused: AtomicUsize,
    pub sessions: AtomicUsize,
    pub transactions: AtomicUsize,
    pub discarded: AtomicUsize,
}

/// A server connection lent to one transaction, with its place in the pool.
pub struct Lent {
    conn: ServerConn,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl Pool {
    pub fn new(name: &str, entry: &DatabaseEntry, url: &str) -> Result<Self> {
        anyhow::ensure!(
            entry.adapter == "postgres",
            "database {name}: adapter {} is not available",
            entry.adapter
        );
        let max = entry.pool.unwrap_or(8).max(1);
        Ok(Pool {
            name: name.to_string(),
            target: parse_url(url)?,
            idle: Mutex::new(Vec::new()),
            permits: Arc::new(Semaphore::new(max)),
            params: Mutex::new(None),
            max,
            opened: AtomicUsize::new(0),
            reused: AtomicUsize::new(0),
            sessions: AtomicUsize::new(0),
            transactions: AtomicUsize::new(0),
            discarded: AtomicUsize::new(0),
        })
    }

    /// A server connection: an idle one, or a new one (waits for room).
    pub async fn acquire(&self) -> Result<Lent> {
        let permit = self.permits.clone().acquire_owned().await?;
        let reused = {
            let mut idle = self.idle.lock().unwrap();
            let reused = idle.pop().map(|(conn, _)| conn);
            Self::expire(&mut idle);
            reused
        };
        let conn = match reused {
            Some(conn) => {
                self.reused.fetch_add(1, Ordering::SeqCst);
                conn
            }
            None => {
                let conn = connect(&self.target).await?;
                self.opened.fetch_add(1, Ordering::SeqCst);
                *self.params.lock().unwrap() = Some(conn.params.clone());
                conn
            }
        };
        self.transactions.fetch_add(1, Ordering::SeqCst);
        Ok(Lent {
            conn,
            _permit: permit,
        })
    }

    /// Returns a connection that is idle (outside a transaction, nothing
    /// outstanding); any other is closed.
    pub fn release(&self, lent: Lent, idle: bool) {
        // A connection that has gathered very many statements is closed rather than kept.
        if idle && lent.conn.prepared.len() <= MAX_PREPARED {
            let mut kept = self.idle.lock().unwrap();
            Self::expire(&mut kept);
            kept.push((lent.conn, std::time::Instant::now()));
        } else {
            self.discarded.fetch_add(1, Ordering::SeqCst);
        }
    }

    /// Closes the idle connections nobody has needed for `IDLE_LIMIT`,
    /// whether or not the pool is used again (`SWEEP_EVERY`).
    pub fn sweep(&self) {
        Self::expire(&mut self.idle.lock().unwrap());
    }

    /// Closes connections nobody has needed for `IDLE_LIMIT`: a database
    /// has few, and every environment on every node has a pool.
    fn expire(idle: &mut Vec<(ServerConn, std::time::Instant)>) {
        idle.retain(|(_, returned)| returned.elapsed() < IDLE_LIMIT);
    }

    /// The server's parameters (a connection is opened once to learn them).
    pub async fn params(&self) -> Result<Vec<(String, String)>> {
        if let Some(params) = self.params.lock().unwrap().clone() {
            return Ok(params);
        }
        let lent = self.acquire().await?;
        let params = lent.conn.params.clone();
        self.release(lent, true);
        Ok(params)
    }

    pub fn stats(&self) -> serde_json::Value {
        serde_json::json!({
            "name": self.name, "max": self.max, "opened": self.opened.load(Ordering::SeqCst),
            "reused": self.reused.load(Ordering::SeqCst), "sessions": self.sessions.load(Ordering::SeqCst),
            "transactions": self.transactions.load(Ordering::SeqCst),
            "discarded": self.discarded.load(Ordering::SeqCst), "idle": self.idle.lock().unwrap().len(),
        })
    }
}

// ---- a cell's session ------------------------------------------------------------

/// Serves one process's database socket.
pub async fn serve(host: Arc<Host>, listener: UnixListener) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            return;
        };
        let host = host.clone();
        tokio::spawn(async move {
            if let Err(error) = session(host, stream).await {
                eprintln!("  database session: {error:#}");
            }
        });
    }
}

/// Reads the client's startup (answering an SSL request with `N`): its parameters.
async fn client_startup(client: &mut UnixStream) -> Result<HashMap<String, String>> {
    loop {
        let len = client.read_i32().await?;
        anyhow::ensure!((8..10_000).contains(&len), "bad startup length {len}");
        let mut body = vec![0u8; (len - 4) as usize];
        client.read_exact(&mut body).await?;
        let code = i32::from_be_bytes(body[..4].try_into()?);
        match code {
            80877103 | 80877104 => client.write_all(b"N").await?,
            80877102 => bail!("a cancel request (not supported)"),
            196608 => {
                let mut params = HashMap::new();
                let mut parts = body[4..].split(|b| *b == 0);
                while let (Some(k), Some(v)) = (parts.next(), parts.next()) {
                    if k.is_empty() {
                        break;
                    }
                    params.insert(
                        String::from_utf8_lossy(k).into_owned(),
                        String::from_utf8_lossy(v).into_owned(),
                    );
                }
                return Ok(params);
            }
            other => bail!("unknown startup code {other}"),
        }
    }
}

async fn session(host: Arc<Host>, mut client: UnixStream) -> Result<()> {
    let params = client_startup(&mut client).await?;
    let token = params.get("user").cloned().unwrap_or_default();
    let grant = host.db_grants.lock().unwrap().get(&token).cloned();
    let refuse = |text: String| error_response("28000", &text);
    let Some((executor, name)) = grant else {
        client
            .write_all(&refuse("this socket does not know that cell".into()))
            .await?;
        return Ok(());
    };
    if params.get("database") != Some(&name) {
        client
            .write_all(&refuse(format!(
                "the cell's namespace grants database {name} only"
            )))
            .await?;
        return Ok(());
    }
    let Some(ex) = executor.upgrade().filter(|ex| ex.is_live()) else {
        client
            .write_all(&refuse("the cell was fenced".into()))
            .await?;
        return Ok(());
    };
    let pool = match host.db_pool(&name) {
        Ok(pool) => pool,
        Err(error) => {
            client.write_all(&refuse(error.message)).await?;
            return Ok(());
        }
    };
    let server_params = match pool.params().await {
        Ok(params) => params,
        Err(error) => {
            client
                .write_all(&error_response(
                    "08001",
                    &format!("the host could not reach database {name}: {error:#}"),
                ))
                .await?;
            return Ok(());
        }
    };
    pool.sessions.fetch_add(1, Ordering::SeqCst);
    // The startup, answered by the host: authentication done, the server's
    // parameters, a key, ready. No server connection is held yet.
    let mut hello = message(b'R', &0i32.to_be_bytes());
    for (k, v) in &server_params {
        let mut body = cstr(k);
        body.extend(cstr(v));
        hello.extend(message(b'S', &body));
    }
    let mut key = (ex.eid as i32).to_be_bytes().to_vec();
    key.extend(rand::random::<[u8; 4]>());
    hello.extend(message(b'K', &key));
    hello.extend(message(b'Z', b"I"));
    client.write_all(&hello).await?;
    let fenced = host.db_session_opened(&ex);
    pump(&host, &ex, &pool, &mut client, fenced).await;
    host.db_session_closed(&ex);
    Ok(())
}

/// Moves bytes both ways until the cell disconnects, pooling per
/// transaction: a server connection is taken when the cell sends and
/// returned once the server is idle again (`ReadyForQuery 'I'`, nothing
/// outstanding). Named statements are prepared on whichever connection a
/// transaction gets (`Statements`).
async fn pump(
    host: &Arc<Host>,
    ex: &Arc<Executor>,
    pool: &Pool,
    client: &mut UnixStream,
    fenced: Arc<tokio::sync::Notify>,
) {
    let (mut client_read, mut client_write) = client.split();
    let mut server: Option<Lent> = None;
    // What the server sent, parsed only enough to know when it is idle.
    let mut parse: Vec<u8> = Vec::new();
    // What the cell sent, until it is whole messages; and its named statements.
    let mut pending: Vec<u8> = Vec::new();
    let mut statements = Statements::default();
    let mut status = b'I';
    let mut client_buf = vec![0u8; 64 * 1024];
    let mut server_buf = vec![0u8; 64 * 1024];
    loop {
        enum Step {
            Client(usize),
            Server(usize),
            Closed,
        }
        let step = match server.as_mut() {
            Some(lent) => {
                let server_read = &mut lent.conn.stream;
                tokio::select! {
                    read = client_read.read(&mut client_buf) => match read { Ok(n) if n > 0 => Step::Client(n), _ => Step::Closed },
                    read = server_read.read(&mut server_buf) => match read { Ok(n) if n > 0 => Step::Server(n), _ => {
                        // The server went away: the session ends.
                        if let Some(lent) = server.take() { pool.release(lent, false); }
                        return;
                    } },
                    () = fenced.notified() => Step::Closed,
                }
            }
            None => tokio::select! {
                read = client_read.read(&mut client_buf) => match read { Ok(n) if n > 0 => Step::Client(n), _ => Step::Closed },
                () = fenced.notified() => Step::Closed,
            },
        };
        match step {
            Step::Closed => {
                if let Some(lent) = server.take() {
                    pool.release(lent, !statements.owed() && status == b'I');
                }
                return;
            }
            Step::Client(n) => {
                pending.extend_from_slice(&client_buf[..n]);
                // A Terminate ends the session.
                if pending == [b'X', 0, 0, 0, 4] {
                    if let Some(lent) = server.take() {
                        pool.release(lent, !statements.owed() && status == b'I');
                    }
                    return;
                }
                // Whole messages only go on.
                let mut whole = 0;
                while pending.len() >= whole + 5 {
                    let len = i32::from_be_bytes(
                        pending[whole + 1..whole + 5].try_into().unwrap_or([0; 4]),
                    )
                    .max(4) as usize;
                    if pending.len() < whole + 1 + len {
                        break;
                    }
                    whole += 1 + len;
                }
                if whole == 0 {
                    continue;
                }
                let requested_us = crate::now_us();
                // A cell's bytes wait for its writes to be durable. The app
                // process holds no state of its own: nothing to wait for.
                let gated = async {
                    if !ex.sandboxed {
                        return Ok(());
                    }
                    let ticket = host.request_ticket(ex).await?;
                    let txid = host.gate_output(ex, "fetch", &ticket).await?;
                    host.decide_output(ex, "database", txid, requested_us)
                }
                .await;
                if let Err(error) = gated {
                    let _ = client_write
                        .write_all(&error_response(
                            "57P01",
                            &format!("{}: {}", error.code, error.message),
                        ))
                        .await;
                    if let Some(lent) = server.take() {
                        pool.release(lent, false);
                    }
                    return;
                }
                if server.is_none() {
                    match pool.acquire().await {
                        Ok(lent) => server = Some(lent),
                        Err(error) => {
                            let _ = client_write
                                .write_all(&error_response(
                                    "08001",
                                    &format!("the host could not reach the database: {error:#}"),
                                ))
                                .await;
                            return;
                        }
                    }
                }
                let Some(lent) = server.as_mut() else { return };
                // Each message, with its statements' names as this connection has them.
                let mut chunk = Vec::with_capacity(whole + 64);
                let mut at = 0;
                while at < whole {
                    let len =
                        i32::from_be_bytes(pending[at + 1..at + 5].try_into().unwrap_or([0; 4]))
                            .max(4) as usize;
                    statements.client(
                        pending[at],
                        &pending[at + 5..at + 1 + len],
                        &mut lent.conn.prepared,
                        &mut chunk,
                    );
                    at += 1 + len;
                }
                pending.drain(..whole);
                if lent.conn.stream.write_all(&chunk).await.is_err() {
                    if let Some(lent) = server.take() {
                        pool.release(lent, false);
                    }
                    return;
                }
            }
            Step::Server(n) => {
                parse.extend_from_slice(&server_buf[..n]);
                // Whole messages go to the cell, but for the answers to what the host sent itself.
                let mut reply = Vec::with_capacity(n);
                let mut at = 0;
                if let Some(lent) = server.as_mut() {
                    while parse.len() >= at + 5 {
                        let len =
                            i32::from_be_bytes(parse[at + 1..at + 5].try_into().unwrap_or([0; 4]))
                                .max(4) as usize;
                        if parse.len() < at + len + 1 {
                            break;
                        }
                        if parse[at] == b'Z' && len >= 5 {
                            status = parse[at + 5];
                        }
                        if statements.server(parse[at], &mut lent.conn.prepared) {
                            reply.extend_from_slice(&parse[at..at + len + 1]);
                        }
                        at += len + 1;
                    }
                }
                parse.drain(..at);
                if client_write.write_all(&reply).await.is_err() {
                    // The cell went away mid-reply: the connection is not idle.
                    if let Some(lent) = server.take() {
                        pool.release(lent, false);
                    }
                    return;
                }
                // Idle between transactions, with nothing more owed: the connection goes back.
                if !statements.owed() && status == b'I' && parse.is_empty() {
                    if let Some(lent) = server.take() {
                        pool.release(lent, true);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A session's messages to a connection, and what the cell sees of the answers.
    #[test]
    fn named_statements_follow_the_session_across_connections() {
        use std::collections::HashSet;
        let kinds = |bytes: &[u8]| {
            let mut kinds = String::new();
            let mut at = 0;
            while at < bytes.len() {
                kinds.push(bytes[at] as char);
                at += 1 + i32::from_be_bytes(bytes[at + 1..at + 5].try_into().unwrap()) as usize;
            }
            kinds
        };
        let parse = |name: &str, query: &str| {
            let mut body = cstr(name);
            body.extend(cstr(query));
            body.extend([0, 0]);
            body
        };
        let bind = |name: &str| {
            let mut body = cstr("");
            body.extend(cstr(name));
            body.extend([0, 0, 0, 0, 0, 0]);
            body
        };
        let mut session = Statements::default();
        let (mut first, mut second) = (HashSet::new(), HashSet::new());

        // Prepared on the first connection: sent under the server's name, its answer shown.
        let mut out = Vec::new();
        session.client(b'P', &parse("s1", "select 1"), &mut first, &mut out);
        session.client(b'S', &[], &mut first, &mut out);
        assert_eq!(kinds(&out), "PS");
        let server = Statements::server_name(&parse("", "select 1")[1..]);
        assert!(
            first.contains(&server) && out.windows(server.len()).any(|w| w == server.as_bytes())
        );
        assert!(session.server(b'1', &mut first) && session.server(b'Z', &mut first));

        // Bound on a connection that does not have it: prepared there first, that answer withheld.
        let mut out = Vec::new();
        session.client(b'B', &bind("s1"), &mut second, &mut out);
        session.client(b'E', &[0, 0, 0, 0, 0], &mut second, &mut out);
        session.client(b'S', &[], &mut second, &mut out);
        assert_eq!(kinds(&out), "PBES");
        assert!(second.contains(&server));
        assert!(
            !session.server(b'1', &mut second),
            "the host's own Parse is not answered to the cell"
        );
        assert!(session.server(b'2', &mut second) && session.server(b'Z', &mut second));

        // Bound again there: nothing added.
        let mut out = Vec::new();
        session.client(b'B', &bind("s1"), &mut second, &mut out);
        session.client(b'S', &[], &mut second, &mut out);
        assert_eq!(kinds(&out), "BS");
        assert!(session.server(b'2', &mut second) && session.server(b'Z', &mut second));

        // Another session prepares the same statement on a connection that has it: not prepared twice.
        let mut other = Statements::default();
        let mut out = Vec::new();
        other.client(b'P', &parse("mine", "select 1"), &mut second, &mut out);
        other.client(b'S', &[], &mut second, &mut out);
        assert_eq!(kinds(&out), "PS");
        assert!(
            !out.windows(server.len()).any(|w| w == server.as_bytes()),
            "the empty statement stands in"
        );
        assert!(other.server(b'1', &mut second));

        // A statement that fails to parse is not on the connection, and what followed it is not expected.
        let mut out = Vec::new();
        session.client(b'P', &parse("bad", "selec"), &mut first, &mut out);
        session.client(b'P', &parse("after", "select 2"), &mut first, &mut out);
        session.client(b'S', &[], &mut first, &mut out);
        let before = first.len();
        assert!(session.server(b'E', &mut first) && session.server(b'Z', &mut first));
        assert_eq!(first.len(), before - 2);
        assert!(session.expected.is_empty());

        // An error with the batch's end not yet sent (a Flush): what follows is skipped by the server too.
        let mut out = Vec::new();
        session.client(b'P', &parse("bad", "selec"), &mut first, &mut out);
        session.client(b'H', &[], &mut first, &mut out);
        assert!(session.server(b'E', &mut first));
        session.client(b'P', &parse("late", "select 3"), &mut first, &mut out);
        assert!(!first.contains(&Statements::server_name(&parse("", "select 3")[1..])));
        session.client(b'S', &[], &mut first, &mut out);
        assert!(session.server(b'Z', &mut first) && session.expected.is_empty() && !session.failed);

        // Closed: the session's name goes, the server's statement stays.
        let mut out = Vec::new();
        let mut close = vec![b'S'];
        close.extend(cstr("s1"));
        session.client(b'C', &close, &mut second, &mut out);
        assert!(second.contains(&server) && !session.names.contains_key("s1"));
        assert!(out.windows(11).any(|w| w == b"cell_closed"));
    }

    #[test]
    fn a_connection_is_owed_until_every_pipelined_batch_ends() {
        use std::collections::HashSet;
        let parse = |name: &str, query: &str| {
            let mut body = cstr(name);
            body.extend(cstr(query));
            body.extend([0, 0]);
            body
        };
        let mut session = Statements::default();
        let mut prepared = HashSet::new();
        let mut out = Vec::new();
        assert!(!session.owed());
        // Two queries at once (postgres.js pipelines them): two batches in flight.
        for (name, query) in [("a", "select 1"), ("b", "select 2")] {
            session.client(b'P', &parse(name, query), &mut prepared, &mut out);
            session.client(b'S', &[], &mut prepared, &mut out);
        }
        assert!(session.owed());
        assert!(session.server(b'1', &mut prepared) && session.server(b'Z', &mut prepared));
        assert!(
            session.owed(),
            "the second batch is still the cell's: the connection is not idle"
        );
        assert!(session.server(b'1', &mut prepared) && session.server(b'Z', &mut prepared));
        assert!(!session.owed());
        // A batch begun but not yet ended (no Sync) is owed too.
        session.client(b'P', &parse("c", "select 3"), &mut prepared, &mut out);
        assert!(session.owed());
    }

    #[test]
    fn sslmode_from_the_url() {
        let tls = |url: &str| parse_url(url).map(|target| target.tls);
        // Unsaid: checked, unless the server is on this machine.
        assert_eq!(
            tls("postgres://u:p@db.example.com/app").unwrap(),
            Tls::Verify
        );
        assert_eq!(
            tls("postgres://u:p@127.0.0.1:5432/app").unwrap(),
            Tls::Disable
        );
        assert_eq!(tls("postgres://u:p@localhost/app").unwrap(), Tls::Disable);
        assert_eq!(tls("postgres://u:p@[::1]:5432/app").unwrap(), Tls::Disable);
        assert_eq!(
            tls("postgres://u:p@10.0.0.4:5432/app").unwrap(),
            Tls::Verify
        );
        assert_eq!(
            tls("postgres://u:p@db.example.com/app?sslmode=disable").unwrap(),
            Tls::Disable
        );
        assert_eq!(
            tls("postgres://u:p@db.example.com/app?sslmode=prefer").unwrap(),
            Tls::Prefer
        );
        assert_eq!(
            tls("postgres://u:p@db.example.com/app?x=1&sslmode=require").unwrap(),
            Tls::Require
        );
        assert_eq!(
            tls("postgres://u:p@127.0.0.1/app?sslmode=verify-full").unwrap(),
            Tls::Verify
        );
        assert!(tls("postgres://u:p@db.example.com/app?sslmode=maybe").is_err());
    }

    /// Against a real server that requires TLS (the file holds its URL):
    /// `DRILL_DATABASE_URL_FILE=... cargo test -p inkibra-cell-executor --lib -- --ignored tls_to_a_real_database`.
    #[tokio::test]
    #[ignore = "needs a real Postgres with TLS"]
    async fn tls_to_a_real_database() {
        let file = std::env::var("DRILL_DATABASE_URL_FILE").expect("DRILL_DATABASE_URL_FILE");
        let url = std::fs::read_to_string(file).unwrap();
        let mut target = parse_url(url.trim()).unwrap();
        target.tls = Tls::Verify;
        let conn = connect(&target)
            .await
            .expect("verified TLS to the server's name");
        assert!(conn.params.iter().any(|(k, _)| k == "server_version"));
        // The same server by its address: the certificate does not name it.
        let resolved = tokio::net::lookup_host(&target.address)
            .await
            .unwrap()
            .next()
            .unwrap();
        let mut by_address = target.clone();
        by_address.address = resolved.to_string();
        let refused = connect(&by_address)
            .await
            .err()
            .expect("a certificate that does not name the host is refused");
        assert!(format!("{refused:#}").contains("tls"), "{refused:#}");
        // `require` encrypts without identifying the server.
        by_address.tls = Tls::Require;
        connect(&by_address)
            .await
            .expect("require does not check the certificate");
        // Unencrypted: the server refuses, and nothing falls back to it.
        let mut plain = target.clone();
        plain.tls = Tls::Disable;
        assert!(
            connect(&plain).await.is_err(),
            "the server takes no unencrypted connection"
        );
    }

    /// A pool nobody uses again still closes its idle connections.
    #[tokio::test]
    async fn a_quiet_pool_closes_its_idle_connections() {
        let entry = DatabaseEntry {
            adapter: "postgres".to_string(),
            url: crate::manifest::Setting::Value {
                value: "postgres://u:p@db.example.com/app".to_string(),
            },
            pool: None,
        };
        let pool = Pool::new("app", &entry, "postgres://u:p@db.example.com/app").unwrap();
        let conn = || {
            let (stream, _other) = tokio::io::duplex(64);
            ServerConn {
                stream: Box::new(stream),
                params: Vec::new(),
                prepared: Default::default(),
            }
        };
        let long_ago = std::time::Instant::now() - IDLE_LIMIT - Duration::from_secs(1);
        pool.idle.lock().unwrap().push((conn(), long_ago));
        pool.idle
            .lock()
            .unwrap()
            .push((conn(), std::time::Instant::now()));
        pool.sweep();
        assert_eq!(
            pool.idle.lock().unwrap().len(),
            1,
            "only the recently used one is kept"
        );
    }

    #[test]
    fn the_url_s_parts() {
        let target = parse_url("postgresql://us%40er:p%3Ass@db.example.com:6432/app?sslmode=verify-full&sslrootcert=/etc/ca.pem").unwrap();
        assert_eq!(
            (target.user.as_str(), target.password.as_str()),
            ("us@er", "p:ss")
        );
        assert_eq!(
            (target.address.as_str(), target.database.as_str()),
            ("db.example.com:6432", "app")
        );
        assert_eq!(target.root_cert.as_deref(), Some("/etc/ca.pem"));
        assert_eq!(host_of(&target.address), "db.example.com");
        assert_eq!(
            parse_url("postgres://u@[::1]/app").unwrap().address,
            "[::1]:5432"
        );
        assert_eq!(host_of("[::1]:5432"), "::1");
    }
}
