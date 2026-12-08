// Copyright 2026 Deno Land Inc. Apache-2.0 license.

//! Containers attached to Durable Objects: the engine side of
//! `ctx.container`.
//!
//! A cell of a class named in the deployment's `containers` config owns at
//! most one container, named after the cell, on the node that owns the
//! cell. The Durable Object supervises it through the ops in
//! `js/container.rs`; this module performs the effects against the
//! container engine, which is the Docker Engine API on a unix socket
//! (Podman serves the same API).
//!
//! The container is bound to the cell's ownership on this node, not to its
//! residency: an idle eviction leaves it running under an inactivity timer
//! and the next activation of the same cell reconnects to it by name, which
//! is what Cloudflare does and what the `@cloudflare/containers` class's
//! `sleepAfter` alarm relies on. Every other stop destroys it. The
//! container's disk is ephemeral on Cloudflare too, so a takeover that
//! starts fresh is conformant.
//!
//! Images travel through the bucket. `celld deploy` saves the image the
//! config names as a tar at `deploy/images/<id>.tar`, and a node loads it
//! into its engine the first time a cell of that class starts, so a node
//! never talks to a registry.

use crate::asyncrt;
use crate::docker::{frame_header, Docker, Stream};
use anyhow::{anyhow, Context};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, watch};

/// One `containers[]` entry of a deployment, as the node sees it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ContainerSpec {
    pub class_name: String,
    /// The image reference the engine starts, `celld-image:<content key>`,
    /// so two deployments of one image share one tar and one load.
    pub image: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_instances: Option<u64>,
    /// The OCI runtime this class runs under, such as `runsc` (gVisor) for
    /// untrusted code. Overrides the node's `CELLD_CONTAINER_RUNTIME` for
    /// this class; `None` takes the node default. A node whose daemon does
    /// not have the runtime fails every start of the class, so the class
    /// runs only where its isolation is available. celld extends the
    /// Cloudflare config here, which has no per-class runtime.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    /// Where the class's containers see their packs (`container_packs`):
    /// the read-only mount and the writable outbox, inside the container.
    /// Cell's own; Cloudflare's config has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packs: Option<PacksSpec>,
}

/// A class's pack directories, inside its containers.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PacksSpec {
    pub mount: String,
    pub outbox: String,
}

/// The reference a node holds an image under: `celld-image:` and the
/// image's config digest. The node tags an image so only after checking
/// its tar holds that config (`check_image_tar`) and its load's ID is one
/// the tar answers for.
pub fn image_reference(digest: &str) -> String {
    format!("celld-image:{digest}")
}

/// The config digest a reference names: a release may name nothing but
/// `celld-image:<64 lowercase hex>` (never the fence's image, a registry's,
/// or another name an engine resolves).
pub fn image_digest(reference: &str) -> anyhow::Result<&str> {
    reference
        .strip_prefix("celld-image:")
        .filter(|hex| hex.len() == 64 && hex.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
        .ok_or_else(|| {
            anyhow!("container image {reference:?} is not celld-image:<its config digest, 64 hex digits>")
        })
}

/// The bucket key of one saved image, from its reference.
pub fn image_key(image: &str) -> anyhow::Result<String> {
    Ok(format!("deploy/images/{}.tar", image_digest(image)?))
}

/// The resources an instance type reserves. Cloudflare's published table;
/// a name outside it is refused at deploy.
pub fn instance_resources(instance_type: &str) -> Option<(f64, u64)> {
    let gib = 1024 * 1024 * 1024;
    Some(match instance_type {
        "lite" | "dev" => (1.0 / 16.0, 256 * 1024 * 1024),
        "basic" => (0.25, gib),
        "standard-1" | "standard" => (0.5, 4 * gib),
        "standard-2" => (1.0, 6 * gib),
        "standard-3" => (2.0, 8 * gib),
        "standard-4" => (4.0, 12 * gib),
        _ => return None,
    })
}

/// The instance type of a class that declares none, as on Cloudflare.
const DEFAULT_INSTANCE_TYPE: &str = "dev";

/// The resolvers a container gets when it runs under a non-default runtime
/// and the operator set none. gVisor's network stack does not reach
/// Docker's embedded resolver at `127.0.0.11`, so a container under it
/// cannot resolve a hostname though it reaches the Internet by address; a
/// public resolver, which the fence permits, restores name resolution.
/// `CELLD_CONTAINER_DNS` overrides this.
const DEFAULT_CONTAINER_DNS: &[&str] = &["1.1.1.1", "1.0.0.1"];

/// The memory a container of this instance type reserves on the node. A
/// class that declares none gets the default type, as `create_and_start`
/// does. An unknown name is refused at deploy, so a running container
/// always maps; this returns 0 for a name that somehow does not, which
/// undercounts rather than blocks a sample.
pub fn instance_memory_bytes(instance_type: Option<&str>) -> u64 {
    instance_resources(instance_type.unwrap_or(DEFAULT_INSTANCE_TYPE))
        .map(|(_, memory)| memory)
        .unwrap_or(0)
}

/// The memory this node commits to its running containers, for the node's
/// capacity accounting. Zero when no engine has connected. See
/// `celld_logic::pressure::Load::container_reserved_bytes` for why the node
/// counts the cap rather than the container's live usage.
pub fn reserved_memory_bytes() -> u64 {
    engine_if_ready().map_or(0, |engine| engine.reserved_memory_bytes())
}

/// This node's running containers per class, published in the node lease so
/// peers can sum a class's instances across the fleet for `max_instances`.
/// Empty when no engine has connected.
pub fn running_instances_by_class() -> std::collections::BTreeMap<String, u64> {
    engine_if_ready().map_or_else(Default::default, |engine| {
        engine.running_instances_by_class()
    })
}
/// Processes one container can hold. Cloudflare publishes no number; this
/// is room for a build tool's process tree and far short of a fork bomb.
const PIDS_LIMIT: u64 = 1024;
/// The host interfaces of the two bridges, named so the fence can address
/// them; Docker's default `br-<id>` changes with every recreation.
const OPEN_BRIDGE: &str = "celld0";
const INTERNAL_BRIDGE: &str = "celld1";
const BRIDGE_NAME_OPTION: &str = "com.docker.network.bridge.name";
/// The fence, installed on the node from a one-shot privileged container of
/// the `celld-fence` image: a container may reach the Internet and nothing
/// of the node's own. Hooks before Docker's own chains (priority filter -
/// 10) so a verdict here is final. Input: no new connection from a bridge
/// to the node itself, which is where the internal listener and the public
/// listener bind; replies to connections the node opened still pass.
/// Forward: nothing to the private ranges, where the fleet, the VPC, and
/// the metadata service live. Rules on the host side of the bridge cover
/// every runtime, gVisor included, and no process inside a container can
/// see them, let alone remove them.
const FENCE_RULES: &str = r#"table inet celld
delete table inet celld
table inet celld {
  chain input {
    type filter hook input priority -10; policy accept;
    iifname { "celld0", "celld1" } ct state established,related accept
    iifname { "celld0", "celld1" } reject
  }
  chain forward {
    type filter hook forward priority -10; policy accept;
    iifname { "celld0", "celld1" } ip daddr { 169.254.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 } reject
    iifname { "celld0", "celld1" } ip6 daddr { fe80::/10, fc00::/7 } reject
  }
}
"#;

/// The fence of a node that reaches its bridges (Linux), which also routes
/// every container's egress through the node (`container_egress`): each new
/// TCP connection a container opens is redirected to the node's proxy on
/// its bridge's gateway, and every DNS query to the node's resolver there.
/// The proxy passes a connection no intercept serves to a public
/// destination, for a container with the Internet; the offline bridge
/// forwards nothing at all. Each node's bridges are its own (two nodes can
/// share an engine in development), so each binds its own gateways.
fn egress_fence_rules() -> String {
    let (proxy, dns) = (
        crate::container_egress::PROXY_PORT,
        crate::container_egress::DNS_PORT,
    );
    format!(
        r#"table inet celld_egress
delete table inet celld_egress
table inet celld_egress {{
  chain prerouting {{
    type nat hook prerouting priority dstnat - 10; policy accept;
    iifname "celldo*" udp dport 53 redirect to :{dns}
    iifname "celldi*" udp dport 53 redirect to :{dns}
    iifname "celldo*" meta l4proto tcp redirect to :{proxy}
    iifname "celldi*" meta l4proto tcp redirect to :{proxy}
  }}
  chain input {{
    type filter hook input priority -10; policy accept;
    iifname "celldo*" ct state established,related accept
    iifname "celldi*" ct state established,related accept
    iifname "celldo*" ct status dnat tcp dport {proxy} accept
    iifname "celldi*" ct status dnat tcp dport {proxy} accept
    iifname "celldo*" ct status dnat udp dport {dns} accept
    iifname "celldi*" ct status dnat udp dport {dns} accept
    iifname "celldo*" reject
    iifname "celldi*" reject
  }}
  chain forward {{
    type filter hook forward priority -10; policy accept;
    iifname "celldi*" reject
    iifname "celldo*" ip daddr {{ 169.254.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 }} reject
    iifname "celldo*" ip6 daddr {{ fe80::/10, fc00::/7 }} reject
  }}
}}
"#
    )
}

/// The node's two networks and their bridges: `(open, offline)`, each as
/// `(network, bridge)`. A node that reaches its bridges has its own pair,
/// named after it; a node that publishes ports shares the original pair.
fn network_names(node: &str) -> [(String, String); 2] {
    if bridge_reachable() {
        use sha2::Digest;
        let hash = format!("{:x}", sha2::Sha256::digest(node.as_bytes()));
        let hash = &hash[..8];
        [
            (format!("celld-{hash}"), format!("celldo{hash}")),
            (format!("celld-{hash}-offline"), format!("celldi{hash}")),
        ]
    } else {
        [
            ("celld".to_string(), OPEN_BRIDGE.to_string()),
            ("celld-internal".to_string(), INTERNAL_BRIDGE.to_string()),
        ]
    }
}

/// The node's own fence image: `nft` and nothing else. The node builds it
/// (`fence_image`) unless `CELLD_FENCE_IMAGE` pins one by digest.
/// Its base is pinned by digest (Alpine 3.20's index): a name the engine
/// resolves could be anything an image load put under it.
const FENCE_DOCKERFILE: &str = "FROM alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc\nRUN apk add --no-cache nftables\n";

/// Docker's bridge option that forbids traffic between two containers on
/// the same bridge. The node still reaches every container, because it
/// speaks from the host side of the bridge.
const ICC_OPTION: &str = "com.docker.network.bridge.enable_icc";

/// How a cell stop treats its container.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Release {
    /// An idle eviction: keep the container under its inactivity timer.
    Keep,
    /// Ownership leaves this node, or the cell is reset: destroy it.
    Destroy,
}

/// How long a container outlives its cell's idle eviction when the object
/// never set an inactivity timeout: Cloudflare stops it "shortly after the
/// Durable Object becomes inactive", and an idle eviction is that moment.
const DEFAULT_INACTIVITY: Duration = Duration::from_secs(10);

/// Environment every container sees. The values mirror workerd's local
/// engine: applications read the names, never the values.
const DEFAULT_ENV: &[&str] = &[
    "CLOUDFLARE_COUNTRY_A2=XX",
    "CLOUDFLARE_DEPLOYMENT_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
    "CLOUDFLARE_LOCATION=loc01",
    "CLOUDFLARE_REGION=REGN",
    "CLOUDFLARE_APPLICATION_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
];

#[derive(Default)]
pub struct StartParams {
    pub entrypoint: Option<Vec<String>>,
    pub env: Vec<(String, String)>,
    pub enable_internet: bool,
    pub labels: Vec<(String, String)>,
    /// `start({ image })`: one of the class's images.
    pub image: Option<String>,
    /// `start({ containerSnapshot })`: refused, snapshots are not carried out.
    pub snapshot: Option<String>,
    /// `start({ instance })`: `(vcpu, memory bytes)` for this run, over the class's.
    pub instance: Option<(f64, u64)>,
}

#[derive(Default)]
struct CellState {
    running: bool,
    /// Where the node dials the container: the bridge address on Linux,
    /// the published loopback ports elsewhere.
    address: Address,
    inactivity: Option<Duration>,
    /// The pending destroy after an idle eviction. Dropping it cancels.
    sweeper: Option<asyncrt::TaskHandle<()>>,
    /// Bumped per start so a wait from a previous run cannot report for
    /// this one.
    run: u64,
    /// The network the current run joined, and whether it has the Internet.
    network: Option<String>,
    internet: bool,
    /// The outbound intercepts (`container_egress`): registered before or
    /// during a run, dropped when it ends.
    egress: Vec<crate::container_egress::Mapping>,
    /// Whether the node's CA is in the current run's filesystem.
    ca_written: bool,
    /// What `inspect()` answers for the current run: its image and labels.
    started: Option<(String, Vec<(String, String)>)>,
}

impl CellState {
    /// A run ended: what lasts until the container stops goes with it.
    fn ended(&mut self) {
        self.running = false;
        self.address = Address::None;
        self.egress.clear();
        self.ca_written = false;
        self.started = None;
    }
}

#[derive(Clone, Debug, Default)]
enum Address {
    #[default]
    None,
    Ip(String),
    Published(HashMap<u16, u16>),
}

pub struct CellContainer {
    scope: String,
    name: String,
    spec: Arc<ContainerSpec>,
    state: Mutex<CellState>,
    /// Processes `exec()` started in this container. An object drops one
    /// after `output()`; the rest go with the container.
    processes: Mutex<Vec<u64>>,
    /// The exit of the current run, `None` while it runs. `Some(Err)` is
    /// an engine failure the wait could not attribute to the process.
    /// Written with `send_replace`: a plain `send` discards the value
    /// while nobody subscribes, and `monitor()` usually subscribes late.
    exit: watch::Sender<Option<(u64, Result<i64, String>)>>,
}

impl CellContainer {
    pub fn running(&self) -> bool {
        self.state.lock().unwrap().running
    }

    /// `host:port` for `getTcpPort(port)`.
    pub fn address(&self, port: u16) -> Result<String, String> {
        let state = self.state.lock().unwrap();
        if !state.running {
            return Err("the container is not running".to_string());
        }
        match &state.address {
            Address::Ip(ip) => Ok(format!("{ip}:{port}")),
            Address::Published(ports) => ports
                .get(&port)
                .map(|host| format!("127.0.0.1:{host}"))
                .ok_or_else(|| {
                    format!(
                        "The container is not listening on port {port}: on this platform a port \
                         must be declared with EXPOSE in the image"
                    )
                }),
            Address::None => Err(format!("The container is not listening on port {port}")),
        }
    }

    pub fn set_inactivity(&self, duration: Duration) {
        self.state.lock().unwrap().inactivity = Some(duration);
    }

    /// Open the next run, synchronously, before the start is even queued.
    /// The object's `start()` returns at once and its `monitor()` follows
    /// immediately, so the run they both mean must exist before either
    /// effect runs, or the monitor would find the previous run's exit and
    /// report the new container dead on arrival.
    pub fn begin_run(&self) -> u64 {
        let mut state = self.state.lock().unwrap();
        state.run += 1;
        state.running = true;
        state.address = Address::None;
        let run = state.run;
        drop(state);
        self.exit.send_replace(None);
        run
    }

    /// `inspect()`: the running container's image and labels.
    pub fn inspect(&self) -> Option<(String, Vec<(String, String)>)> {
        let state = self.state.lock().unwrap();
        if !state.running {
            return None;
        }
        Some(state.started.clone().unwrap_or_default())
    }

    /// Whether `exec()` started process `id` in this container.
    pub fn owns_process(&self, id: u64) -> bool {
        self.processes.lock().unwrap().contains(&id)
    }

    /// The run `monitor()` waits on: the newest one.
    pub fn current_run(&self) -> u64 {
        self.state.lock().unwrap().run
    }
}

pub struct ContainerEngine {
    /// See `Config::runtime`.
    runtime: Option<String>,
    /// See `Config::dns`.
    dns: Vec<String>,
    /// The absolute path of the container resolv.conf this engine wrote and
    /// bind-mounts; `None` when it could not be written.
    resolv_conf: Option<PathBuf>,
    docker: Docker,
    node: String,
    bucket: Option<crate::bucket::Bucket>,
    /// Per-image load lock, so two cells of one class starting together
    /// load the tar once.
    /// Per image reference, its engine ID once loaded and checked.
    images: Mutex<HashMap<String, Arc<tokio::sync::Mutex<Option<String>>>>>,
    /// An image whose tar failed its check, and when: its starts fail with
    /// the same error for `IMAGE_REFUSED_FOR` rather than download it again.
    refused_images: Mutex<HashMap<String, (std::time::Instant, String)>>,
    cells: Mutex<HashMap<String, Arc<CellContainer>>>,
    networks: tokio::sync::Mutex<Option<(String, String)>>,
    /// Whether this process has installed the fence on the node's bridges.
    fenced: tokio::sync::Mutex<bool>,
    data_dir: PathBuf,
    /// The node's pack cache and each container's pack directories.
    packs: Arc<crate::container_packs::PackStore>,
    /// Each egress network's gateway and the resolv.conf that names it,
    /// on a node that reaches its bridges.
    gateways: Mutex<HashMap<String, (std::net::Ipv4Addr, PathBuf)>>,
}

