//! The release manifest (spike 11): what the deployment tooling compiled
//! from the bundle's declarations for one environment (`cli/manifest.ts`),
//! and the host's enforcement of it.
//!
//! - **Namespaces** become permissions: where a namespace's cells may send
//!   requests and open sockets (`outbound`), who may call them (`callers`),
//!   which services, databases and object stores they may use, and their
//!   per-cell limits (spike 10's sharing knobs).
//! - **Services** name other deployments (`service()`); the host routes a
//!   call to one through the service directory.
//! - **Databases** and **object stores** name their credentials by secret;
//!   the host resolves secrets from its own store and never puts a
//!   database's in the manifest or a cell's `env`.
//! - **Cells** name their namespace and their `onDeploy` keys.
//!
//! Without a manifest (spikes 2-10) nothing is enforced. A cell whose class
//! names no namespace is unrestricted.

use crate::host::WireError;
use crate::protocol::ErrorCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    /// Content hash of the bundle and this manifest (without the field itself).
    pub release: String,
    pub deployment: String,
    pub environment: String,
    #[serde(default)]
    pub cells: HashMap<String, CellEntry>,
    #[serde(default)]
    pub namespaces: HashMap<String, NamespacePolicy>,
    #[serde(default)]
    pub services: HashMap<String, ServiceEntry>,
    #[serde(default)]
    pub databases: HashMap<String, DatabaseEntry>,
    #[serde(default)]
    pub object_stores: HashMap<String, ObjectStoreEntry>,
    /// The configuration modules' values for this environment, merged into
    /// every cell's `env`.
    #[serde(default)]
    pub config: serde_json::Map<String, Value>,
    /// What the app process is given (`app()`).
    #[serde(default)]
    pub app: AppPolicy,
}

/// What the deployment's app process may use: secrets (as values in its
/// env), databases and object stores.
#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppPolicy {
    #[serde(default)]
    pub secrets: Vec<String>,
    #[serde(default)]
    pub databases: Vec<String>,
    #[serde(default)]
    pub object_stores: Vec<String>,
    /// Where its handlers may send (`worker({ outbound })`). Absent:
    /// nowhere. An app process's requests go through the node, which
    /// holds them to this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outbound: Option<Outbound>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CellEntry {
    pub namespace: Option<String>,
    #[serde(default)]
    pub on_deploy: Vec<String>,
    /// Methods fewer callers may use than the namespace admits: each with
    /// who may (the namespace's caller forms).
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub restricted: std::collections::BTreeMap<String, Vec<String>>,
    /// The cell type's storage version, when it declares one (`cell/storage.ts`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage: Option<String>,
    /// sqlite-vec on the type's connection (`CellOptions.sqliteVec`): the
    /// executor loads it before cellguard, which then allows `vec0`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sqlite_vec: bool,
    /// The container each cell of this type may run (docs/environments.md, "Containers").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container: Option<ContainerEntry>,
}

/// A cell type's container: its image, by the content reference the
/// deploy saved it under, and its size.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ContainerEntry {
    pub image: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_instances: Option<u64>,
    /// The OCI runtime (`runsc` for gVisor); the node's default without one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    /// Where its containers see their packs: `{ mount, outbox }` paths inside the container.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packs: Option<PacksEntry>,
}

/// A cell type's pack directories, inside its containers.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
pub struct PacksEntry {
    pub mount: String,
    pub outbox: String,
}

/// `outbound`: `"any"`, `"none"` or `{ "hosts": [...] }`.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(untagged)]
pub enum Outbound {
    Keyword(String),
    Hosts { hosts: Vec<String> },
}

impl Outbound {
    /// Whether it admits `host:port`: `Some(named)` when it does, `named`
    /// when by an entry that is that host itself (not `any`, not a wildcard).
    pub fn admits(&self, host: &str, port: Option<u16>) -> Option<bool> {
        match self {
            Outbound::Keyword(keyword) if keyword == "any" => Some(false),
            Outbound::Keyword(_) => None,
            Outbound::Hosts { hosts } => {
                let admitted: Vec<&String> = hosts
                    .iter()
                    .filter(|pattern| host_matches(pattern, host, port))
                    .collect();
                // A host named as itself is named; `*` and `*.domain` are not (so not a private address).
                (!admitted.is_empty())
                    .then(|| admitted.iter().any(|pattern| !pattern.starts_with('*')))
            }
        }
    }
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub in_flight: Option<usize>,
    pub cpu: Option<f64>,
    pub cpu_throttle: Option<f64>,
    pub cpu_evict_s: Option<u64>,
    pub cells_per_process: Option<usize>,
    /// Spike 12: the namespace's process memory budget. A process holding
    /// its cells is killed past it, and takes no more cells (and its memory
    /// rule fences the biggest allocator) past three quarters of it.
    pub memory_mi_b: Option<u64>,
    /// Spike 13: each cell's database may grow to this many MiB (SQLite's
    /// `max_page_count`, set as its connection opens; a write past it fails
    /// `SQLITE_FULL` in the application). Bounds one cell's storage, and so
    /// its share of the bucket bill, whatever its code does.
    pub storage_mi_b: Option<u64>,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct NamespacePolicy {
    pub outbound: Option<Outbound>,
    pub callers: Option<Vec<String>>,
    #[serde(default)]
    pub services: Vec<String>,
    #[serde(default)]
    pub databases: Vec<String>,
    #[serde(default)]
    pub object_stores: Vec<String>,
    /// The secrets its cells are given as values in their env.
    #[serde(default)]
    pub secrets: Vec<String>,
    #[serde(default)]
    pub limits: Limits,
    /// What a release does to its cells' open outbound WebSockets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sockets: Option<SocketPolicy>,
}

/// `sockets`: `onRelease` is `close` (the default: a cell moves to a new
/// release at once, and its outbound WebSockets end) or `hold` (a cell with
/// one open stays on its release until it closes, at most `holdMs`).
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SocketPolicy {
    pub on_release: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold_ms: Option<u64>,
}

/// How long a release waits for a cell's outbound WebSockets when its
/// namespace says `hold` and names no time.
pub const DEFAULT_SOCKET_HOLD_MS: u64 = 15 * 60_000;

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct ServiceEntry {
    pub deployment: String,
}

/// A value from configuration or a secret's name.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(untagged)]
pub enum Setting {
    Secret { secret: String },
    Value { value: String },
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct DatabaseEntry {
    pub adapter: String,
    pub url: Setting,
    /// Server connections the node keeps for it, all cells together.
    #[serde(default)]
    pub pool: Option<usize>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ObjectStoreEntry {
    pub endpoint: Setting,
    pub bucket: Setting,
    #[serde(default)]
    pub region: Option<String>,
    /// Absent for a `gs://` store, which the node reaches with its own identity.
    #[serde(default)]
    pub access_key_id: Option<Setting>,
    #[serde(default)]
    pub secret_access_key: Option<Setting>,
}

impl ObjectStoreEntry {
    /// What a process granted the store is given: where it is, never its
    /// keys. The node keeps them, and does the store's operations itself
    /// (`objects`).
    pub fn for_process(
        &self,
        secrets: &Secrets,
    ) -> Result<crate::protocol::ResolvedObjectStore, WireError> {
        Ok(crate::protocol::ResolvedObjectStore {
            endpoint: secrets.resolve(&self.endpoint)?,
            bucket: secrets.resolve(&self.bucket)?,
            region: self.region.clone().unwrap_or_else(|| "us-east-1".into()),
        })
    }
}

/// Who is calling a cell (spike 11), as the host established it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Caller {
    /// The runtime itself: alarms, `onDeploy`, harness diagnostics.
    Runtime,
    /// The deployment's app process.
    App,
    /// The node's internal `/do/` route, with no caller named.
    Ingress,
    /// A cell of this deployment, by its namespace (`None`: none declared).
    Cell {
        class: String,
        namespace: Option<String>,
    },
    /// Another deployment, verified at its `/svc/` entry.
    Deployment(String),
}

impl Caller {
    /// The wire form a call's chain carries between nodes of a deployment.
    pub fn wire(&self) -> String {
        match self {
            Caller::Runtime => "runtime".into(),
            Caller::App => "app".into(),
            Caller::Ingress => "ingress".into(),
            Caller::Cell { class, namespace } => match namespace {
                Some(ns) => format!("namespace:{ns}/{class}"),
                None => format!("cell:{class}"),
            },
            Caller::Deployment(name) => format!("deployment:{name}"),
        }
    }