/// What the runtime told this module about the node: set once at start.
struct Config {
    node: String,
    bucket: Option<crate::bucket::Bucket>,
    /// `CELLD_CONTAINER_RUNTIME`: the OCI runtime every container starts
    /// under, such as `runsc` (gVisor) or `kata` (a VM). `None` is the
    /// daemon's default, which is `runc` unless the operator changed it. A
    /// class can override it, see `ContainerSpec::runtime`.
    runtime: Option<String>,
    /// `CELLD_CONTAINER_DNS`: the resolvers a container gets, overriding
    /// `DEFAULT_CONTAINER_DNS`. Empty takes the default when a runtime is in
    /// use and the daemon's otherwise.
    dns: Vec<String>,
    /// The node's state directory. celld writes the container resolv.conf
    /// here and bind-mounts it, so the path must be the same on the host as
    /// celld sees it; a self-hosted node runs celld as a host process, and
    /// the lab mounts the directory one-to-one.
    data_dir: PathBuf,
}

static CONFIG: RwLock<Option<Config>> = RwLock::new(None);
/// The deployment's container classes. Replaced on every generation swap;
/// a running container keeps the spec it started with.
static SPECS: RwLock<Vec<Arc<ContainerSpec>>> = RwLock::new(Vec::new());
/// The engine, connected on first use. A node whose deployment declares no
/// container class never opens the socket.
static ENGINE: tokio::sync::OnceCell<Arc<ContainerEngine>> = tokio::sync::OnceCell::const_new();

pub fn configure(node: String, bucket: Option<crate::bucket::Bucket>, data_dir: PathBuf) {
    let runtime = std::env::var("CELLD_CONTAINER_RUNTIME")
        .ok()
        .filter(|runtime| !runtime.is_empty());
    let dns = std::env::var("CELLD_CONTAINER_DNS")
        .unwrap_or_default()
        .split(',')
        .map(|resolver| resolver.trim().to_string())
        .filter(|resolver| !resolver.is_empty())
        .collect();
    *CONFIG.write().unwrap() = Some(Config {
        node,
        bucket,
        runtime,
        dns,
        data_dir,
    });
}

/// inKibra Cell: whether the node dials a container at its bridge address.
/// Off Linux it cannot, and upstream publishes the ports instead; with
/// `CELLD_CONTAINER_PUBLISH` a Linux node does the same, for an engine
/// whose bridges it cannot reach (Docker Desktop, where the engine runs in
/// a virtual machine beside the node). Development only: published ports
/// need the open network, so `enableInternet: false` is not enforced.
fn bridge_reachable() -> bool {
    cfg!(target_os = "linux") && std::env::var_os("CELLD_CONTAINER_PUBLISH").is_none()
}

pub fn install_specs(specs: Vec<ContainerSpec>) {
    *SPECS.write().unwrap() = specs.into_iter().map(Arc::new).collect();
}

pub fn spec(class: &str) -> Option<Arc<ContainerSpec>> {
    SPECS
        .read()
        .unwrap()
        .iter()
        .find(|spec| spec.class_name == class)
        .cloned()
}

/// The engine, connecting on the first call. A failure is returned rather
/// than cached, so a daemon that comes up later is found by the next call.
pub async fn engine() -> anyhow::Result<Arc<ContainerEngine>> {
    ENGINE
        .get_or_try_init(|| async {
            let (node, bucket, runtime, dns, data_dir) = {
                let config = CONFIG.read().unwrap();
                let config = config.as_ref().ok_or_else(|| {
                    anyhow!("the container engine is not configured on this node")
                })?;
                (
                    config.node.clone(),
                    config.bucket.clone(),
                    config.runtime.clone(),
                    config.dns.clone(),
                    config.data_dir.clone(),
                )
            };
            let docker = Docker::discover().ok_or_else(|| {
                anyhow!(
                    "no container engine: set DOCKER_HOST to a unix socket, or run a Docker or \
                     Podman daemon on this node"
                )
            })?;
            let engine = Arc::new(
                ContainerEngine::connect(docker, node, bucket, runtime, dns, data_dir).await?,
            );
            engine.clone().sweep_dead_nodes();
            engine.clone().watch_lease();
            Ok(engine)
        })
        .await
        .cloned()
}

/// The engine only if a previous call connected it.
pub fn engine_if_ready() -> Option<Arc<ContainerEngine>> {
    ENGINE.get().cloned()
}

/// Destroy every container of this node at process exit. A preserve
/// shutdown (`celld dev` on Ctrl-C) keeps its cells resident and stops
/// none of them, and a handoff cut by the deadline leaves cells behind
/// too; without this their containers ran on until the next start of the
/// same node reaped them, invisible to the object that owned them.
/// The latest node-lease expiry this node published (wall ms; 0: none
/// yet). Peers may take this node's cells, and start their containers,
/// from that instant: every container here must be gone before it.
static LEASE_EXPIRES_MS: AtomicU64 = AtomicU64::new(0);

/// A lease write landed: peers treat this node as live until `expires_ms`.
pub fn note_lease(expires_ms: u64) {
    LEASE_EXPIRES_MS.fetch_max(expires_ms, Ordering::Relaxed);
}

/// How long before its lease expires a node that has not renewed it stops
/// its containers: a peer may start the same object's container the
/// instant the lease expires, and never two may run. The renewal runs
/// every third of the TTL, so a healthy node never comes this close.
fn lease_margin_ms() -> u64 {
    let ttl = std::env::var("CELLD_TTL_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(10_000);
    (ttl * 3 / 10).max(500)
}

/// How long an image whose load failed is refused before it is tried again.
const IMAGE_REFUSED_FOR: Duration = Duration::from_secs(60);

/// How long the watchdog's stop of one container, and its reap, may take.
const LEASE_STOP_DEADLINE: Duration = Duration::from_secs(2);

/// Whether this node may run containers now: it holds a lease that is not
/// within the margin of its expiry.
fn lease_allows_containers() -> bool {
    let expires = LEASE_EXPIRES_MS.load(Ordering::Relaxed);
    expires == 0 || (asyncrt::wall_ms() as u64) + lease_margin_ms() < expires
}

/// Stop every container of this node, from a process that is about to
/// exit (a self-fence, a fatal error): bounded, on a thread of its own, so
/// it works from any context. Peers take the cells over once the lease
/// lapses; the containers must not outlive the process that owned them.
pub fn kill_all_before_exit(timeout: Duration) {
    let Some(engine) = engine_if_ready() else {
        return;
    };
    let (done, wait) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new()
        .name("celld-container-exit".into())
        .spawn(move || {
            if let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                let _ = runtime.block_on(engine.reap());
            }
            let _ = done.send(());
        });
    if spawned.is_ok() {
        let _ = wait.recv_timeout(timeout);
    }
}

/// The fleet this node belongs to, as a container label: its store (the
/// fleet URL: its bucket and prefix) and its name, hashed. Fleets share an
/// engine (a developer's machine runs several), and node names repeat
/// between fleets, so a node removes only containers its own fleet started.
/// (Not the endpoint: one fleet's nodes may reach its bucket by different
/// ones, a VPC endpoint and a public one.)
fn fleet_label() -> String {
    use sha2::Digest;
    let part = |name: &str| std::env::var(name).unwrap_or_default();
    let identity = [part("INKIBRA_CELL_FLEET"), part("INKIBRA_CELL_FLEET_NAME")].join("\n");
    format!("{:x}", sha2::Sha256::digest(identity.as_bytes()))[..32].to_string()
}

/// The label filter for this fleet's containers of `node`.
fn own_containers(node: &str) -> String {
    json!({ "label": [format!("celld.node={node}"), format!("celld.fleet={}", fleet_label())] })
        .to_string()
}

/// Remove what a previous process of `node` left running on the engine (a
/// crash or a kill with the machine alive), before the node serves: its
/// cells may be anywhere by now, and an object never has two containers.
/// (The engine's own connect reaps too; this runs before anything else.)
pub async fn reap_at_start(node: &str) {
    let Some(docker) = Docker::discover() else {
        return;
    };
    let filters = own_containers(node);
    let path = format!(
        "/containers/json?all=true&filters={}",
        percent_encoding::utf8_percent_encode(&filters, percent_encoding::NON_ALPHANUMERIC)
    );
    let Ok(reply) = docker.call("GET", &path, None).await else {
        return;
    };
    let Ok(list) = reply.json() else {
        return;
    };
    for entry in list.as_array().into_iter().flatten() {
        if let Some(id) = entry.get("Id").and_then(Value::as_str) {
            let _ = docker
                .call("DELETE", &format!("/containers/{id}?force=true"), None)
                .await;
            tracing::info!(event = "container_reaped_at_start", %node, container = %id);
        }
    }
}

pub async fn shutdown() {
    let Some(engine) = engine_if_ready() else {
        return;
    };
    if let Err(error) = engine.reap().await {
        tracing::warn!(
            event = "container_shutdown_reap_failed",
            error = %format!("{error:#}"),
            "containers of this node may still be running"
        );
    }
}

/// Connect and load every image of the installed specs, ahead of the
/// first cell that needs one. Failures are logged: a node without an
/// engine still serves every other class, and the container class fails
/// at its first `start()` with the same message.
pub async fn prewarm() {
    let engine = match engine().await {
        Ok(engine) => engine,
        Err(error) => {
            tracing::warn!(error = %format!("{error:#}"), "containers are unavailable on this node");
            return;
        }
    };
    // Without its fence no container starts here (each start retries it),
    // and no release's image is loaded until the fence stands.
    if let Err(error) = engine.ensure_fence().await {
        tracing::warn!(
            error = %format!("{error:#}"),
            "the container bridges are not fenced; no container starts on this node"
        );
        return;
    }
    let specs = SPECS.read().unwrap().clone();
    for spec in specs {
        if let Err(error) = engine.ensure_image(&spec.image).await {
            tracing::warn!(
                class = %spec.class_name,
                image = %spec.image,
                error = %format!("{error:#}"),
                "container image is unavailable"
            );
        }
    }
}

impl ContainerEngine {
    /// Connect to the engine and reap every container a previous process
    /// of this node left behind. A restarted node cannot know which of its
    /// containers still belong to cells it will own again, and a container
    /// whose object has lost track of it is a leak, so a restart starts
    /// clean. The next `start()` of each object creates a fresh one.
    pub async fn connect(
        docker: Docker,
        node: String,
        bucket: Option<crate::bucket::Bucket>,
        runtime: Option<String>,
        dns: Vec<String>,
        data_dir: PathBuf,
    ) -> anyhow::Result<Self> {
        // Write the resolv.conf once, to bind into every container that runs
        // under a non-default runtime. gVisor cannot reach Docker's embedded
        // resolver, so a bind-mounted file with a public resolver, which the
        // fence permits, is the only resolv.conf the container can use.
        let resolvers: Vec<String> = if dns.is_empty() {
            DEFAULT_CONTAINER_DNS
                .iter()
                .map(|r| r.to_string())
                .collect()
        } else {
            dns.clone()
        };
        let resolv_conf = {
            let path = data_dir.join("container-resolv.conf");
            let body: String = resolvers
                .iter()
                .map(|resolver| format!("nameserver {resolver}\n"))
                .collect();
            let fs = asyncrt::fs();
            match fs
                .create_dir_all(&data_dir)
                .and_then(|()| fs.write(&path, body.as_bytes()))
            {
                Ok(()) => Some(path),
                Err(error) => {
                    tracing::warn!(event = "container_resolv_write_failed", %error);
                    None
                }
            }
        };
        let engine = Self {
            docker,
            node,
            bucket,
            runtime,
            dns,
            resolv_conf,
            images: Mutex::new(HashMap::new()),
            refused_images: Mutex::new(HashMap::new()),
            cells: Mutex::new(HashMap::new()),
            networks: tokio::sync::Mutex::new(None),
            fenced: tokio::sync::Mutex::new(false),
            packs: Arc::new(crate::container_packs::PackStore::new(&data_dir)),
            data_dir,
            gateways: Mutex::new(HashMap::new()),
        };
        engine.reap().await?;
        Ok(engine)
    }

    /// Stop every container once the node's lease comes within the margin
    /// of expiring unrenewed (a partition from the bucket, a stalled
    /// process): the node is about to lose its cells, and their containers
    /// must be gone before a peer can start new ones. Checked twice a
    /// second; a start in that window is refused (`create_and_start`).
    fn watch_lease(self: Arc<Self>) {
        asyncrt::spawn(async move {
            let mut reported_for = 0u64;
            loop {
                asyncrt::sleep(Duration::from_millis(500)).await;
                let expires = LEASE_EXPIRES_MS.load(Ordering::Relaxed);
                if expires == 0 || lease_allows_containers() {
                    continue;
                }
                // On every tick within the margin, not once: a start in
                // flight may have put a container up since the last.
                let stopped = self.stop_all(LEASE_STOP_DEADLINE).await;
                if reported_for != expires || stopped > 0 {
                    tracing::warn!(
                        event = "container_lease_watchdog",
                        containers = stopped,
                        lease_expires_ms = expires,
                        "the node lease is about to lapse unrenewed: stopping its containers"
                    );
                    reported_for = expires;
                }
            }
        })
        .detach();
    }

    /// Stop every container of this node at once, each kill bounded by
    /// `deadline`, then reap what the engine still runs under its name.
    /// Answers how many it found running.
    async fn stop_all(&self, deadline: Duration) -> usize {
        let running: Vec<Arc<CellContainer>> = self
            .cells
            .lock()
            .unwrap()
            .values()
            .filter(|cell| cell.running())
            .cloned()
            .collect();
        let count = running.len();
        futures_util::future::join_all(
            running
                .iter()
                .map(|cell| asyncrt::timeout(deadline, self.destroy(cell))),
        )
        .await;
        let _ = asyncrt::timeout(deadline, self.reap()).await;
        count
    }

    /// Remove the containers of nodes that died on this engine. On a fleet
    /// each node has its own engine and a lost node takes its containers
    /// with it; where nodes share one (development, a test fleet), a node
    /// that is killed would leave its containers running until it started
    /// again. Every minute (`CELLD_CONTAINER_SWEEP_S`), a container of
    /// this node's fleet (`celld.fleet`: another fleet's nodes are not in
    /// this one's bucket) labelled with a node whose lease is not live, and older than two
    /// periods (a node that just started may not be in the sample yet), is
    /// removed. Its objects already start
    /// elsewhere: the owner record moved with the lease.
    fn sweep_dead_nodes(self: Arc<Self>) {
        let Some(bucket) = self.bucket.clone() else {
            return;
        };
        // `CELLD_CONTAINER_SWEEP_S`: the period (60 s); a drill shortens it.
        let period = std::env::var("CELLD_CONTAINER_SWEEP_S")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|seconds| *seconds > 0)
            .unwrap_or(60);
        asyncrt::spawn(async move {
            loop {
                asyncrt::sleep(Duration::from_secs(period)).await;
                if let Err(error) = self.reap_dead_nodes(&bucket, 2 * period as i64).await {
                    tracing::warn!(event = "container_dead_node_sweep_failed", error = %format!("{error:#}"));
                }
            }
        })
        .detach();
    }

    async fn reap_dead_nodes(
        &self,
        bucket: &crate::bucket::Bucket,
        min_age_s: i64,
    ) -> anyhow::Result<usize> {
        let filters = json!({ "label": ["celld.cell", format!("celld.fleet={}", fleet_label())] })
            .to_string();
        let list = self
            .docker
            .expect(
                "GET",
                &format!(
                    "/containers/json?all=true&filters={}",
                    percent_encoding::utf8_percent_encode(
                        &filters,
                        percent_encoding::NON_ALPHANUMERIC
                    )
                ),
                None,
                "list containers",
            )
            .await?
            .json()?;
        let now_s = asyncrt::wall_ms() / 1000;
        let candidates: Vec<(String, String)> = list
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                let node = entry.pointer("/Labels/celld.node")?.as_str()?.to_string();
                let created = entry.get("Created")?.as_i64()?;
                (node != self.node && now_s - created > min_age_s)
                    .then(|| Some((entry.get("Id")?.as_str()?.to_string(), node)))?
            })
            .collect();
        if candidates.is_empty() {
            return Ok(0);
        }
        // Only this fleet's containers are candidates (the label): its
        // bucket is the authority on which of its nodes are live.
        let live = crate::dead_node_gc::live_nodes(bucket, asyncrt::wall_ms() as u64).await;
        if live.is_empty() {
            // An empty sample is an unreadable one, not a dead fleet.
            return Ok(0);
        }
        let mut reaped = 0;
        for (id, node) in candidates {
            if live.contains(&node) {
                continue;
            }
            let _ = self
                .docker
                .call("DELETE", &format!("/containers/{id}?force=true"), None)
                .await;
            tracing::info!(event = "container_dead_node_reaped", %node, container = %id);
            reaped += 1;
        }
        Ok(reaped)
    }

    pub fn socket(&self) -> &std::path::Path {
        self.docker.socket()
    }

    async fn reap(&self) -> anyhow::Result<()> {
        let filters = own_containers(&self.node);
        let reply = self
            .docker
            .expect(
                "GET",
                &format!(
                    "/containers/json?all=true&filters={}",
                    percent_encoding::utf8_percent_encode(
                        &filters,
                        percent_encoding::NON_ALPHANUMERIC
                    )
                ),
                None,
                "list containers",
            )
            .await?;
        let list = reply.json()?;
        // All at once: this runs when the node must be rid of them now.
        let paths: Vec<String> = list
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry.get("Id").and_then(Value::as_str))
            .map(|id| format!("/containers/{id}?force=true"))
            .collect();
        futures_util::future::join_all(
            paths
                .iter()
                .map(|path| self.docker.call("DELETE", path, None)),
        )
        .await;
        Ok(())
    }

    /// Make the class's image present in the engine, loading it from the
    /// bucket when it is not. Idempotent and serialized per image.
    // Staging an image for the engine is node plumbing beside the daemon
    // socket, outside the execution boundary (as `docker.rs` is).
    #[allow(clippy::disallowed_methods)]
    pub async fn ensure_image(&self, image: &str) -> anyhow::Result<String> {
        let digest = image_digest(image)?.to_string();
        let lock = self
            .images
            .lock()
            .unwrap()
            .entry(image.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(None)))
            .clone();
        let mut loaded = lock.lock().await;
        if let Some(id) = loaded.as_ref() {
            return Ok(id.clone());
        }
        if let Some((at, error)) = self.refused_images.lock().unwrap().get(image) {
            if at.elapsed() < IMAGE_REFUSED_FOR {
                return Err(anyhow!("{error}"));
            }
        }
        // Under its reference already, as this node tagged it after its
        // own check of the load (now, or recorded by an earlier process).
        // Anything else under the name (a peer's tag on a shared engine) is
        // checked against the tar below before it is used.
        let present = self.image_id(image).await?;
        if let Some(id) = &present {
            if self.verified_image(&digest, id) {
                tracing::info!(image, "container image present in the engine");
                *loaded = Some(id.clone());
                return Ok(id.clone());
            }
        }
        let bucket = self
            .bucket
            .as_ref()
            .ok_or_else(|| anyhow!("image {image} is not present in the container engine"))?;
        let key = image_key(image)?;
        // Streamed from the bucket to the node's disk (an image never has to
        // fit in memory), checked, then streamed into the engine.
        let parts = bucket.get_stream(&key).await?.ok_or_else(|| {
            anyhow!("image {image} is not in the bucket at {key}; run `celld deploy`")
        })?;
        let incoming = self.data_dir.join("images-incoming");
        let path = incoming.join(format!("{:016x}.tar", rand::random::<u64>()));
        let outcome = async {
            tokio::fs::create_dir_all(&incoming).await?;
            let mut file = tokio::fs::File::create(&path).await?;
            let mut parts = parts;
            let mut bytes = 0u64;
            while let Some(part) = parts.next().await {
                let part = part?;
                bytes += part.len() as u64;
                file.write_all(&part).await?;
            }
            file.flush().await?;
            drop(file);
            // The tar holds the digest's image and sets no name: the
            // bucket is every deployment's, and one release must not
            // stand in for another's image, or for the fence.
            let checked = path.clone();
            let expected = digest.clone();
            let ids =
                tokio::task::spawn_blocking(move || check_image_tar(&checked, &expected)).await??;
            if let Some(id) = &present {
                // What the engine holds under the name is the tar's image:
                // its ID, or one of its image manifests (a rebuild of the
                // same image differs only in its attestations' index).
                if ids.contains(id) || self.image_manifests(id).await?.iter().any(|m| ids.contains(m)) {
                    return anyhow::Ok(id.clone());
                }
                // Not the digest's image: the name is taken from it.
                tracing::warn!(image, %id, "an image under this reference is not its digest's: untagged");
                self.docker
                    .expect(
                        "DELETE",
                        &format!("/images/{image}?noprune=true&force=true"),
                        None,
                        "untag image",
                    )
                    .await?;
            }
            let file = tokio::fs::File::open(&path).await?;
            let parts = tokio_util::io::ReaderStream::with_capacity(file, 1 << 20)
                .map(|part| part.map_err(anyhow::Error::from))
                .boxed();
            let reply = self
                .docker
                .post_stream("/images/load?quiet=true", parts, "load image")
                .await?;
            let answer = String::from_utf8_lossy(&reply.body).into_owned();
            let id = loaded_image_id(&answer).ok_or_else(|| {
                anyhow!(
                    "load image {image}: the engine named no image ID: {}",
                    answer.trim_end()
                )
            })?;
            anyhow::ensure!(
                ids.contains(&id),
                "load image {image}: the engine loaded {id}, which its tar does not answer for"
            );
            tracing::info!(image, bytes, %id, "container image loaded from the bucket");
            anyhow::Ok(id)
        }
        .await;
        let _ = tokio::fs::remove_file(&path).await;
        let id = match outcome {
            Ok(id) => id,
            Err(error) => {
                self.refused_images.lock().unwrap().insert(
                    image.to_string(),
                    (std::time::Instant::now(), format!("{error:#}")),
                );
                return Err(error);
            }
        };
        anyhow::ensure!(
            self.image_id(&id).await?.as_deref() == Some(id.as_str()),
            "image {image} ({id}) is not in the engine after its load"
        );
        // Tagged by its verified ID, and recorded as this node's.
        self.docker
            .expect(
                "POST",
                &format!("/images/{id}/tag?repo=celld-image&tag={digest}&force=true"),
                None,
                "tag image",
            )
            .await?;
        self.record_verified_image(&digest, &id);
        *loaded = Some(id.clone());
        Ok(id)
    }

    /// Whether `id` is what this node verified `digest`'s image as: the
    /// digest itself (a classic store's ID), or an ID a verified load of it
    /// reported (the containerd store's), kept in the node's directory.
    /// The digests of the image manifests the engine holds for an image
    /// (the containerd store's `Manifests`; none on a classic store).
    async fn image_manifests(&self, id: &str) -> anyhow::Result<Vec<String>> {
        let reply = self
            .docker
            .call("GET", &format!("/images/{id}/json?manifests=true"), None)
            .await?;
        if !reply.status.is_success() {
            return Ok(Vec::new());
        }
        Ok(reply
            .json()?
            .get("Manifests")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|manifest| manifest.get("Kind").and_then(Value::as_str) == Some("image"))
            .filter_map(|manifest| {
                manifest
                    .get("ID")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .collect())
    }

    fn verified_image(&self, digest: &str, id: &str) -> bool {
        id == format!("sha256:{digest}")
            || self.verified_images().get(digest).map(String::as_str) == Some(id)
    }

    fn verified_images(&self) -> HashMap<String, String> {
        asyncrt::fs()
            .read(&self.data_dir.join("images-verified.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn record_verified_image(&self, digest: &str, id: &str) {
        let mut verified = self.verified_images();
        verified.insert(digest.to_string(), id.to_string());
        let path = self.data_dir.join("images-verified.json");
        if let Err(error) =
            asyncrt::fs().write(&path, &serde_json::to_vec(&verified).unwrap_or_default())
        {
            tracing::warn!(%error, "record a verified image");
        }
    }

    /// The two bridges every container joins: one with egress, one
    /// without. Docker implements an internal network by omitting the
    /// masquerade rule and the default route; the node still reaches the
    /// bridge address, which is all ingress needs.
    async fn networks(&self) -> anyhow::Result<(String, String)> {
        let mut guard = self.networks.lock().await;
        if let Some(names) = guard.as_ref() {
            return Ok(names.clone());
        }
        let [(open, open_bridge), (offline, offline_bridge)] = network_names(&self.node);
        // On a node that publishes ports the offline network is Docker's
        // internal kind. A node that reaches its bridges routes egress
        // through its proxy, which needs a route to it from every
        // container; its fence forwards nothing from the offline bridge.
        let internal_offline = !bridge_reachable();
        for (name, bridge, internal) in [
            (&open, &open_bridge, false),
            (&offline, &offline_bridge, internal_offline),
        ] {
            // A bridge keeps the options it was created with, so one from
            // before containers were isolated from each other is replaced.
            // The replacement fails while a container is attached, which a
            // node start after its reap never has; a failure keeps the old
            // bridge and says so rather than refusing every container.
            let current = self
                .docker
                .call("GET", &format!("/networks/{name}"), None)
                .await?;
            if current.status.is_success() {
                let network = current.json().ok().unwrap_or(Value::Null);
                let current_options = network.get("Options").cloned().unwrap_or(Value::Null);
                let option = |key: &str| current_options.get(key).and_then(Value::as_str);
                let same_kind = network.get("Internal").and_then(Value::as_bool) == Some(internal);
                if option(ICC_OPTION) == Some("false")
                    && option(BRIDGE_NAME_OPTION) == Some(bridge.as_str())
                    && same_kind
                {
                    continue;
                }
                let removed = self
                    .docker
                    .call("DELETE", &format!("/networks/{name}"), None)
                    .await?;
                if !removed.status.is_success() {
                    tracing::warn!(
                        network = %name,
                        error = %removed.message(),
                        "the container bridge predates container isolation and is in use; \
                         containers on it can reach each other until the node restarts idle"
                    );
                    continue;
                }
            }
            let reply = self
                .docker
                .call(
                    "POST",
                    "/networks/create",
                    Some(json!({
                        "Name": name,
                        "Driver": "bridge",
                        "Internal": internal,
                        "Labels": { "celld.node": self.node },
                        "Options": {
                            ICC_OPTION: "false",
                            BRIDGE_NAME_OPTION: bridge,
                        },
                    })),
                )
                .await?;
            // 409: it exists, which is the steady state.
            if !reply.status.is_success() && reply.status.as_u16() != 409 {
                return Err(anyhow!(
                    "create network {name} failed with [{}] {}",
                    reply.status.as_u16(),
                    reply.message()
                ));
            }
        }
        if bridge_reachable() {
            for name in [&open, &offline] {
                self.serve_egress(name).await?;
            }
        }
        let names = (open, offline);
        *guard = Some(names.clone());
        Ok(names)
    }

    /// Serve the egress proxy and resolver on a network's gateway, and
    /// write the resolv.conf its containers get, which names the gateway.
    async fn serve_egress(&self, network: &str) -> anyhow::Result<()> {
        let info = self
            .docker
            .expect(
                "GET",
                &format!("/networks/{network}"),
                None,
                "inspect network",
            )
            .await?
            .json()?;
        let gateway = info
            .pointer("/IPAM/Config")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find_map(|config| {
                config
                    .get("Gateway")
                    .and_then(Value::as_str)?
                    .parse::<std::net::Ipv4Addr>()
                    .ok()
            })
            .ok_or_else(|| anyhow!("network {network} has no IPv4 gateway"))?;
        let path = self
            .data_dir
            .join(format!("container-resolv-{network}.conf"));
        let fs = asyncrt::fs();
        fs.create_dir_all(&self.data_dir)
            .and_then(|()| fs.write(&path, format!("nameserver {gateway}\n").as_bytes()))
            .with_context(|| format!("write {}", path.display()))?;
        crate::container_egress::serve(Arc::new(EgressNode), gateway)
            .await
            .with_context(|| {
                format!(
                    "serve container egress on {gateway} ({network}): this node cannot bind its \
                     container bridge's gateway; with an engine in a virtual machine beside the \
                     node (Docker Desktop), set CELLD_CONTAINER_PUBLISH"
                )
            })?;
        self.gateways
            .lock()
            .unwrap()
            .insert(network.to_string(), (gateway, path));
        tracing::info!(event = "container_egress_serving", %network, %gateway);
        Ok(())
    }

    /// The image the fence runs: the node's own, never a release's (it runs
    /// with the host's network and `NET_ADMIN`). `CELLD_FENCE_IMAGE` pins
    /// one by digest (`repo@sha256:...`), pulled if the engine lacks it;
    /// without it the node builds its own from `FENCE_DOCKERFILE`. Answers
    /// the image ID, so nothing re-tagged later can stand in for it.
    async fn fence_image(&self) -> anyhow::Result<String> {
        if let Ok(pinned) = std::env::var("CELLD_FENCE_IMAGE") {
            anyhow::ensure!(
                pinned.split_once("@sha256:").is_some_and(|(_, hex)| {
                    hex.len() == 64
                        && hex
                            .bytes()
                            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
                }),
                "CELLD_FENCE_IMAGE must pin its image by digest (repo@sha256:...), not {pinned}"
            );
            if !self.image_id(&pinned).await?.is_some() {
                let (from, digest) = pinned.split_once('@').expect("checked above");
                let encode = |text: &str| {
                    percent_encoding::utf8_percent_encode(text, percent_encoding::NON_ALPHANUMERIC)
                        .to_string()
                };
                self.docker
                    .expect(
                        "POST",
                        &format!(
                            "/images/create?fromImage={}&tag={}",
                            encode(from),
                            encode(digest)
                        ),
                        None,
                        "pull the fence image",
                    )
                    .await?;
            }
            // The engine's answer carries the pinned digest: its ID (the
            // containerd store's) or one of its repository digests.
            let info = self
                .docker
                .expect(
                    "GET",
                    &format!("/images/{pinned}/json"),
                    None,
                    "inspect the fence image",
                )
                .await?
                .json()?;
            let id = info
                .get("Id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let wanted = &pinned[pinned.find("@sha256:").expect("checked above") + 1..];
            let pinned_digests = info
                .get("RepoDigests")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter_map(|repo_digest| repo_digest.split_once('@').map(|(_, digest)| digest));
            anyhow::ensure!(
                id == wanted || pinned_digests.into_iter().any(|digest| digest == wanted),
                "the fence image {pinned} resolves to {id}, which does not carry its digest"
            );
            return Ok(id);
        }
        // Built untagged: the image is the ID the build answers, which
        // nothing loaded or tagged later can stand in for.
        let context = crate::container_egress_tls::single_file_tar(
            "Dockerfile",
            FENCE_DOCKERFILE.as_bytes(),
            0o644,
        );
        let reply = self
            .docker
            .post_stream(
                "/build?q=1&rm=1&forcerm=1",
                futures_util::stream::once(async move { Ok(Bytes::from(context)) }).boxed(),
                "build the fence image",
            )
            .await?;
        let text = String::from_utf8_lossy(&reply.body);
        let id = built_image_id(&text)?;
        tracing::info!(event = "fence_image_built", %id, "the node built its own fence image");
        anyhow::ensure!(
            self.image_id(&id).await?.as_deref() == Some(id.as_str()),
            "the fence image {id} is not in the engine after its build"
        );
        Ok(id)
    }

    /// The TCP ports an image declares (`EXPOSE`).
    async fn exposed_ports(&self, image_id: &str) -> anyhow::Result<Vec<u16>> {
        let info = self
            .docker
            .expect(
                "GET",
                &format!("/images/{image_id}/json"),
                None,
                "inspect the image",
            )
            .await?
            .json()?;
        Ok(info
            .pointer("/Config/ExposedPorts")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(key, _)| key.strip_suffix("/tcp")?.parse::<u16>().ok())
            .collect())
    }

    /// The engine's ID for an image reference, or `None` when it has none.
    async fn image_id(&self, reference: &str) -> anyhow::Result<Option<String>> {
        let reply = self
            .docker
            .call("GET", &format!("/images/{reference}/json"), None)
            .await?;
        if !reply.status.is_success() {
            return Ok(None);
        }
        Ok(reply
            .json()?
            .get("Id")
            .and_then(Value::as_str)
            .map(str::to_string))
    }

    /// Install the fence on the node's bridges, once per process. Every
    /// container start waits on this and fails when it fails: a node that
    /// cannot fence its bridges runs no container, because an unfenced
    /// container can reach the node's internal listener and the cloud's
    /// metadata service. The rules live in the kernel and outlive this
    /// process; a restart re-applies them, which is idempotent.
    pub async fn ensure_fence(&self) -> anyhow::Result<()> {
        let mut fenced = self.fenced.lock().await;
        if *fenced {
            return Ok(());
        }
        let image = self.fence_image().await?;
        self.networks().await?;
        let rules = if bridge_reachable() {
            egress_fence_rules()
        } else {
            FENCE_RULES.to_string()
        };
        let body = json!({
            "Image": image,
            "Env": [format!("CELLD_NFT={rules}")],
            "Cmd": ["sh", "-c", "printf '%s' \"$CELLD_NFT\" | nft -f -"],
            "Labels": { "celld.node": self.node, "celld.fleet": fleet_label(), "celld.fence": "1" },
            "HostConfig": { "NetworkMode": "host", "CapAdd": ["NET_ADMIN"] },
        });
        let created = self
            .docker
            .expect(
                "POST",
                "/containers/create",
                Some(body),
                "create fence container",
            )
            .await?
            .json()?;
        let id = created
            .get("Id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("create fence container answered without an id"))?
            .to_string();
        let outcome = async {
            self.docker
                .expect(
                    "POST",
                    &format!("/containers/{id}/start"),
                    None,
                    "start fence container",
                )
                .await?;
            let waited = self
                .docker
                .expect(
                    "POST",
                    &format!("/containers/{id}/wait"),
                    None,
                    "wait fence container",
                )
                .await?
                .json()?;
            let code = waited
                .get("StatusCode")
                .and_then(Value::as_i64)
                .unwrap_or(-1);
            if code != 0 {
                let logs = self.logs(&id).await.unwrap_or_default();
                return Err(anyhow!(
                    "the fence container exited with {code}: {}",
                    logs.trim()
                ));
            }
            Ok(())
        }
        .await;
        let _ = self
            .docker
            .call("DELETE", &format!("/containers/{id}?force=true"), None)
            .await;
        outcome.context("fence the container bridges")?;
        tracing::info!(
            event = "container_bridges_fenced",
            bridges = network_names(&self.node)
                .iter()
                .map(|(_, bridge)| bridge.as_str())
                .collect::<Vec<_>>()
                .join(","),
            "containers can reach the Internet and nothing of the node's own"
        );
        *fenced = true;
        Ok(())
    }

    /// Both output streams of a stopped container, for an error message.
    async fn logs(&self, id: &str) -> anyhow::Result<String> {
        let reply = self
            .docker
            .expect(
                "GET",
                &format!("/containers/{id}/logs?stdout=true&stderr=true"),
                None,
                "container logs",
            )
            .await?;
        let mut text = Vec::new();
        let mut rest: &[u8] = &reply.body;
        while rest.len() >= 8 {
            let (_, length) = frame_header(rest[..8].try_into().unwrap());
            let end = (8 + length).min(rest.len());
            text.extend_from_slice(&rest[8..end]);
            rest = &rest[end..];
        }
        Ok(String::from_utf8_lossy(&text).into_owned())
    }

    /// The cell's container handle, adopting a container a previous
    /// activation on this node left running. Called at cell start for a
    /// class with a spec; the object's `running` reads the answer.
    pub async fn attach(&self, scope: &str, class: &str) -> anyhow::Result<Arc<CellContainer>> {
        let spec = spec(class).ok_or_else(|| anyhow!("class {class} has no container"))?;
        self.attach_spec(scope, spec).await
    }

    /// inKibra Cell: `attach` for a spec the caller holds. On a fleet a
    /// class's container is its release's, not the node's one deployment's.
    pub async fn attach_spec(
        &self,
        scope: &str,
        spec: Arc<ContainerSpec>,
    ) -> anyhow::Result<Arc<CellContainer>> {
        let cell = {
            let mut cells = self.cells.lock().unwrap();
            let cell = cells.entry(scope.to_string()).or_insert_with(|| {
                Arc::new(CellContainer {
                    scope: scope.to_string(),
                    name: container_name(&self.node, scope),
                    spec,
                    state: Mutex::new(CellState::default()),
                    processes: Mutex::new(Vec::new()),
                    exit: watch::channel(None).0,
                })
            });
            // A returning cell cancels the destroy its eviction armed.
            cell.state.lock().unwrap().sweeper = None;
            cell.clone()
        };
        let running = self.inspect_running(&cell).await?;
        // A container this handle did not start, left running by an
        // earlier owner of the name: give it a run so `monitor()` has an
        // exit to wait for. The run opens before the address lands, because
        // opening one clears it.
        let adopted = running.is_some() && !cell.running();
        if adopted {
            let run = cell.begin_run();
            self.watch_exit(&cell, run);
        }
        let mut state = cell.state.lock().unwrap();
        state.running = running.is_some();
        if let Some((_, network)) = &running {
            if state.network.is_none() {
                state.internet = network
                    .as_deref()
                    .is_some_and(|name| !name.ends_with("-offline") && name != "celld-internal");
                state.network = network.clone();
            }
        }
        state.address = running.map(|(address, _)| address).unwrap_or_default();
        drop(state);
        Ok(cell)
    }

    /// inKibra Cell: the scopes of the cells this node holds a container
    /// handle for (an environment that is stopped takes its containers with it).
    pub fn scopes(&self) -> Vec<String> {
        self.cells.lock().unwrap().keys().cloned().collect()
    }

    /// inKibra Cell: the scopes whose container runs now. Balancing leaves
    /// them on this node (a container cannot move with its cell).
    pub fn running_scopes(&self) -> std::collections::BTreeSet<String> {
        self.cells
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, cell)| cell.running())
            .map(|(scope, _)| scope.clone())
            .collect()
    }

    /// The cell's handle, if the cell started on this node.
    pub fn cell(&self, scope: &str) -> Option<Arc<CellContainer>> {
        self.cells.lock().unwrap().get(scope).cloned()
    }

    /// The memory the node's running containers reserve, summed over their
    /// instance-type caps. A cell whose container is not running reserves
    /// nothing: a stopped container holds no memory, and an idle eviction
    /// stops it before the sample would count it.
    pub fn reserved_memory_bytes(&self) -> u64 {
        self.cells
            .lock()
            .unwrap()
            .values()
            .filter(|cell| cell.running())
            .map(|cell| instance_memory_bytes(cell.spec.instance_type.as_deref()))
            .sum()
    }

    /// This node's running containers per class.
    fn running_instances_by_class(&self) -> std::collections::BTreeMap<String, u64> {
        let mut counts = std::collections::BTreeMap::new();
        for cell in self.cells.lock().unwrap().values() {
            if cell.running() {
                *counts.entry(cell.spec.class_name.clone()).or_insert(0) += 1;
            }
        }
        counts
    }

    /// Refuse a start that would put the class over its fleet-wide
    /// `max_instances`. The fleet count is this node's own running
    /// containers of the class, read live, plus every peer's count from the
    /// shared capacity sample; `begin_run` already marked the starting cell
    /// running, so the live count includes it. A class with no
    /// `max_instances`, or a node with no bucket to read the sample from as
    /// under `celld dev`, has no fleet ceiling. See
    /// [`crate::ownership_store::fleet_class_instances`] for the staleness
    /// the sample admits.
    async fn enforce_instance_ceiling(&self, cell: &CellContainer) -> anyhow::Result<()> {
        let Some(max) = cell.spec.max_instances else {
            return Ok(());
        };
        let class = &cell.spec.class_name;
        let here = self
            .cells
            .lock()
            .unwrap()
            .values()
            .filter(|other| other.running() && other.spec.class_name == *class)
            .count() as u64;
        let elsewhere = match &self.bucket {
            Some(bucket) => {
                crate::ownership_store::fleet_class_instances(bucket, class, &self.node).await
            }
            None => 0,
        };
        anyhow::ensure!(
            here + elsewhere <= max,
            // Cloudflare's runtime phrase, which `@cloudflare/containers`
            // recognizes (its NO_CONTAINER_INSTANCE_ERROR).
            "there is no container instance that can be provided to this durable object: \
             container class {class} is at its max_instances limit of {max} \
             ({here} on this node and {elsewhere} on other nodes)",
        );
        Ok(())
    }

    async fn inspect_running(
        &self,
        cell: &CellContainer,
    ) -> anyhow::Result<Option<(Address, Option<String>)>> {
        let reply = self
            .docker
            .call("GET", &format!("/containers/{}/json", cell.name), None)
            .await?;
        if reply.status.as_u16() == 404 {
            return Ok(None);
        }
        if !reply.status.is_success() {
            return Err(anyhow!(
                "inspect container failed with [{}] {}",
                reply.status.as_u16(),
                reply.message()
            ));
        }
        let info = reply.json()?;
        let running = info
            .pointer("/State/Running")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let network = info
            .pointer("/NetworkSettings/Networks")
            .and_then(Value::as_object)
            .and_then(|networks| networks.keys().next().cloned());
        Ok(running.then(|| (address_of(&info), network)))
    }

    /// Start the cell's container. The object's `start()` returns before
    /// this completes, as on Cloudflare; a failure surfaces through
    /// `monitor()`.
    /// Start the cell's container for the run `begin_run` opened. The
    /// object's `start()` returns before this completes, as on Cloudflare;
    /// a failure surfaces through `monitor()`.
    pub async fn start(
        &self,
        cell: &Arc<CellContainer>,
        run: u64,
        params: StartParams,
    ) -> anyhow::Result<()> {
        let started = self.create_and_start(cell, params).await;
        let address = match started {
            Ok(address) => address,
            Err(error) => {
                // `start()` is fire-and-forget for the object, and its
                // `monitor()` sees this error only if it was already
                // waiting; say it here too, or a start that fails fast
                // leaves no trace anywhere.
                tracing::warn!(
                    event = "container_start_failed",
                    cell = %cell.scope,
                    error = %format!("{error:#}"),
                    "the container did not start"
                );
                cell.state.lock().unwrap().ended();
                cell.exit
                    .send_replace(Some((run, Err(format!("{error:#}")))));
                return Err(error);
            }
        };
        let wants_ca = {
            let mut state = cell.state.lock().unwrap();
            state.running = true;
            state.address = address;
            bridge_reachable()
                && state
                    .egress
                    .iter()
                    .any(|m| m.protocol == crate::container_egress::Protocol::Https)
        };
        self.watch_exit(cell, run);
        if wants_ca {
            if let Err(error) = self.write_ca(cell).await {
                tracing::warn!(event = "container_ca_failed", cell = %cell.scope, error = %format!("{error:#}"));
            }
        }
        Ok(())
    }

    /// Register an outbound intercept (`interceptOutboundHttp`,
    /// `interceptOutboundHttps`; `all` is `interceptAllOutboundHttp`, which
    /// registers `0.0.0.0/0` and `::/0` on port 80, as workerd does).
    pub async fn intercept(
        &self,
        cell: &Arc<CellContainer>,
        protocol: crate::container_egress::Protocol,
        address: Option<&str>,
        target: Value,
    ) -> anyhow::Result<()> {
        use crate::container_egress::{parse_target, upsert, Mapping};
        // A node that publishes ports (development on Docker Desktop) has no
        // route through itself: it records the intercept and says it does
        // not apply it, as it does for `enableInternet: false`, so a class
        // with outbound handlers still runs there.
        if !bridge_reachable() {
            tracing::warn!(
                cell = %cell.scope,
                "outbound interception is not applied on this platform: the node publishes \
                 container ports (CELLD_CONTAINER_PUBLISH) and does not route their egress"
            );
        }
        let addresses: Vec<&str> = match address {
            Some(address) => vec![address],
            None => vec!["0.0.0.0/0", "::/0"],
        };
        let mut mappings = Vec::new();
        for address in addresses {
            let (destination, port) =
                parse_target(address, protocol).map_err(|error| anyhow!(error))?;
            mappings.push(Mapping {
                destination,
                port,
                protocol,
                target: target.clone(),
            });
        }
        let write_ca = {
            let mut state = cell.state.lock().unwrap();
            let mut table = state.egress.clone();
            for mapping in mappings {
                upsert(&mut table, mapping).map_err(|error| anyhow!(error))?;
            }
            state.egress = table;
            protocol == crate::container_egress::Protocol::Https
                && bridge_reachable()
                && state.running
                && matches!(state.address, Address::Ip(_))
                && !state.ca_written
        };
        if write_ca {
            self.write_ca(cell).await?;
        }
        Ok(())
    }

    /// Whether the container's filesystem has `path`.
    async fn has_file(&self, container: &str, path: &str) -> bool {
        let path = percent_encoding::utf8_percent_encode(path, percent_encoding::NON_ALPHANUMERIC);
        self.docker
            .call(
                "HEAD",
                &format!("/containers/{container}/archive?path={path}"),
                None,
            )
            .await
            .is_ok_and(|reply| reply.status.is_success())
    }

    /// A short command's standard output: at most `CAPTURE_LIMIT` bytes of
    /// the engine's stream, within `CAPTURE_DEADLINE` (the command runs in
    /// the tenant's container, which decides what it reads and how long
    /// its stream stays open).
    async fn capture(&self, container: &str, cmd: &[&str]) -> anyhow::Result<String> {
        asyncrt::timeout(
            CAPTURE_DEADLINE,
            self.capture_unbounded_time(container, cmd),
        )
        .await
        .map_err(|_| anyhow!("{cmd:?} in the container did not finish in {CAPTURE_DEADLINE:?}"))?
    }

    async fn capture_unbounded_time(
        &self,
        container: &str,
        cmd: &[&str],
    ) -> anyhow::Result<String> {
        let created = self
            .docker
            .expect(
                "POST",
                &format!("/containers/{container}/exec"),
                Some(json!({ "AttachStdout": true, "AttachStderr": false, "Cmd": cmd })),
                "create exec",
            )
            .await?
            .json()?;
        let id = created
            .get("Id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("exec create answered without an id"))?;
        let mut stream = self
            .docker
            .hijack(
                &format!("/exec/{id}/start"),
                json!({ "Detach": false, "Tty": false }),
            )
            .await?;
        let raw = read_capped(&mut stream, CAPTURE_LIMIT).await?;
        let mut out = Vec::new();
        let mut at = 0;
        while at + 8 <= raw.len() {
            let header: [u8; 8] = raw[at..at + 8].try_into().expect("eight bytes");
            let (kind, length) = frame_header(&header);
            let end = (at + 8 + length).min(raw.len());
            if kind == 1 {
                out.extend_from_slice(&raw[at + 8..end]);
            }
            at = end;
        }
        Ok(String::from_utf8_lossy(&out).into_owned())
    }

    /// `packs.attach`: link `(sha256, name)` files into the container's
    /// pack mount, fetching what this node lacks from the fleet's bucket.
    pub async fn packs_attach(
        &self,
        cell: &Arc<CellContainer>,
        files: &[crate::container_packs::AttachRequest],
        store: Option<&Value>,
    ) -> anyhow::Result<crate::container_packs::Attached> {
        anyhow::ensure!(
            cell.spec.packs.is_some(),
            "this container class declares no packs"
        );
        anyhow::ensure!(
            cell.running(),
            "packs.attach() cannot be called on a container that is not running."
        );
        let (storage, prefix) = self.pack_storage(cell, store).await?;
        let identity = crate::container_packs::identity_of(&storage, &prefix, store);
        self.packs
            .attach(&storage, &prefix, &identity, &cell.name, files)
            .await
    }

    /// Where a cell's packs live: the object store it named (the settings
    /// the host resolved for one its namespace grants), keys as given; or
    /// the fleet's bucket under the environment's pack prefix.
    async fn pack_storage(
        &self,
        cell: &CellContainer,
        store: Option<&Value>,
    ) -> anyhow::Result<(crate::container_packs::Storage, String)> {
        use crate::container_packs::Storage;
        if let Some(store) = store {
            let field = |name: &str| {
                store
                    .get(name)
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("the pack store's settings lack {name}"))
            };
            // The host resolved it from the release's grants (`grant`).
            field("grant")?;
            // `gs://`: Cloud Storage with the node's own identity, no keys.
            if field("endpoint")?.starts_with("gs://") {
                return Ok((Storage::gcs(field("bucket")?)?, String::new()));
            }
            crate::container_packs::public_endpoint(field("endpoint")?).await?;
            let storage = Storage::s3(
                field("endpoint")?,
                field("bucket")?,
                store
                    .get("region")
                    .and_then(Value::as_str)
                    .unwrap_or("auto"),
                field("accessKeyId")?,
                field("secretAccessKey")?,
            )?;
            return Ok((storage, String::new()));
        }
        Ok(match &self.bucket {
            Some(bucket) => (
                Storage::Fleet(bucket.clone()),
                crate::container_packs::prefix_of(&cell.scope),
            ),
            None => (Storage::None, String::new()),
        })
    }

    /// `packs.detach`: unlink names from the container's pack mount.
    pub fn packs_detach(&self, cell: &Arc<CellContainer>, names: &[String]) -> anyhow::Result<()> {
        anyhow::ensure!(
            cell.spec.packs.is_some(),
            "this container class declares no packs"
        );
        self.packs.detach(&cell.name, names)
    }

    /// `packs.adopt`: take a file the container wrote to its outbox into
    /// the cache (and the fleet's bucket, unless `upload` is false).
    pub async fn packs_adopt(
        &self,
        cell: &Arc<CellContainer>,
        name: &str,
        expected: Option<&str>,
        key: Option<&str>,
        upload: bool,
        store: Option<&Value>,
    ) -> anyhow::Result<(String, u64)> {
        anyhow::ensure!(
            cell.spec.packs.is_some(),
            "this container class declares no packs"
        );
        let Some(packs) = &cell.spec.packs else {
            unreachable!("checked above");
        };
        crate::container_packs::valid_name(name, true)?;
        if let Some(key) = key {
            crate::container_packs::valid_name(key, true)?;
        }
        let (storage, prefix) = self.pack_storage(cell, store).await?;
        let identity = crate::container_packs::identity_of(&storage, &prefix, store);
        let path = format!("{}/{name}", packs.outbox.trim_end_matches('/'));
        // The outbox is the container's tmpfs, which only the container's
        // own processes see: the file is read there, by a process that
        // refuses anything but a regular file (a link or a FIFO the
        // container made reaches nothing of the node's, and a reader that
        // stalls is cut off below).
        let kind = self
            .capture(
                &cell.name,
                &[
                    "/bin/sh",
                    "-c",
                    "if [ -L \"$1\" ]; then echo special; elif [ -f \"$1\" ]; then echo file; elif [ -e \"$1\" ]; then echo special; else echo missing; fi",
                    "sh",
                    &path,
                ],
            )
            .await?;
        match kind.trim() {
            "file" => {}
            "missing" => {
                // Gone from the outbox: a retry of an adopt that succeeded.
                if let Some(expected) = expected {
                    if let Some(done) = self
                        .packs
                        .adopted_again(&storage, &prefix, &identity, expected, key, upload)
                        .await?
                    {
                        return Ok(done);
                    }
                }
                return Err(anyhow!("adopt: {name} is not in the container's outbox"));
            }
            "special" => return Err(anyhow!("adopt: {name} is not a regular file: refused")),
            other => {
                return Err(anyhow!(
                    "adopt: could not read {name} in the container ({other})"
                ))
            }
        }
        // Every step with the engine has a deadline: an engine that stops
        // answering for this container (Docker Desktop left its execs
        // running, and their inspects unanswered, long after they ended)
        // fails the adoption, and with it the push, instead of holding the
        // repository for good.
        let process = asyncrt::timeout(
            ADOPT_STEP_DEADLINE,
            self.exec(
                cell,
                ExecParams {
                    cmd: vec!["cat".into(), "--".into(), path.clone()],
                    ignore_stderr: true,
                    ..Default::default()
                },
            ),
        )
        .await
        .map_err(|_| anyhow!("adopt: the container's engine did not start the read of {name}"))??;
        process.close_stdin().await;
        let id = process.id;
        let body = futures_util::stream::unfold(Some(process), |state| async move {
            let process = state?;
            // A reader that sends nothing for a minute (a file swapped for a
            // FIFO) is given up.
            match asyncrt::timeout(Duration::from_secs(60), process.read(1)).await {
                Err(_) => {
                    let _ = asyncrt::timeout(ADOPT_STEP_DEADLINE, process.kill(9)).await;
                    Some((Err(anyhow!("adopt: the file stopped arriving")), None))
                }
                Ok(chunk) if !chunk.is_empty() => Some((Ok(chunk), Some(process))),
                Ok(_) => match asyncrt::timeout(ADOPT_STEP_DEADLINE, process.wait()).await {
                    Ok(Ok(0)) => None,
                    Ok(Ok(code)) => {
                        Some((Err(anyhow!("adopt: reading the file exited {code}")), None))
                    }
                    Ok(Err(error)) => Some((Err(error), None)),
                    Err(_) => Some((
                        Err(anyhow!("adopt: the read's exit was never reported")),
                        None,
                    )),
                },
            }
        })
        .boxed();
        let adopted = self
            .packs
            .adopt(&storage, &prefix, &identity, body, expected, key, upload)
            .await;
        drop_process(id);
        let adopted = adopted?;
        // Taken: it leaves the outbox (its tmpfs counts against the container).
        let _ = self.capture(&cell.name, &["rm", "-f", "--", &path]).await;
        Ok(adopted)
    }

    /// Put the node's CA where Cloudflare puts its own, for HTTPS intercepts.
    async fn write_ca(&self, cell: &Arc<CellContainer>) -> anyhow::Result<()> {
        let tar = crate::container_egress_tls::ca_archive()?;
        self.docker
            .send_octets(
                "PUT",
                &format!("/containers/{}/archive?path=%2Fetc", cell.name),
                Bytes::from(tar),
                "write the CA certificate into the container",
            )
            .await?;
        cell.state.lock().unwrap().ca_written = true;
        Ok(())
    }

    /// The container at `ip`, as the egress proxy sees it.
    fn egress_of(&self, ip: std::net::Ipv4Addr) -> Option<crate::container_egress::Egress> {
        let text = ip.to_string();
        let gateways = self.gateways.lock().unwrap().clone();
        let cells = self.cells.lock().unwrap();
        cells.values().find_map(|cell| {
            let state = cell.state.lock().unwrap();
            let Address::Ip(address) = &state.address else {
                return None;
            };
            if *address != text || !state.running {
                return None;
            }
            let gateway = gateways.get(state.network.as_deref()?)?.0;
            Some(crate::container_egress::Egress {
                scope: cell.scope.clone(),
                mappings: state.egress.clone(),
                internet: state.internet,
                gateway,
            })
        })
    }

    /// Where the node's resolver sends what no intercept answers: the
    /// operator's resolvers, else the node's own, else public ones.
    fn upstream_dns(&self) -> Vec<std::net::SocketAddr> {
        let parse = |list: &[String]| -> Vec<std::net::SocketAddr> {
            list.iter()
                .filter_map(|resolver| resolver.parse::<std::net::IpAddr>().ok())
                .map(|ip| std::net::SocketAddr::new(ip, 53))
                .collect()
        };
        let configured = parse(&self.dns);
        if !configured.is_empty() {
            return configured;
        }
        let own: Vec<String> = asyncrt::fs()
            .read(std::path::Path::new("/etc/resolv.conf"))
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.trim().strip_prefix("nameserver"))
            .map(|rest| rest.trim().to_string())
            .collect();
        let own = parse(&own);
        if !own.is_empty() {
            return own;
        }
        parse(
            &DEFAULT_CONTAINER_DNS
                .iter()
                .map(|r| r.to_string())
                .collect::<Vec<_>>(),
        )
    }

    /// Wait for the container's root process to end and publish the exit
    /// for `run`; a later run's start has already replaced the state.
    fn watch_exit(&self, cell: &Arc<CellContainer>, run: u64) {
        let docker = self.docker.clone();
        let cell_ = cell.clone();
        asyncrt::spawn(async move {
            let result = docker
                .call("POST", &format!("/containers/{}/wait", cell_.name), None)
                .await
                .and_then(|reply| {
                    if !reply.status.is_success() {
                        return Err(anyhow!(
                            "wait failed with [{}] {}",
                            reply.status.as_u16(),
                            reply.message()
                        ));
                    }
                    reply
                        .json()?
                        .get("StatusCode")
                        .and_then(Value::as_i64)
                        .ok_or_else(|| anyhow!("wait answered without a status code"))
                })
                .map_err(|error| format!("{error:#}"));
            let mut state = cell_.state.lock().unwrap();
            if state.run == run {
                state.ended();
            }
            drop(state);
            cell_.exit.send_replace(Some((run, result)));
        })
        .detach();
    }

    async fn create_and_start(
        &self,
        cell: &CellContainer,
        params: StartParams,
    ) -> anyhow::Result<Address> {
        if params.snapshot.is_some() {
            return Err(anyhow!(
                "start({{ containerSnapshot }}): container snapshots are not carried out on this platform"
            ));
        }
        if let Some(image) = &params.image {
            anyhow::ensure!(
                *image == cell.spec.image,
                "start({{ image }}): {image} is not one of this class's images (ctx.container.images)"
            );
        }
        anyhow::ensure!(
            lease_allows_containers(),
            "this node's lease is about to lapse unrenewed: it starts no container"
        );
        self.ensure_fence().await?;
        self.enforce_instance_ceiling(cell).await?;
        // Started by its engine ID: a tag that moves later moves nothing here.
        let image_id = self.ensure_image(&cell.spec.image).await?;
        let (open, internal) = self.networks().await?;
        // A previous run's container may still be named: the wait task
        // observed its exit but nothing removed it, or a restart adopted a
        // stopped one. The name is the cell's, so it is ours to remove.
        let _ = self
            .docker
            .call(
                "DELETE",
                &format!("/containers/{}?force=true", cell.name),
                None,
            )
            .await;
        let mut env: Vec<String> = DEFAULT_ENV.iter().map(|entry| entry.to_string()).collect();
        env.push(format!("CLOUDFLARE_DURABLE_OBJECT_ID={}", cell.scope));
        env.extend(
            params
                .env
                .iter()
                .map(|(name, value)| format!("{name}={value}")),
        );
        let mut labels = serde_json::Map::new();
        labels.insert("celld.node".into(), json!(self.node));
        labels.insert("celld.fleet".into(), json!(fleet_label()));
        labels.insert("celld.cell".into(), json!(cell.scope));
        labels.insert("celld.class".into(), json!(cell.spec.class_name));
        cell.state.lock().unwrap().started = Some((cell.spec.image.clone(), params.labels.clone()));
        for (name, value) in &params.labels {
            labels.insert(format!("celld.user.{name}"), json!(value));
        }
        // Off Linux the node reaches a container only through published
        // ports, and Docker publishes nothing on an internal network, so
        // `enableInternet: false` would make the container unreachable.
        // Development there keeps egress; the compat page says so.
        let offline = !params.enable_internet && bridge_reachable();
        if !params.enable_internet && !offline {
            tracing::warn!(
                cell = %cell.scope,
                "enableInternet: false is not enforced on this platform; the container keeps egress"
            );
        }
        // A container is a tenant's process tree, not the operator's: no
        // capability, no privilege gain through setuid binaries, the
        // daemon's seccomp profile, and a process ceiling. What a class
        // legitimately needs beyond this is a config question for later,
        // not a default. The kernel boundary itself is the runtime's.
        let network = if offline { &internal } else { &open };
        {
            let mut state = cell.state.lock().unwrap();
            state.network = Some(network.clone());
            state.internet = !offline;
        }
        // Where the node reaches the container through published ports, it
        // chooses them itself (`published_ports`): an engine in a virtual
        // machine beside the node picks from the node's ephemeral range
        // without seeing the node's own sockets, and a port the node already
        // uses never reaches the container.
        let port_bindings = if bridge_reachable() {
            None
        } else {
            Some(published_ports(&self.exposed_ports(&image_id).await?)?)
        };
        let mut host_config = json!({
            "NetworkMode": network,
            "CapDrop": ["ALL"],
            "SecurityOpt": ["no-new-privileges"],
            "PidsLimit": PIDS_LIMIT,
            // An init as PID 1 reaps orphaned children. Without it a process
            // whose parent exits becomes a zombie the container holds until
            // it stops, and enough of them exhaust the PID ceiling; a fleet
            // fork bomb left exactly these behind.
            "Init": true,
        });
        if let Some(bindings) = port_bindings {
            host_config["PortBindings"] = bindings;
        }
        let runtime = container_runtime(self.runtime.as_deref(), cell.spec.runtime.as_deref())?;
        if let Some(runtime) = runtime {
            host_config["Runtime"] = json!(runtime);
        } else {
            // The bridges route no IPv6, and the fence is written for IPv4:
            // a container has none to try.
            host_config["Sysctls"] = json!({
                "net.ipv6.conf.all.disable_ipv6": "1",
                "net.ipv6.conf.default.disable_ipv6": "1",
            });
        }
        // A container under a non-default runtime gets an explicit resolver
        // through a bind-mounted resolv.conf: gVisor cannot reach Docker's
        // embedded resolver at `127.0.0.11`, and on a user bridge Docker
        // keeps that address in resolv.conf whatever `--dns` says, so the
        // file itself must name a reachable resolver. An operator who set
        // `CELLD_CONTAINER_DNS` gets it for every container.
        //
        // A node that reaches its bridges resolves for every container
        // itself (`container_egress`): the file names the bridge's gateway.
        let egress_resolv = self
            .gateways
            .lock()
            .unwrap()
            .get(network.as_str())
            .map(|(_, path)| path.clone());
        let wants_resolver = runtime.is_some() || !self.dns.is_empty();
        if let Some(resolv) = egress_resolv {
            host_config["Binds"] = json!([format!("{}:/etc/resolv.conf:ro", resolv.display())]);
        } else if wants_resolver {
            if let Some(resolv) = &self.resolv_conf {
                let bind = format!("{}:/etc/resolv.conf:ro", resolv.display());
                host_config["Binds"] = json!([bind]);
            }
        }
        // Its packs (`container_packs`): its own directories, the mount
        // read-only, on the cache's filesystem.
        if let Some(packs) = &cell.spec.packs {
            let mount = self.packs.prepare(&cell.name)?;
            let mut binds: Vec<Value> =
                host_config["Binds"].as_array().cloned().unwrap_or_default();
            binds.push(json!(format!("{}:{}:ro", mount.display(), packs.mount)));
            host_config["Binds"] = Value::Array(binds);
            // The outbox is the container's own tmpfs: what it writes there
            // is bounded (`CELLD_PACK_OUTBOX_MB`, 1024) and charged to the
            // container, never to the node's disk; `adopt` reads it through
            // the engine.
            let outbox = crate::container_packs::outbox_bytes();
            host_config["Tmpfs"] =
                json!({ packs.outbox.clone(): format!("size={outbox},mode=1777") });
        }
        // Every container has a limit: a class without an instance type
        // gets Cloudflare's default type rather than the node.
        let instance_type = cell
            .spec
            .instance_type
            .as_deref()
            .unwrap_or(DEFAULT_INSTANCE_TYPE);
        let (vcpu, memory) = params.instance.unwrap_or_else(|| {
            instance_resources(instance_type).expect("the deploy refused this instance type")
        });
        host_config["NanoCpus"] = json!((vcpu * 1e9) as u64);
        host_config["Memory"] = json!(memory);
        host_config["MemorySwap"] = json!(memory);
        let mut body = json!({
            "Image": image_id,
            "Env": env,
            "Labels": labels,
            "HostConfig": host_config,
        });
        if let Some(entrypoint) = params.entrypoint {
            body["Cmd"] = json!(entrypoint);
        }
        // The daemon can answer 409 for a name whose previous container is
        // still being removed, so a fresh start after `destroy()` retries
        // briefly, as workerd's engine does.
        let mut reply = self
            .docker
            .call(
                "POST",
                &format!("/containers/create?name={}", cell.name),
                Some(body.clone()),
            )
            .await?;
        for _ in 0..20 {
            if reply.status.as_u16() != 409 {
                break;
            }
            asyncrt::sleep(Duration::from_millis(100)).await;
            let _ = self
                .docker
                .call(
                    "DELETE",
                    &format!("/containers/{}?force=true", cell.name),
                    None,
                )
                .await;
            reply = self
                .docker
                .call(
                    "POST",
                    &format!("/containers/create?name={}", cell.name),
                    Some(body.clone()),
                )
                .await?;
        }
        if reply.status.as_u16() == 404 {
            return Err(anyhow!("No such image available named {}", cell.spec.image));
        }
        if !reply.status.is_success() {
            return Err(anyhow!(
                "Create container failed with [{}] {}",
                reply.status.as_u16(),
                reply.message()
            ));
        }
        // The image load and the creation above can take minutes: the lease
        // is checked again right before the start, and once more after it
        // (a start that raced the margin is undone at once).
        if !lease_allows_containers() {
            let _ = self.destroy(cell).await;
            anyhow::bail!("this node's lease is about to lapse unrenewed: it starts no container");
        }
        self.docker
            .expect(
                "POST",
                &format!("/containers/{}/start", cell.name),
                None,
                "start container",
            )
            .await?;
        if !lease_allows_containers() {
            let _ = self.destroy(cell).await;
            anyhow::bail!(
                "this node's lease is about to lapse unrenewed: its container was stopped"
            );
        }
        let info = self
            .docker
            .expect(
                "GET",
                &format!("/containers/{}/json", cell.name),
                None,
                "inspect container",
            )
            .await?
            .json()?;
        Ok(address_of(&info))
    }

    /// Wait for the current run to end. `Ok(code)` is the root process's
    /// exit code; a destroyed container reports 137.
    pub async fn monitor(&self, cell: &Arc<CellContainer>, run: u64) -> Result<i64, String> {
        let mut receiver = cell.exit.subscribe();
        loop {
            if let Some((ended, result)) = receiver.borrow_and_update().clone() {
                if ended >= run {
                    return result;
                }
            }
            if receiver.changed().await.is_err() {
                return Err("the container engine went away".to_string());
            }
        }
    }

    pub async fn destroy(&self, cell: &CellContainer) -> anyhow::Result<()> {
        // Kill first so the wait task reports 137 before the removal makes
        // the name disappear under it.
        let _ = self
            .docker
            .call(
                "POST",
                &format!("/containers/{}/kill?signal=SIGKILL", cell.name),
                None,
            )
            .await;
        let _ = self
            .docker
            .call(
                "DELETE",
                &format!("/containers/{}?force=true", cell.name),
                None,
            )
            .await;
        cell.state.lock().unwrap().ended();
        Ok(())
    }

    pub async fn signal(&self, cell: &Arc<CellContainer>, signal: u32) -> anyhow::Result<()> {
        self.docker
            .expect(
                "POST",
                &format!("/containers/{}/kill?signal={signal}", cell.name),
                None,
                "signal container",
            )
            .await?;
        Ok(())
    }

    /// The cell left this node's runtime. An idle eviction keeps the
    /// container for its inactivity window; anything else destroys it, and
    /// the stop waits for that: a drain ends the process right after its
    /// last stop, and a destroy left to a detached task did not always get
    /// its two daemon calls in before the exit.
    pub async fn release(self: &Arc<Self>, scope: &str, release: Release) {
        let Some(cell) = self.cell(scope) else {
            return;
        };
        match release {
            Release::Keep => {
                let window = cell
                    .state
                    .lock()
                    .unwrap()
                    .inactivity
                    .unwrap_or(DEFAULT_INACTIVITY);
                let engine = self.clone();
                let cell_ = cell.clone();
                let sweeper = asyncrt::spawn(async move {
                    asyncrt::sleep(window).await;
                    engine.forget(&cell_).await;
                });
                cell.state.lock().unwrap().sweeper = Some(sweeper);
            }
            Release::Destroy => self.forget(&cell).await,
        }
    }

    async fn forget(&self, cell: &Arc<CellContainer>) {
        let _ = self.destroy(cell).await;
        self.packs.release(&cell.name);
        for id in cell.processes.lock().unwrap().drain(..) {
            drop_process(id);
        }
        let mut cells = self.cells.lock().unwrap();
        if cells
            .get(&cell.scope)
            .is_some_and(|current| Arc::ptr_eq(current, cell))
        {
            cells.remove(&cell.scope);
        }
    }

    pub async fn exec(
        &self,
        cell: &Arc<CellContainer>,
        params: ExecParams,
    ) -> anyhow::Result<Arc<ExecProcess>> {
        if !cell.running() {
            return Err(anyhow!("exec() requires a running container."));
        }
        let tty = params.tty.is_some();
        let mut cmd = params.cmd.clone();
        let mut env = params.env.clone();
        let id = next_exec_id();
        // The engine reports the host's pid, not the container's. A shell,
        // when the image has one, records the process's own pid before it
        // becomes the command (`exec` keeps the pid): `pid` and `kill()`
        // are the container's.
        // Its name is not guessable (a container's process could make it a
        // link to a device ahead of time), and it is read only as a
        // regular file that is no link, 32 bytes of it.
        let pid_file = {
            use rand::RngCore as _;
            let mut rng = asyncrt::rng("container_exec_pid");
            format!(
                "/tmp/.celld-exec-{id}-{:016x}{:016x}",
                rng.next_u64(),
                rng.next_u64()
            )
        };
        let has_shell = self.has_file(&cell.name, "/bin/sh").await;
        if has_shell {
            let mut wrapped = vec![
                "/bin/sh".to_string(),
                "-c".to_string(),
                format!("{{ echo $$ > {pid_file}; }} 2>/dev/null; exec \"$@\""),
                "sh".to_string(),
            ];
            wrapped.extend(cmd);
            cmd = wrapped;
        }
        // Cloudflare's processes see only `PATH` of the container's
        // variables: `env -i` clears the rest, when the image has it.
        if params.isolate_env && self.has_file(&cell.name, "/usr/bin/env").await {
            {
                let path = self
                    .docker
                    .expect(
                        "GET",
                        &format!("/containers/{}/json", cell.name),
                        None,
                        "inspect container",
                    )
                    .await?
                    .json()?
                    .pointer("/Config/Env")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .find_map(|entry| entry.strip_prefix("PATH=").map(str::to_string));
                let mut wrapped = vec!["/usr/bin/env".to_string(), "-i".to_string()];
                if let Some(path) = path.filter(|_| !env.iter().any(|(name, _)| name == "PATH")) {
                    wrapped.push(format!("PATH={path}"));
                }
                wrapped.extend(env.drain(..).map(|(name, value)| format!("{name}={value}")));
                wrapped.extend(cmd);
                cmd = wrapped;
            }
        }
        let mut body = json!({
            "AttachStdin": true,
            "AttachStdout": true,
            "AttachStderr": true,
            "Tty": tty,
            "Cmd": cmd,
        });
        if let Some((cols, rows)) = params.tty {
            body["ConsoleSize"] = json!([rows, cols]);
        }
        let params = ExecParams { env, ..params };
        if !params.env.is_empty() {
            body["Env"] = json!(params
                .env
                .iter()
                .map(|(name, value)| format!("{name}={value}"))
                .collect::<Vec<_>>());
        }
        if let Some(cwd) = &params.cwd {
            body["WorkingDir"] = json!(cwd);
        }
        if let Some(user) = &params.user {
            body["User"] = json!(user);
        }
        let created = self
            .docker
            .expect(
                "POST",
                &format!("/containers/{}/exec", cell.name),
                Some(body),
                "create exec",
            )
            .await?
            .json()?;
        let exec_id = created
            .get("Id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("exec create answered without an id"))?
            .to_string();
        let stream = self
            .docker
            .hijack(
                &format!("/exec/{exec_id}/start"),
                json!({ "Detach": false, "Tty": tty }),
            )
            .await?;
        // Docker reports `Running: false` with no pid before it has spawned
        // the process, and a finished exec keeps its pid, so a pid of zero
        // is the one answer that means "not yet": retry it briefly, as
        // workerd does. Breaking on `Running: false` here lost the pid of a
        // short command whenever the inspect landed in that window.
        let mut pid = 0;
        if has_shell {
            for _ in 0..40 {
                let read = self
                    .capture(
                        &cell.name,
                        &[
                            "/bin/sh",
                            "-c",
                            "if [ -f \"$1\" ] && [ ! -L \"$1\" ]; then head -c 32 -- \"$1\"; fi",
                            "sh",
                            &pid_file,
                        ],
                    )
                    .await;
                // The engine or the container failing to answer is no
                // reason to ask again: the pid falls back to the engine's.
                let Ok(text) = read else {
                    break;
                };
                if let Ok(found) = text.trim().parse::<i64>() {
                    pid = found;
                    break;
                }
                asyncrt::sleep(Duration::from_millis(25)).await;
            }
        }
        for _ in 0..20 {
            if pid != 0 {
                break;
            }
            let info = self
                .docker
                .expect(
                    "GET",
                    &format!("/exec/{exec_id}/json"),
                    None,
                    "inspect exec",
                )
                .await?
                .json()?;
            pid = info.get("Pid").and_then(Value::as_i64).unwrap_or(0);
            if pid != 0 {
                break;
            }
            asyncrt::sleep(Duration::from_millis(50)).await;
        }
        let (read, write) = tokio::io::split(stream);
        let (stdout_tx, stdout_rx) = mpsc::channel(16);
        let (stderr_tx, stderr_rx) = mpsc::channel(16);
        let combined = params.combined;
        let ignore = (params.ignore_stdout, params.ignore_stderr);
        let ended = watch::channel(false).0;
        let ended_ = ended.clone();
        asyncrt::spawn(async move {
            if tty {
                raw(read, stdout_tx, ignore.0).await;
            } else {
                demux(read, stdout_tx, stderr_tx, combined, ignore).await;
            }
            ended_.send_replace(true);
        })
        .detach();
        let process = Arc::new(ExecProcess {
            id,
            pid_file: has_shell.then_some(pid_file),
            exec_id,
            container: cell.name.clone(),
            pid,
            docker: self.docker.clone(),
            stdin: tokio::sync::Mutex::new(Some(write)),
            stdout: tokio::sync::Mutex::new(stdout_rx),
            stderr: tokio::sync::Mutex::new(stderr_rx),
            ended,
            exit_code: tokio::sync::Mutex::new(None),
        });
        processes()
            .lock()
            .unwrap()
            .insert(process.id, process.clone());
        cell.processes.lock().unwrap().push(process.id);
        Ok(process)
    }
}

#[derive(Default)]
pub struct ExecParams {
    pub cmd: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: Option<String>,
    pub user: Option<String>,
    /// stderr folded into stdout.
    pub combined: bool,
    /// Attached to a pseudo-terminal of this size `(cols, rows)`: one
    /// stream, on stdout.
    pub tty: Option<(u16, u16)>,
    /// Streams nobody reads: the node drains them.
    pub ignore_stdout: bool,
    pub ignore_stderr: bool,
    /// Cloudflare's: the process inherits no variable of the container's
    /// but `PATH`, only `env`.
    pub isolate_env: bool,
}

type WriteHalf = tokio::io::WriteHalf<Box<dyn Stream>>;

pub struct ExecProcess {
    pub id: u64,
    /// Where the process's own pid is, when a shell recorded it.
    pid_file: Option<String>,
    exec_id: String,
    container: String,
    pub pid: i64,
    docker: Docker,
    stdin: tokio::sync::Mutex<Option<WriteHalf>>,
    stdout: tokio::sync::Mutex<mpsc::Receiver<Bytes>>,
    stderr: tokio::sync::Mutex<mpsc::Receiver<Bytes>>,
    /// True once the hijacked stream reached EOF, which the daemon sends
    /// when the process exits.
    ended: watch::Sender<bool>,
    exit_code: tokio::sync::Mutex<Option<i64>>,
}

/// The longest a short command run by the node itself (`capture`) may take.
const CAPTURE_DEADLINE: Duration = Duration::from_secs(30);
/// The longest one step with the engine may take in a pack adoption.
const ADOPT_STEP_DEADLINE: Duration = Duration::from_secs(60);

fn processes() -> &'static Mutex<HashMap<u64, Arc<ExecProcess>>> {
    static PROCESSES: OnceLock<Mutex<HashMap<u64, Arc<ExecProcess>>>> = OnceLock::new();
    PROCESSES.get_or_init(Default::default)
}