    pub fn parse(wire: Option<&str>) -> Caller {
        match wire {
            None | Some("ingress") => Caller::Ingress,
            Some("runtime") => Caller::Runtime,
            Some("app") => Caller::App,
            Some(other) => {
                if let Some(rest) = other.strip_prefix("namespace:") {
                    let (ns, class) = rest.split_once('/').unwrap_or((rest, ""));
                    Caller::Cell {
                        class: class.into(),
                        namespace: Some(ns.into()),
                    }
                } else if let Some(class) = other.strip_prefix("cell:") {
                    Caller::Cell {
                        class: class.into(),
                        namespace: None,
                    }
                } else if let Some(name) = other.strip_prefix("deployment:") {
                    Caller::Deployment(name.into())
                } else {
                    Caller::Ingress
                }
            }
        }
    }
}

fn capability(message: String) -> WireError {
    WireError::new(ErrorCode::Capability, message)
}

/// `host` matches `pattern`: exact (`host` or `host:port`), or `*.suffix`.
pub fn host_matches(pattern: &str, host: &str, port: Option<u16>) -> bool {
    // `*`: any host, as `any` admits (and, beside it, hosts named as themselves).
    if pattern == "*" {
        return true;
    }
    let with_port = port.map(|p| format!("{host}:{p}"));
    if pattern == host || with_port.as_deref() == Some(pattern) {
        return true;
    }
    if let Some(suffix) = pattern.strip_prefix("*.") {
        let (pattern_host, pattern_port) = match suffix.rsplit_once(':') {
            Some((h, p)) => (h, p.parse::<u16>().ok()),
            None => (suffix, None),
        };
        let host_ok = host.ends_with(&format!(".{pattern_host}"));
        return host_ok && (pattern_port.is_none() || pattern_port == port);
    }
    false
}

/// Splits `host:port`, `[v6]:port` or a URL's authority.
pub fn split_address(address: &str) -> (String, Option<u16>) {
    if let Some(rest) = address.strip_prefix('[') {
        if let Some((host, port)) = rest.split_once("]:") {
            return (host.to_string(), port.parse().ok());
        }
        return (rest.trim_end_matches(']').to_string(), None);
    }
    match address.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') => (host.to_string(), port.parse().ok()),
        _ => (address.to_string(), None),
    }
}

impl Manifest {
    pub fn namespace_of(&self, class: &str) -> Option<&str> {
        self.cells.get(class).and_then(|c| c.namespace.as_deref())
    }

    pub fn policy(&self, class: &str) -> Option<&NamespacePolicy> {
        self.namespace_of(class)
            .and_then(|ns| self.namespaces.get(ns))
    }

    /// May a `class` cell send to (or connect to) `address`? `Ok(named)`:
    /// whether the release names that host itself, which a private address
    /// needs (egress.rs).
    pub fn check_outbound(&self, class: &str, address: &str) -> Result<bool, WireError> {
        let Some(policy) = self.policy(class) else {
            return Ok(false);
        };
        let (host, port) = split_address(address);
        // (A namespace that says nothing may send anywhere public.)
        let allowed = policy
            .outbound
            .as_ref()
            .map_or(Some(false), |outbound| outbound.admits(&host, port));
        if let Some(named) = allowed {
            Ok(named)
        } else {
            Err(capability(format!(
                "namespace {}: outbound to {address} is not allowed",
                self.namespace_of(class).unwrap_or("?")
            )))
        }
    }