fn next_exec_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

pub fn process(id: u64) -> Option<Arc<ExecProcess>> {
    processes().lock().unwrap().get(&id).cloned()
}

pub fn drop_process(id: u64) {
    processes().lock().unwrap().remove(&id);
}

impl ExecProcess {
    /// One chunk of stdout (`1`) or stderr (`2`); empty at end of stream.
    pub async fn read(&self, which: u8) -> Bytes {
        let mut receiver = match which {
            1 => self.stdout.lock().await,
            _ => self.stderr.lock().await,
        };
        receiver.recv().await.unwrap_or_default()
    }

    pub async fn write(&self, bytes: &[u8]) -> Result<(), String> {
        let mut guard = self.stdin.lock().await;
        let stdin = guard.as_mut().ok_or("stdin is closed")?;
        stdin
            .write_all(bytes)
            .await
            .map_err(|error| format!("stdin write failed: {error}"))?;
        stdin
            .flush()
            .await
            .map_err(|error| format!("stdin flush failed: {error}"))
    }

    /// End stdin. Half-closing the hijacked connection is how the daemon
    /// learns the process's stdin reached EOF.
    pub async fn close_stdin(&self) {
        if let Some(mut stdin) = self.stdin.lock().await.take() {
            let _ = stdin.shutdown().await;
        }
    }

    pub async fn wait(&self) -> anyhow::Result<i64> {
        let mut exit = self.exit_code.lock().await;
        if let Some(code) = *exit {
            return Ok(code);
        }
        let mut ended = self.ended.subscribe();
        while !*ended.borrow_and_update() {
            if ended.changed().await.is_err() {
                break;
            }
        }
        // The stream closes when the process exits, but the daemon records
        // the exit code a moment later.
        let mut code = None;
        for _ in 0..40 {
            let info = self
                .docker
                .expect(
                    "GET",
                    &format!("/exec/{}/json", self.exec_id),
                    None,
                    "inspect exec",
                )
                .await?
                .json()?;
            if !info
                .get("Running")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                code = info.get("ExitCode").and_then(Value::as_i64);
                break;
            }
            asyncrt::sleep(Duration::from_millis(50)).await;
        }
        let code = code.ok_or_else(|| anyhow!("the process did not report an exit code"))?;
        *exit = Some(code);
        Ok(code)
    }

    /// The pseudo-terminal's size.
    pub async fn resize(&self, cols: u16, rows: u16) -> anyhow::Result<()> {
        self.docker
            .expect(
                "POST",
                &format!("/exec/{}/resize?h={rows}&w={cols}", self.exec_id),
                None,
                "resize exec",
            )
            .await?;
        Ok(())
    }

    /// The Engine API has no exec kill, so the signal is delivered by a
    /// second exec of `kill`, as workerd does.
    pub async fn kill(&self, signal: u32) -> anyhow::Result<()> {
        let cmd = match &self.pid_file {
            Some(file) => json!([
                "/bin/sh",
                "-c",
                format!(
                    "[ -f {file} ] && [ ! -L {file} ] && kill -{signal} $(head -c 32 -- {file})"
                )
            ]),
            None => json!(["kill", format!("-{signal}"), self.pid.to_string()]),
        };
        let body = json!({
            "AttachStdin": false, "AttachStdout": false, "AttachStderr": false,
            "Cmd": cmd,
        });
        let created = self
            .docker
            .expect(
                "POST",
                &format!("/containers/{}/exec", self.container),
                Some(body),
                "create exec",
            )
            .await?
            .json()?;
        let id = created
            .get("Id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("exec create answered without an id"))?;
        self.docker
            .expect(
                "POST",
                &format!("/exec/{id}/start"),
                Some(json!({ "Detach": true })),
                "start exec",
            )
            .await?;
        Ok(())
    }
}