    /// May `caller` call a `class` cell?
    pub fn check_caller(&self, class: &str, caller: &Caller) -> Result<(), WireError> {
        if *caller == Caller::Runtime {
            return Ok(());
        }
        let Some(ns) = self.namespace_of(class) else {
            return Ok(());
        };
        let policy = self.namespaces.get(ns).cloned().unwrap_or_default();
        let allowed = match &policy.callers {
            // Default: the app, the ingress, and this deployment's cells.
            None => !matches!(caller, Caller::Deployment(_)),
            Some(callers) => callers.iter().any(|spec| caller_matches(spec, caller)),
        };
        if allowed {
            Ok(())
        } else {
            Err(capability(format!(
                "namespace {ns}: {} may not call {class}",
                caller.wire()
            )))
        }
    }

    /// The service `name`, if a `class` cell may use it.
    pub fn service_for(&self, class: Option<&str>, name: &str) -> Result<&ServiceEntry, WireError> {
        let service = self
            .services
            .get(name)
            .ok_or_else(|| capability(format!("no service {name} is declared")))?;
        if let Some(class) = class {
            if let Some(ns) = self.namespace_of(class) {
                let granted = self
                    .namespaces
                    .get(ns)
                    .is_some_and(|p| p.services.iter().any(|s| s == name));
                if !granted {
                    return Err(capability(format!(
                        "namespace {ns} does not grant service {name}"
                    )));
                }
            }
        }
        Ok(service)
    }

    /// The databases a `class` cell may use (a cell with no namespace: none).
    pub fn databases_for(&self, class: &str) -> Vec<String> {
        self.policy(class)
            .map(|p| p.databases.clone())
            .unwrap_or_default()
    }

    pub fn object_stores_for(&self, class: &str) -> Vec<String> {
        self.policy(class)
            .map(|p| p.object_stores.clone())
            .unwrap_or_default()
    }

    pub fn limits(&self, class: &str) -> Limits {
        self.policy(class)
            .map(|p| p.limits.clone())
            .unwrap_or_default()
    }

    /// May the app process send to `address`? `Ok(named)` as for a cell. A
    /// Worker that declares no `outbound` sends nowhere.
    pub fn check_app_outbound(&self, address: &str) -> Result<bool, WireError> {
        let (host, port) = split_address(address);
        match &self.app.outbound {
            None => Err(capability(format!("outbound to {address}: this Worker declares no outbound hosts (worker({{ outbound: {{ hosts: [...] }} }}), or 'any')"))),
            Some(outbound) => outbound.admits(&host, port).ok_or_else(|| capability(format!("outbound to {address} is not among this Worker's outbound hosts"))),
        }
    }

    /// How long a release holds a cell of `class` that has an outbound
    /// WebSocket open; `None` when its namespace does not hold.
    pub fn socket_hold(&self, class: &str) -> Option<std::time::Duration> {
        let policy = self
            .namespaces
            .get(self.namespace_of(class)?)?
            .sockets
            .as_ref()?;
        (policy.on_release == "hold").then(|| {
            std::time::Duration::from_millis(policy.hold_ms.unwrap_or(DEFAULT_SOCKET_HOLD_MS))
        })
    }

    /// A method the cell type restricts is its listed callers' alone (and
    /// the runtime's). The namespace's own check comes first.
    pub fn check_method(
        &self,
        class: &str,
        method: &str,
        caller: &Caller,
    ) -> Result<(), WireError> {
        if *caller == Caller::Runtime {
            return Ok(());
        }
        let Some(allowed) = self
            .cells
            .get(class)
            .and_then(|entry| entry.restricted.get(method))
        else {
            return Ok(());
        };
        if allowed.iter().any(|spec| caller_matches(spec, caller)) {
            Ok(())
        } else {
            Err(capability(format!(
                "{class}.{method} is not {}'s to call",
                caller.wire()
            )))
        }
    }

    /// The cells to call `onDeploy` on: `(class, key)`.
    pub fn deploy_targets(&self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for (class, entry) in &self.cells {
            for key in &entry.on_deploy {
                out.push((class.clone(), key.clone()));
            }
        }
        out.sort();
        out
    }