/// A pseudo-terminal's one stream, as it comes, until the daemon closes it.
async fn raw(
    mut read: tokio::io::ReadHalf<Box<dyn Stream>>,
    stdout: mpsc::Sender<Bytes>,
    ignore: bool,
) {
    let mut buffer = vec![0u8; 16 * 1024];
    loop {
        match read.read(&mut buffer).await {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                if !ignore {
                    let _ = stdout.send(Bytes::copy_from_slice(&buffer[..n])).await;
                }
            }
        }
    }
}

/// Split Docker's multiplexed stream into stdout and stderr chunks until
/// the daemon closes it.
async fn demux(
    mut read: tokio::io::ReadHalf<Box<dyn Stream>>,
    stdout: mpsc::Sender<Bytes>,
    stderr: mpsc::Sender<Bytes>,
    combined: bool,
    (ignore_stdout, ignore_stderr): (bool, bool),
) {
    let mut header = [0u8; 8];
    loop {
        if read.read_exact(&mut header).await.is_err() {
            return;
        }
        let (stream, length) = frame_header(&header);
        let mut payload = vec![0u8; length];
        if read.read_exact(&mut payload).await.is_err() {
            return;
        }
        let to_stderr = stream == 2 && !combined;
        if (to_stderr && ignore_stderr) || (!to_stderr && ignore_stdout) {
            continue;
        }
        let target = if to_stderr { &stderr } else { &stdout };
        if target.send(Bytes::from(payload)).await.is_err() {
            // The reader went away; keep draining so the process is not
            // blocked on a full pipe.
            continue;
        }
    }
}

fn address_of(info: &Value) -> Address {
    if bridge_reachable() {
        let ip = info
            .pointer("/NetworkSettings/Networks")
            .and_then(Value::as_object)
            .and_then(|networks| networks.values().next())
            .and_then(|network| network.get("IPAddress"))
            .and_then(Value::as_str)
            .filter(|ip| !ip.is_empty());
        return ip.map_or(Address::None, |ip| Address::Ip(ip.to_string()));
    }
    let mut ports = HashMap::new();
    if let Some(map) = info
        .pointer("/NetworkSettings/Ports")
        .and_then(Value::as_object)
    {
        for (key, bindings) in map {
            let Some(port) = key
                .strip_suffix("/tcp")
                .and_then(|port| port.parse::<u16>().ok())
            else {
                continue;
            };
            let host = bindings
                .as_array()
                .into_iter()
                .flatten()
                .find_map(|binding| binding.get("HostPort")?.as_str()?.parse::<u16>().ok());
            if let Some(host) = host {
                ports.insert(port, host);
            }
        }
    }
    Address::Published(ports)
}

/// Where published ports come from: below the kernel's ephemeral range
/// (32768 up, on Linux), whose ports the node's own outgoing connections
/// take at any moment.
const PUBLISHED_PORTS: std::ops::Range<u16> = 10_000..20_000;