    pub fn release_value(&self) -> Value {
        serde_json::json!({ "id": self.release, "deployment": self.deployment, "environment": self.environment })
    }
}

/// Whether a declared caller (`app`, `ingress`, `namespace:N`, `deployment:D`, `*`) is `caller`.
fn caller_matches(spec: &str, caller: &Caller) -> bool {
    match (spec, caller) {
        ("*", _) => true,
        ("app", Caller::App) => true,
        ("ingress", Caller::Ingress) => true,
        (
            spec,
            Caller::Cell {
                namespace: Some(n), ..
            },
        ) => spec.strip_prefix("namespace:") == Some(n.as_str()),
        (spec, Caller::Deployment(d)) => spec.strip_prefix("deployment:") == Some(d.as_str()),
        _ => false,
    }
}

/// The host's secrets (`INKIBRA_CELL_SECRETS_FILE`: a JSON object of strings).
#[derive(Default, Clone)]
pub struct Secrets(HashMap<String, String>);

impl Secrets {
    pub fn from_map(values: HashMap<String, String>) -> Secrets {
        Secrets(values)
    }

    /// A secret's value, for code that is given it (a namespace's or the app's `secrets`).
    pub fn get(&self, name: &str) -> Option<&str> {
        self.0.get(name).map(String::as_str)
    }

    pub fn from_value(value: &Value) -> Secrets {
        let mut map = HashMap::new();
        if let Some(object) = value.as_object() {
            for (k, v) in object {
                if let Some(s) = v.as_str() {
                    map.insert(k.clone(), s.to_string());
                }
            }
        }
        Secrets(map)
    }

    pub fn resolve(&self, setting: &Setting) -> Result<String, WireError> {
        match setting {
            Setting::Value { value } => Ok(value.clone()),
            Setting::Secret { secret } => self.0.get(secret).cloned().ok_or_else(|| {
                WireError::new(
                    ErrorCode::Capability,
                    format!("secret {secret} is not available on this node"),
                )
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_process_never_gets_a_stores_keys() {
        let secrets = Secrets(HashMap::from([
            ("KEY".to_string(), "AKID".to_string()),
            ("SECRET".to_string(), "s3cr3t".to_string()),
        ]));
        let entry = ObjectStoreEntry {
            endpoint: Setting::Value {
                value: "https://s3.example.com".into(),
            },
            bucket: Setting::Value {
                value: "blobs".into(),
            },
            region: None,
            access_key_id: Some(Setting::Secret {
                secret: "KEY".into(),
            }),
            secret_access_key: Some(Setting::Secret {
                secret: "SECRET".into(),
            }),
        };
        let given = serde_json::to_value(entry.for_process(&secrets).unwrap()).unwrap();
        assert_eq!(
            given,
            serde_json::json!({ "endpoint": "https://s3.example.com", "bucket": "blobs", "region": "us-east-1" })
        );
    }

    use super::*;

    fn manifest() -> Manifest {
        serde_json::from_value(serde_json::json!({
            "release": "r1", "deployment": "web", "environment": "preview",
            "cells": {
                "agent": { "namespace": "agents", "onDeploy": ["main"] },
                "ledger": { "namespace": "billing" },
                "free": {}
            },
            "namespaces": {
                "agents": { "outbound": { "hosts": ["api.openai.com", "*.example.com", "127.0.0.1:9000"] }, "services": ["billing"], "limits": { "inFlight": 4, "cellsPerProcess": 20, "memoryMiB": 512 } },
                "billing": { "outbound": "none", "callers": ["namespace:agents", "deployment:shop"] }
            },
            "services": { "billing": { "deployment": "billing" } }
        }))
        .unwrap()
    }

    #[test]
    fn outbound_hosts() {
        let m = manifest();
        assert!(m.check_outbound("agent", "api.openai.com:443").is_ok());
        assert!(m.check_outbound("agent", "x.example.com").is_ok());
        assert!(m.check_outbound("agent", "example.com").is_err());
        assert!(m.check_outbound("agent", "127.0.0.1:9000").is_ok());
        assert!(m.check_outbound("agent", "127.0.0.1:9001").is_err());
        assert!(m.check_outbound("ledger", "api.openai.com").is_err());
        assert!(m.check_outbound("free", "anywhere:1").is_ok());
    }

    #[test]
    fn any_host_beside_named_ones() {
        // `*` admits any host as `any` does (not named: no private address), and a host named beside it is named.
        let outbound: Outbound =
            serde_json::from_value(serde_json::json!({ "hosts": ["*", "127.0.0.1:9000"] }))
                .unwrap();
        assert_eq!(outbound.admits("api.example.com", Some(443)), Some(false));
        assert_eq!(outbound.admits("127.0.0.1", Some(9000)), Some(true));
        assert_eq!(outbound.admits("127.0.0.1", Some(9001)), Some(false));
        let wildcard: Outbound =
            serde_json::from_value(serde_json::json!({ "hosts": ["*.example.com"] })).unwrap();
        assert_eq!(wildcard.admits("x.example.com", None), Some(false));
    }

    #[test]
    fn callers() {
        let m = manifest();
        let agent = Caller::Cell {
            class: "agent".into(),
            namespace: Some("agents".into()),
        };
        assert!(m.check_caller("ledger", &agent).is_ok());
        assert!(m.check_caller("ledger", &Caller::App).is_err());
        assert!(m
            .check_caller("ledger", &Caller::Deployment("shop".into()))
            .is_ok());
        assert!(m
            .check_caller("ledger", &Caller::Deployment("evil".into()))
            .is_err());
        assert!(m.check_caller("ledger", &Caller::Runtime).is_ok());
        // The default: this deployment, never another.
        assert!(m.check_caller("agent", &Caller::App).is_ok());
        assert!(m
            .check_caller("agent", &Caller::Deployment("shop".into()))
            .is_err());
        assert_eq!(Caller::parse(Some(&agent.wire())), agent);
    }

    #[test]
    fn services_and_limits() {
        let m = manifest();
        assert!(m.service_for(Some("agent"), "billing").is_ok());
        assert!(m.service_for(Some("ledger"), "billing").is_err());
        assert_eq!(m.limits("agent").in_flight, Some(4));
        // Spike 12: the limits the host applies per namespace, as the CLI writes them.
        assert_eq!(m.limits("agent").cells_per_process, Some(20));
        assert_eq!(m.limits("agent").memory_mi_b, Some(512));
        assert_eq!(m.limits("ledger").memory_mi_b, None);
        assert_eq!(
            m.deploy_targets(),
            vec![("agent".to_string(), "main".to_string())]
        );
    }

    #[test]
    fn restricted_methods() {
        let m: Manifest = serde_json::from_value(serde_json::json!({
            "release": "r", "deployment": "d", "environment": "e",
            "namespaces": { "queues": { "callers": ["app", "ingress", "deployment:sender"] } },
            "cells": { "queue": { "namespace": "queues", "restricted": { "operate": ["ingress"], "settle": ["app"] } } }
        }))
        .unwrap();
        let sender = Caller::Deployment("sender".into());
        // The namespace admits all three; the method narrows it.
        for caller in [&Caller::App, &Caller::Ingress, &sender] {
            assert!(m.check_caller("queue", caller).is_ok());
            assert!(m.check_method("queue", "send", caller).is_ok());
        }
        assert!(m.check_method("queue", "operate", &Caller::Ingress).is_ok());
        assert!(m.check_method("queue", "operate", &Caller::App).is_err());
        assert!(m.check_method("queue", "operate", &sender).is_err());
        assert!(m.check_method("queue", "settle", &Caller::App).is_ok());
        assert!(m.check_method("queue", "settle", &sender).is_err());
        assert!(m.check_method("queue", "settle", &Caller::Ingress).is_err());
        assert!(m.check_method("queue", "operate", &Caller::Runtime).is_ok());
    }
}