/// inKibra Cell: `PortBindings` for each of `exposed`, on loopback, at a
/// port the node holds nothing on. The node checks each by binding it (and
/// lets it go), since the engine cannot see the node's sockets (Docker
/// Desktop answers a start that publishes a port the node uses as if it
/// were free, and the container is then never reached there).
fn published_ports(exposed: &[u16]) -> anyhow::Result<Value> {
    let mut bindings = serde_json::Map::new();
    let mut taken = std::collections::HashSet::new();
    for port in exposed {
        let host = (0..200)
            .map(|_| PUBLISHED_PORTS.start + (rand::random::<u16>() % PUBLISHED_PORTS.len() as u16))
            .find(|&candidate| {
                !taken.contains(&candidate)
                    && std::net::TcpListener::bind(("127.0.0.1", candidate)).is_ok()
                    && std::net::TcpListener::bind(("0.0.0.0", candidate)).is_ok()
            })
            .ok_or_else(|| anyhow!("no free port in {PUBLISHED_PORTS:?} to publish {port} on"))?;
        taken.insert(host);
        bindings.insert(
            format!("{port}/tcp"),
            json!([{ "HostIp": "127.0.0.1", "HostPort": host.to_string() }]),
        );
    }
    Ok(Value::Object(bindings))
}

/// A Docker name from a node and a cell scope: the scope's characters are
/// not all legal, so the name is a hash and the scope rides in a label.
/// The node is part of it because two nodes can share one engine in a
/// development or test setup, and a name from the scope alone let one
/// node adopt, or reap, the other's container for the same object.
fn container_name(node: &str, scope: &str) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(format!("{node}\n{scope}").as_bytes());
    format!("celld-{:x}", digest)[..30].to_string()
}

/// The egress proxy's view of this node: its containers by address.
struct EgressNode;

impl crate::container_egress::Node for EgressNode {
    fn egress(&self, ip: std::net::Ipv4Addr) -> Option<crate::container_egress::Egress> {
        engine_if_ready()?.egress_of(ip)
    }

    fn upstream_dns(&self) -> Vec<std::net::SocketAddr> {
        engine_if_ready().map_or_else(Vec::new, |engine| engine.upstream_dns())
    }
}

/// The OCI runtime a container starts under. The operator's
/// (`CELLD_CONTAINER_RUNTIME`) is the node's, and a release cannot change
/// it: a class that names another is refused here. Without one, a class
/// may name its own (a class that needs isolation names `runsc`, and the
/// node's daemon must have it or the start fails, so the class runs only
/// where its isolation is real); else the daemon's default.
fn container_runtime<'a>(
    operator: Option<&'a str>,
    class: Option<&'a str>,
) -> anyhow::Result<Option<&'a str>> {
    let operator = operator.filter(|runtime| !runtime.is_empty());
    let class = class.filter(|runtime| !runtime.is_empty());
    match (operator, class) {
        (Some(operator), Some(class)) if operator != class => Err(anyhow!(
            "this class names the {class} runtime, and this node runs every container under {operator}"
        )),
        (Some(operator), _) => Ok(Some(operator)),
        (None, class) => Ok(class),
    }
}

/// What `capture` reads of a command's stream at most (its deadline is
/// `CAPTURE_DEADLINE`).
const CAPTURE_LIMIT: usize = 64 << 10;

/// All of `stream`, or an error once it passes `limit` bytes.
async fn read_capped(
    stream: &mut (impl tokio::io::AsyncRead + Unpin),
    limit: usize,
) -> anyhow::Result<Vec<u8>> {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Ok(raw);
        }
        anyhow::ensure!(
            raw.len() + read <= limit,
            "a command's output passed {limit} bytes: refused"
        );
        raw.extend_from_slice(&chunk[..read]);
    }
}

/// The image ID a build's answer names (`aux.ID`, or the quiet build's
/// last line), or its error: the daemon reports a failed step in its
/// stream, under a 200.
fn built_image_id(answer: &str) -> anyhow::Result<String> {
    let mut id = None;
    for line in answer.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(error) = value.get("error").or_else(|| value.get("errorDetail")) {
            anyhow::bail!("build the fence image: {error}");
        }
        let named = value
            .pointer("/aux/ID")
            .and_then(Value::as_str)
            .or_else(|| value.get("stream").and_then(Value::as_str))
            .map(str::trim)
            .filter(|text| text.starts_with("sha256:") && text.len() == 71);
        if let Some(named) = named {
            id = Some(named.to_string());
        }
    }
    id.ok_or_else(|| {
        anyhow!(
            "build the fence image: the engine named no image ID: {}",
            answer.trim_end()
        )
    })
}

/// The image ID a quiet `/images/load` reports (`Loaded image ID: sha256:...`).
fn loaded_image_id(answer: &str) -> Option<String> {
    answer.lines().find_map(|line| {
        let text = serde_json::from_str::<Value>(line)
            .ok()
            .and_then(|value| {
                value
                    .get("stream")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_else(|| line.to_string());
        let id = text
            .trim()
            .strip_prefix("Loaded image ID: ")?
            .trim()
            .to_string();
        (id.starts_with("sha256:") && id.len() == 71).then_some(id)
    })
}

/// One entry of a tar, as Go's `archive/tar` (Docker's loader) reads it:
/// its PAX `path`/`linkpath` and GNU long names applied.
struct TarEntry {
    path: String,
    kind: u8,
    /// The body, for a regular file small enough to be JSON or a config.
    body: Option<Vec<u8>>,
}

/// The largest entry `read_tar` keeps in memory (manifests, indexes and
/// configs are a few KiB), and what all of them may total.
const TAR_SMALL_ENTRY: u64 = 4 << 20;
const TAR_SMALL_TOTAL: u64 = 64 << 20;

/// Whether a tar path is canonical: relative, no `.` or `..` or empty
/// components (a directory's trailing `/` aside). Docker's loader cleans
/// paths, so `./manifest.json`, `/manifest.json` and `x/../manifest.json`
/// all reach `manifest.json`: an image tar may hold none of them.
fn canonical_tar_path(path: &str) -> bool {
    let path = path.strip_suffix('/').unwrap_or(path);
    !path.is_empty()
        && !path.starts_with('/')
        && path
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

/// Every entry of the tar at `path`, its small regular files' bodies kept.
/// Refuses a path that is not canonical, a path twice, and a PAX header
/// that applies to every entry after it.
#[allow(clippy::disallowed_methods)]
fn read_tar(path: &std::path::Path) -> anyhow::Result<Vec<TarEntry>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::io::BufReader::new(std::fs::File::open(path)?);
    let mut entries: Vec<TarEntry> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut kept = 0u64;
    let mut header = [0u8; 512];
    let mut long_name: Option<String> = None;
    let mut pax_path: Option<String> = None;
    loop {
        if file.read_exact(&mut header).is_err() || header.iter().all(|byte| *byte == 0) {
            break;
        }
        let field = |range: std::ops::Range<usize>| {
            let raw = &header[range];
            let end = raw.iter().position(|byte| *byte == 0).unwrap_or(raw.len());
            String::from_utf8_lossy(&raw[..end]).into_owned()
        };
        let size = u64::from_str_radix(field(124..136).trim(), 8)
            .map_err(|_| anyhow!("image tar: an entry's size is not octal"))?;
        let kind = header[156];
        let padded = size.div_ceil(512) * 512;
        let read_body = |file: &mut std::io::BufReader<std::fs::File>| -> anyhow::Result<Vec<u8>> {
            anyhow::ensure!(
                size <= 1 << 20,
                "image tar: an extended header is too large"
            );
            let mut body = vec![0u8; size as usize];
            file.read_exact(&mut body)?;
            file.seek(SeekFrom::Current((padded - size) as i64))?;
            Ok(body)
        };
        match kind {
            // GNU long name and long link name: the next entry's.
            b'L' => {
                let body = read_body(&mut file)?;
                long_name = Some(
                    String::from_utf8_lossy(&body)
                        .trim_end_matches('\0')
                        .to_string(),
                );
                continue;
            }
            b'K' => {
                read_body(&mut file)?;
                continue;
            }
            // PAX: `<length> <key>=<value>\n` records for the next entry.
            b'x' => {
                let body = read_body(&mut file)?;
                let mut rest = &body[..];
                while !rest.is_empty() {
                    let space = rest
                        .iter()
                        .position(|byte| *byte == b' ')
                        .ok_or_else(|| anyhow!("image tar: a PAX record has no length"))?;
                    let length: usize = std::str::from_utf8(&rest[..space])?.parse()?;
                    anyhow::ensure!(
                        length > space && length <= rest.len(),
                        "image tar: a PAX record's length is wrong"
                    );
                    let record =
                        std::str::from_utf8(&rest[space + 1..length])?.trim_end_matches('\n');
                    if let Some(value) = record.strip_prefix("path=") {
                        pax_path = Some(value.to_string());
                    }
                    rest = &rest[length..];
                }
                continue;
            }
            // A global PAX header can rename every entry after it.
            b'g' => anyhow::bail!("image tar: a global PAX header is refused"),
            _ => {}
        }
        let mut name = field(0..100);
        let prefix = field(345..500);
        if !prefix.is_empty() {
            name = format!("{prefix}/{name}");
        }
        if let Some(long) = long_name.take() {
            name = long;
        }
        if let Some(pax) = pax_path.take() {
            name = pax;
        }
        anyhow::ensure!(
            canonical_tar_path(&name),
            "image tar: {name:?} is not a canonical path"
        );
        let name = name.trim_end_matches('/').to_string();
        anyhow::ensure!(seen.insert(name.clone()), "image tar: {name} appears twice");
        let regular = kind == b'0' || kind == 0;
        let body = if regular && size <= TAR_SMALL_ENTRY && kept + size <= TAR_SMALL_TOTAL {
            kept += size;
            let mut body = vec![0u8; size as usize];
            file.read_exact(&mut body)?;
            file.seek(SeekFrom::Current((padded - size) as i64))?;
            Some(body)
        } else {
            file.seek(SeekFrom::Current(padded as i64))?;
            None
        };
        entries.push(TarEntry {
            path: name,
            kind,
            body,
        });
    }
    Ok(entries)
}

/// The config digest of a saved image (`docker save <id>`): its
/// `manifest.json`'s one config, checked against its bytes. What a deploy
/// names the image by (`celld-image:<digest>`).
pub fn image_tar_config_digest(path: &std::path::Path) -> anyhow::Result<String> {
    let entries = read_tar(path)?;
    let manifest = tar_json(&entries, "manifest.json")?
        .ok_or_else(|| anyhow!("image tar has no manifest.json"))?;
    let config = manifest
        .as_array()
        .filter(|entries| entries.len() == 1)
        .and_then(|entries| entries[0].get("Config"))
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("image tar: manifest.json must name exactly one image's config"))?;
    let digest = config
        .strip_prefix("blobs/sha256/")
        .or_else(|| config.strip_suffix(".json"))
        .unwrap_or(config)
        .to_string();
    check_image_tar(path, &digest)?;
    Ok(digest)
}

fn tar_json(entries: &[TarEntry], path: &str) -> anyhow::Result<Option<Value>> {
    let Some(entry) = entries.iter().find(|entry| entry.path == path) else {
        return Ok(None);
    };
    anyhow::ensure!(
        entry.kind == b'0' || entry.kind == 0,
        "image tar: {path} is not a regular file"
    );
    let body = entry
        .body
        .as_ref()
        .ok_or_else(|| anyhow!("image tar: {path} is too large to be what it says"))?;
    Ok(Some(serde_json::from_slice(body).with_context(|| {
        format!("image tar: {path} is not JSON")
    })?))
}

/// Check the tar at `path` holds the image whose config digest is `digest`
/// and nothing else, and sets no name: the node tags it itself once its
/// load is verified. Answers the engine IDs its load may report (the
/// config digest, which a classic image store reports; the OCI index's
/// top-level digests, which the containerd store reports).
///
/// - Every path is canonical and appears once (a second manifest under
///   `./manifest.json`, `/manifest.json`, a PAX or GNU long name, is
///   refused); a global PAX header is refused.
/// - `manifest.json` names one image, no tags, and its config is the
///   digest's, whose bytes hash to it.
/// - No `repositories`; `index.json` names nothing, and every manifest it
///   reaches that the tar holds (attestations aside) has that config.
#[allow(clippy::disallowed_methods)]
fn check_image_tar(path: &std::path::Path, digest: &str) -> anyhow::Result<Vec<String>> {
    use sha2::Digest;
    let digest = image_digest(&image_reference(digest))?.to_string();
    let entries = read_tar(path)?;
    let blob = |hex: &str| -> anyhow::Result<Option<&Vec<u8>>> {
        let Some(entry) = entries
            .iter()
            .find(|entry| entry.path == format!("blobs/sha256/{hex}"))
        else {
            return Ok(None);
        };
        anyhow::ensure!(
            entry.kind == b'0' || entry.kind == 0,
            "image tar: blob {hex} is not a regular file"
        );
        Ok(entry.body.as_ref())
    };
    let hashes_to = |bytes: &[u8], hex: &str| format!("{:x}", sha2::Sha256::digest(bytes)) == hex;
    // The config.
    let manifest = tar_json(&entries, "manifest.json")?
        .ok_or_else(|| anyhow!("image tar for {digest} has no manifest.json"))?;
    let images = manifest
        .as_array()
        .filter(|images| images.len() == 1)
        .ok_or_else(|| {
            anyhow!("image tar for {digest}: manifest.json must name exactly one image")
        })?;
    let image = &images[0];
    let tags = image
        .get("RepoTags")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    anyhow::ensure!(
        tags == 0,
        "image tar for {digest} would set a tag: refused (the node tags it)"
    );
    let config_path = image
        .get("Config")
        .and_then(Value::as_str)
        .unwrap_or_default();
    anyhow::ensure!(
        config_path == format!("blobs/sha256/{digest}") || config_path == format!("{digest}.json"),
        "image tar for {digest}: its config is {config_path:?}, not the digest's"
    );
    let config = entries
        .iter()
        .find(|entry| entry.path == config_path)
        .filter(|entry| entry.kind == b'0' || entry.kind == 0)
        .and_then(|entry| entry.body.as_ref())
        .ok_or_else(|| anyhow!("image tar for {digest}: its config is missing"))?;
    anyhow::ensure!(
        hashes_to(config, &digest),
        "image tar for {digest}: its config does not hash to its digest"
    );
    anyhow::ensure!(
        !entries.iter().any(|entry| entry.path == "repositories"),
        "image tar for {digest} would set a tag (repositories): refused"
    );
    let mut ids = vec![format!("sha256:{digest}")];
    let Some(index) = tar_json(&entries, "index.json")? else {
        return Ok(ids);
    };
    // Walk the index: names nowhere; each manifest present has the config.
    let mut pending: Vec<(Value, usize, bool)> = index
        .get("manifests")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|descriptor| (descriptor.clone(), 0, true))
        .collect();
    while let Some((descriptor, depth, top)) = pending.pop() {
        anyhow::ensure!(
            depth < 4,
            "image tar for {digest}: its index nests too deeply"
        );
        for (key, _) in descriptor
            .get("annotations")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
            anyhow::ensure!(
                key != "io.containerd.image.name" && key != "org.opencontainers.image.ref.name",
                "image tar for {digest} would set a name ({key}): refused"
            );
        }
        let hex = descriptor
            .get("digest")
            .and_then(Value::as_str)
            .and_then(|value| value.strip_prefix("sha256:"))
            .ok_or_else(|| {
                anyhow!("image tar for {digest}: an index entry has no sha256 digest")
            })?;
        let Some(body) = blob(hex)? else {
            // Not in the tar (another platform's): nothing of it loads.
            continue;
        };
        anyhow::ensure!(
            hashes_to(body, hex),
            "image tar for {digest}: blob {hex} does not hash to its name"
        );
        let content: Value = serde_json::from_slice(body)
            .with_context(|| format!("image tar for {digest}: blob {hex} is not JSON"))?;
        if top {
            ids.push(format!("sha256:{hex}"));
        }
        if let Some(children) = content.get("manifests").and_then(Value::as_array) {
            pending.extend(
                children
                    .iter()
                    .map(|child| (child.clone(), depth + 1, false)),
            );
            continue;
        }
        let config = content
            .pointer("/config/digest")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if config == format!("sha256:{digest}") {
            // The image's own manifest: what an engine lists it by, the
            // same however the build's attestations around it differ.
            ids.push(format!("sha256:{hex}"));
            continue;
        }
        // Another config: allowed only for what no engine runs (a build's
        // attestations and referrers: a config that is no image's, or
        // `unknown/unknown` with no platform named for it). An annotation
        // proves nothing: the engine picks a manifest by platform.
        let image_config = matches!(
            content.pointer("/config/mediaType").and_then(Value::as_str),
            None | Some("application/vnd.oci.image.config.v1+json")
                | Some("application/vnd.docker.container.image.v1+json")
        );
        let runnable = |os: Option<&str>, architecture: Option<&str>| {
            os.is_some_and(|os| os != "unknown")
                || architecture.is_some_and(|arch| arch != "unknown")
        };
        let named = runnable(
            descriptor.pointer("/platform/os").and_then(Value::as_str),
            descriptor
                .pointer("/platform/architecture")
                .and_then(Value::as_str),
        );
        let other = config
            .strip_prefix("sha256:")
            .map(&blob)
            .transpose()?
            .flatten();
        let configured = match other {
            // Not in the tar: nothing of it can run.
            None => false,
            Some(bytes) => {
                let other: Value = serde_json::from_slice(bytes).unwrap_or(Value::Null);
                runnable(
                    other.get("os").and_then(Value::as_str),
                    other.get("architecture").and_then(Value::as_str),
                ) || other.get("os").is_none()
            }
        };
        let named = image_config && named;
        let configured = image_config && configured;
        anyhow::ensure!(
            !named && !configured,
            "image tar for {digest}: its index reaches a runnable image whose config is {config}"
        );
    }
    Ok(ids)
}

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
mod image_tar_tests {
    use super::*;
    use sha2::Digest;

    /// One tar entry: a header (`kind`, `name`, the size of `body`) and its body.
    fn entry(name: &str, kind: u8, body: &[u8]) -> Vec<u8> {
        let mut header = [0u8; 512];
        let short = &name.as_bytes()[..name.len().min(100)];
        header[..short.len()].copy_from_slice(short);
        header[100..107].copy_from_slice(b"0000644");
        header[108..115].copy_from_slice(b"0000000");
        header[116..123].copy_from_slice(b"0000000");
        header[124..135].copy_from_slice(format!("{:011o}", body.len()).as_bytes());
        header[136..147].copy_from_slice(b"00000000000");
        header[156] = kind;
        header[257..262].copy_from_slice(b"ustar");
        header[263..265].copy_from_slice(b"00");
        header[148..156].fill(b' ');
        let checksum: u32 = header.iter().map(|byte| u32::from(*byte)).sum();
        header[148..155].copy_from_slice(format!("{checksum:06o}\0").as_bytes());
        let mut out = header.to_vec();
        out.extend_from_slice(body);
        out.resize(512 + body.len().div_ceil(512) * 512, 0);
        out
    }

    fn file(name: &str, body: &[u8]) -> Vec<u8> {
        entry(name, b'0', body)
    }

    /// A PAX header naming the next entry `path`.
    fn pax_path(path: &str) -> Vec<u8> {
        let record = |length: usize| format!("{length} path={path}\n");
        let mut length = record(0).len();
        while record(length).len() != length {
            length = record(length).len();
        }
        entry("PaxHeaders/x", b'x', record(length).as_bytes())
    }

    fn write(parts: &[Vec<u8>]) -> tempfile::NamedTempFile {
        let mut bytes: Vec<u8> = parts.concat();
        bytes.extend_from_slice(&[0u8; 1024]);
        let tar = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(tar.path(), bytes).unwrap();
        tar
    }

    fn sha(bytes: &[u8]) -> String {
        format!("{:x}", sha2::Sha256::digest(bytes))
    }

    /// An image as `docker save <id>` writes it on the containerd store: a
    /// config, a manifest, an index naming nothing, `manifest.json` with no tags.
    struct Image {
        config: Vec<u8>,
        manifest: Vec<u8>,
        index: Vec<u8>,
    }

    impl Image {
        fn new(env: &str) -> Self {
            let config = format!(r#"{{"config":{{"Env":["{env}"]}},"rootfs":{{"diff_ids":[]}}}}"#)
                .into_bytes();
            let manifest = format!(
                r#"{{"schemaVersion":2,"config":{{"digest":"sha256:{}"}},"layers":[]}}"#,
                sha(&config)
            )
            .into_bytes();
            let index = format!(
                r#"{{"schemaVersion":2,"manifests":[{{"mediaType":"application/vnd.oci.image.manifest.v1+json","digest":"sha256:{}"}}]}}"#,
                sha(&manifest)
            )
            .into_bytes();
            Self {
                config,
                manifest,
                index,
            }
        }

        fn digest(&self) -> String {
            sha(&self.config)
        }

        fn blobs(&self) -> Vec<Vec<u8>> {
            vec![
                file(&format!("blobs/sha256/{}", sha(&self.config)), &self.config),
                file(
                    &format!("blobs/sha256/{}", sha(&self.manifest)),
                    &self.manifest,
                ),
            ]
        }

        fn manifest_json(&self, tags: &str) -> Vec<u8> {
            format!(
                r#"[{{"Config":"blobs/sha256/{}","RepoTags":{tags},"Layers":[]}}]"#,
                self.digest()
            )
            .into_bytes()
        }

        fn tar(&self) -> Vec<Vec<u8>> {
            let mut parts = self.blobs();
            parts.push(file("index.json", &self.index));
            parts.push(file("manifest.json", &self.manifest_json("null")));
            parts
        }
    }

    #[test]
    fn a_saved_image_is_named_by_its_config_digest() {
        let image = Image::new("A=1");
        let tar = write(&image.tar());
        assert_eq!(image_tar_config_digest(tar.path()).unwrap(), image.digest());
        let ids = check_image_tar(tar.path(), &image.digest()).unwrap();
        assert!(ids.contains(&format!("sha256:{}", image.digest())));
        assert!(ids.contains(&format!("sha256:{}", sha(&image.manifest))));
    }

    #[test]
    fn only_celld_image_and_a_config_digest_are_a_reference() {
        let digest = "a".repeat(64);
        assert!(image_digest(&format!("celld-image:{digest}")).is_ok());
        assert!(image_key(&format!("celld-image:{digest}")).is_ok());
        for refused in [
            "alpine:3.20".to_string(),
            "celld-fence:0123456789ab".to_string(),
            format!("celld-image:{}", "A".repeat(64)),
            format!("celld-image:{}", "a".repeat(63)),
            format!("celld-image:{digest}/../x"),
            format!("docker.io/library/celld-image:{digest}"),
        ] {
            assert!(image_digest(&refused).is_err(), "{refused}");
        }
    }

    #[test]
    fn another_image_under_a_digest_is_refused() {
        let mine = Image::new("A=1");
        let theirs = Image::new("B=2");
        // Their image, named by my digest.
        let mut parts = theirs.blobs();
        parts.push(file("index.json", &theirs.index));
        parts.push(file(
            "manifest.json",
            format!(
                r#"[{{"Config":"blobs/sha256/{}","RepoTags":null}}]"#,
                mine.digest()
            )
            .as_bytes(),
        ));
        assert!(check_image_tar(write(&parts).path(), &mine.digest()).is_err());
        // My config, but the index leads to theirs (what the containerd store loads).
        let mut parts = mine.blobs();
        parts.extend(theirs.blobs());
        parts.push(file("index.json", &theirs.index));
        parts.push(file("manifest.json", &mine.manifest_json("null")));
        assert!(check_image_tar(write(&parts).path(), &mine.digest()).is_err());
        // A config whose bytes are not the digest's.
        let mut parts = vec![file(&format!("blobs/sha256/{}", mine.digest()), b"{}")];
        parts.push(file("manifest.json", &mine.manifest_json("null")));
        assert!(check_image_tar(write(&parts).path(), &mine.digest()).is_err());
    }

    #[test]
    fn a_builds_referrers_pass_and_a_runnable_impostor_does_not() {
        let image = Image::new("A=1");
        let theirs = Image::new("B=2");
        // A referrer as buildx writes one: its config `unknown/unknown`.
        let attestation_config =
            br#"{"architecture":"unknown","os":"unknown","rootfs":{"diff_ids":[]}}"#;
        let referrer = |config: &[u8]| {
            format!(
                r#"{{"schemaVersion":2,"config":{{"digest":"sha256:{}"}},"layers":[]}}"#,
                sha(config)
            )
            .into_bytes()
        };
        let attestation = referrer(attestation_config);
        let index = |entries: &[String]| {
            format!(
                r#"{{"schemaVersion":2,"manifests":[{}]}}"#,
                entries.join(",")
            )
        };
        let annotated = |manifest: &[u8], platform: &str| {
            format!(
                r#"{{"digest":"sha256:{}","platform":{platform},"annotations":{{"vnd.docker.reference.type":"attestation-manifest","io.containerd.manifest.subject":"sha256:{}"}}}}"#,
                sha(manifest),
                sha(&image.manifest)
            )
        };
        // A provenance referrer, top level, its config OCI's empty one.
        let empty = b"{}";
        let provenance = format!(
            r#"{{"schemaVersion":2,"artifactType":"application/vnd.docker.attestation.manifest.v1+json","config":{{"mediaType":"application/vnd.oci.empty.v1+json","digest":"sha256:{}"}},"layers":[]}}"#,
            sha(empty)
        )
        .into_bytes();
        let good = index(&[
            format!(r#"{{"digest":"sha256:{}"}}"#, sha(&image.manifest)),
            annotated(&attestation, r#"{"architecture":"unknown","os":"unknown"}"#),
            format!(
                r#"{{"digest":"sha256:{}","annotations":{{"io.containerd.manifest.subject":"sha256:{}"}}}}"#,
                sha(&provenance),
                sha(&image.manifest)
            ),
        ]);
        let mut parts = image.blobs();
        parts.push(file(&format!("blobs/sha256/{}", sha(empty)), empty));
        parts.push(file(
            &format!("blobs/sha256/{}", sha(&provenance)),
            &provenance,
        ));
        parts.push(file(
            &format!("blobs/sha256/{}", sha(attestation_config)),
            attestation_config,
        ));
        parts.push(file(
            &format!("blobs/sha256/{}", sha(&attestation)),
            &attestation,
        ));
        parts.push(file("index.json", good.as_bytes()));
        parts.push(file("manifest.json", &image.manifest_json("null")));
        check_image_tar(write(&parts).path(), &image.digest()).unwrap();
        // Another runnable image, dressed as an attestation.
        let bad = index(&[
            format!(r#"{{"digest":"sha256:{}"}}"#, sha(&image.manifest)),
            annotated(&theirs.manifest, r#"{"architecture":"amd64","os":"linux"}"#),
        ]);
        let mut parts = image.blobs();
        parts.extend(theirs.blobs());
        parts.push(file("index.json", bad.as_bytes()));
        parts.push(file("manifest.json", &image.manifest_json("null")));
        assert!(check_image_tar(write(&parts).path(), &image.digest()).is_err());
    }

    #[test]
    fn a_tar_sets_no_name() {
        let image = Image::new("A=1");
        let tagged = |tags: &str| {
            let mut parts = image.blobs();
            parts.push(file("manifest.json", &image.manifest_json(tags)));
            write(&parts)
        };
        assert!(check_image_tar(tagged("null").path(), &image.digest()).is_ok());
        assert!(check_image_tar(
            tagged(r#"["celld-fence:0123456789ab"]"#).path(),
            &image.digest()
        )
        .is_err());
        assert!(check_image_tar(
            tagged(&format!(r#"["celld-image:{}"]"#, image.digest())).path(),
            &image.digest()
        )
        .is_err());
        let mut parts = image.tar();
        parts.push(file("repositories", br#"{"alpine":{"3.20":"x"}}"#));
        assert!(check_image_tar(write(&parts).path(), &image.digest()).is_err());
        let named = format!(
            r#"{{"manifests":[{{"digest":"sha256:{}","annotations":{{"io.containerd.image.name":"docker.io/library/alpine:3.20"}}}}]}}"#,
            sha(&image.manifest)
        );
        let mut parts = image.blobs();
        parts.push(file("index.json", named.as_bytes()));
        parts.push(file("manifest.json", &image.manifest_json("null")));
        assert!(check_image_tar(write(&parts).path(), &image.digest()).is_err());
    }

    #[test]
    fn a_second_manifest_by_any_spelling_is_refused() {
        let image = Image::new("A=1");
        let foreign = br#"[{"Config":"x","RepoTags":["celld-fence:0123456789ab"]}]"#;
        for spelled in [
            vec![file("./manifest.json", foreign)],
            vec![file("/manifest.json", foreign)],
            vec![file("x/../manifest.json", foreign)],
            vec![pax_path("manifest.json"), file("innocent", foreign)],
            vec![pax_path("x/../manifest.json"), file("innocent", foreign)],
            vec![
                entry("././@LongLink", b'L', b"manifest.json\0"),
                file("innocent", foreign),
            ],
        ] {
            let mut parts = image.tar();
            parts.extend(spelled);
            assert!(check_image_tar(write(&parts).path(), &image.digest()).is_err());
        }
        // A global PAX header (it would rename every entry after it).
        let mut parts = vec![entry("PaxHeaders/g", b'g', b"20 path=manifest.json\n")];
        parts.extend(image.tar());
        assert!(check_image_tar(write(&parts).path(), &image.digest()).is_err());
        // A link standing in for the manifest.
        let mut parts = image.blobs();
        parts.push(entry("manifest.json", b'2', b""));
        assert!(check_image_tar(write(&parts).path(), &image.digest()).is_err());
    }

    #[test]
    fn a_load_names_its_image_id() {
        let id = format!("sha256:{}", "b".repeat(64));
        assert_eq!(
            loaded_image_id(&format!("{{\"stream\":\"Loaded image ID: {id}\\n\"}}\n")),
            Some(id.clone())
        );
        assert_eq!(
            loaded_image_id("{\"stream\":\"Loaded image: celld-image:x\\n\"}"),
            None
        );
        assert_eq!(
            built_image_id(&format!(
                "{{\"stream\":\"Step 1/2\"}}\n{{\"aux\":{{\"ID\":\"{id}\"}}}}\n"
            ))
            .unwrap(),
            id
        );
        assert_eq!(
            built_image_id(&format!("{{\"stream\":\"{id}\\n\"}}")).unwrap(),
            id
        );
        assert!(built_image_id("{\"errorDetail\":{\"message\":\"pull access denied\"}}").is_err());
        assert!(built_image_id("{\"stream\":\"Step 1/2\"}").is_err());
    }

    #[test]
    fn the_fence_builds_on_a_pinned_base() {
        let from = FENCE_DOCKERFILE.lines().next().unwrap();
        let (_, digest) = from
            .split_once("@sha256:")
            .expect("FROM is pinned by digest");
        assert_eq!(digest.len(), 64);
    }

    #[test]
    fn the_operators_runtime_is_the_nodes() {
        assert_eq!(
            container_runtime(Some("runsc"), None).unwrap(),
            Some("runsc")
        );
        assert_eq!(
            container_runtime(Some("runsc"), Some("runsc")).unwrap(),
            Some("runsc")
        );
        assert!(container_runtime(Some("runsc"), Some("runc")).is_err());
        assert_eq!(
            container_runtime(None, Some("runsc")).unwrap(),
            Some("runsc")
        );
        assert_eq!(container_runtime(None, None).unwrap(), None);
        assert_eq!(
            container_runtime(Some(""), Some("runsc")).unwrap(),
            Some("runsc")
        );
    }

    #[tokio::test]
    async fn a_capture_stops_at_its_limit() {
        let (mut client, mut server) = tokio::io::duplex(1 << 16);
        tokio::spawn(async move {
            let zeros = vec![0u8; 8192];
            while tokio::io::AsyncWriteExt::write_all(&mut client, &zeros)
                .await
                .is_ok()
            {}
        });
        let read = tokio::time::timeout(
            Duration::from_secs(5),
            read_capped(&mut server, CAPTURE_LIMIT),
        )
        .await;
        assert!(read.expect("it stops on its own").is_err());
        let (mut client, mut server) = tokio::io::duplex(1 << 16);
        tokio::io::AsyncWriteExt::write_all(&mut client, b"12345\n")
            .await
            .unwrap();
        drop(client);
        assert_eq!(
            read_capped(&mut server, CAPTURE_LIMIT).await.unwrap(),
            b"12345\n"
        );
    }
}

#[cfg(test)]
mod published_ports_tests {
    use super::*;

    /// Published ports are the node's choice: on loopback, below the
    /// ephemeral range, distinct, and never one the node holds (an engine
    /// beside the node cannot see its sockets, and a port the node uses
    /// never reaches the container: browser drill, Chrome "not listening on
    /// port 9222" for 120 s behind a wrangler holding the same port).
    #[test]
    fn published_ports_avoid_the_nodes_own() {
        let held: Vec<std::net::TcpListener> = (0..400)
            .filter_map(|n| {
                std::net::TcpListener::bind(("127.0.0.1", PUBLISHED_PORTS.start + n * 25)).ok()
            })
            .collect();
        let held_ports: std::collections::HashSet<u16> = held
            .iter()
            .map(|l| l.local_addr().unwrap().port())
            .collect();
        for _ in 0..50 {
            let bindings = published_ports(&[9222, 9223]).unwrap();
            let mut seen = Vec::new();
            for key in ["9222/tcp", "9223/tcp"] {
                let binding = &bindings[key][0];
                assert_eq!(binding["HostIp"], "127.0.0.1");
                let port: u16 = binding["HostPort"].as_str().unwrap().parse().unwrap();
                assert!(
                    PUBLISHED_PORTS.contains(&port),
                    "{port} is below the ephemeral range"
                );
                assert!(!held_ports.contains(&port), "{port} is held on the node");
                seen.push(port);
            }
            assert_ne!(seen[0], seen[1]);
        }
    }
}
