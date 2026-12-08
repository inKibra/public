//! The wire protocol between the trusted host (celld's Bun engine and the
//! executor host) and its Bun processes: cell executors and app processes.
//!
//! **This module is the protocol's only definition** (inKibra/core#1479).
//! Its JSON Schema (`executor/protocol.schema.json`) is generated from these
//! types with `schemars`, and the TypeScript types the Bun side imports
//! (`executor/protocol.gen.ts`) are generated from that schema. A test
//! regenerates both and fails on any difference, so the two sides cannot
//! drift: before this, each side wrote the messages by hand, and they had
//! already diverged (`ticket-result`, `Chain.caller`).
//!
//! Framing: one JSON object per line over one Unix socket per process. The
//! host creates the socket before the process starts, so the channel itself
//! identifies the caller. Every message carries `t`, its kind; messages
//! about one cell of a process holding several carry `slot`.
//!
//! Versioning: a process names [`PROTOCOL_VERSION`] in `ready`. The host
//! serves the current version and the one before it ([`supported`]), so a
//! runtime can roll while processes of the previous runtime still run
//! (design v0.5, "Mixed runtimes are normal too"), and refuses any other
//! version with an error that says so.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// The protocol this host and its processes speak. Version 1 was the
/// hand-written protocol (no version in `ready`); 2 is the generated one.
pub const PROTOCOL_VERSION: u32 = 2;

/// Whether a host serves a process that announced `version` (`None`: it
/// announced none, so version 1): the current version and the one before.
pub fn supported(version: Option<u32>) -> bool {
    let version = version.unwrap_or(1);
    version == PROTOCOL_VERSION || version + 1 == PROTOCOL_VERSION
}

// ---- literals ---------------------------------------------------------------

/// The JSON literal `true`: discriminates a success (`ok: true`) from a
/// failure (`ok: false`) in replies, so the TypeScript side can narrow on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct True;
/// The JSON literal `false` (see [`True`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct False;

macro_rules! literal_bool {
    ($ty:ident, $value:literal) => {
        impl Serialize for $ty {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                s.serialize_bool($value)
            }
        }
        impl<'de> Deserialize<'de> for $ty {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                if bool::deserialize(d)? == $value {
                    Ok($ty)
                } else {
                    Err(serde::de::Error::custom(concat!("expected ", stringify!($value))))
                }
            }
        }
        impl JsonSchema for $ty {
            fn inline_schema() -> bool {
                true
            }
            fn schema_name() -> std::borrow::Cow<'static, str> {
                stringify!($ty).into()
            }
            fn json_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
                schemars::json_schema!({ "type": "boolean", "const": $value })
            }
        }
    };
}
literal_bool!(True, true);
literal_bool!(False, false);

// ---- shared types -----------------------------------------------------------

/// A cell instance: the exported cell's id and the instance key.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug, PartialEq, Eq)]
pub struct CellRef {
    pub cell: String,
    pub key: String,
}

impl CellRef {
    pub fn new(cell: &str, key: &str) -> Self {
        Self {
            cell: cell.into(),
            key: key.into(),
        }
    }
    pub fn id(&self) -> String {
        format!("{}/{}", self.cell, self.key)
    }
}

/// The call chain an invocation runs in (design v0.5: every RPC carries one).
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct Chain {
    pub id: String,
    /// `cell/key` of every invocation waiting in this chain, outermost first.
    pub stack: Vec<String>,
    /// Absolute deadline, ms since the epoch.
    pub deadline: f64,
    /// Spike 11: who makes this hop of the call (`manifest::Caller::wire`),
    /// set by the host that sends it, never by application code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller: Option<String>,
}

/// What an output depends on, as the process reports it: its write-position
/// fingerprint (`null` when no database is open yet), the fingerprint when
/// the invocation that produced it started, its call chain, and whether that
/// invocation's own statements wrote (with interleaving the fingerprint also
/// moves for other invocations' writes, so only this tells a writer from a
/// reader; `null` outside an invocation).
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug, Default, PartialEq)]
pub struct Ticket {
    #[schemars(extend("x-required" = true))]
    pub fingerprint: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("x-nullable" = true))]
    pub start: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("x-nullable" = true))]
    pub chain: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("x-nullable" = true))]
    pub wrote: Option<bool>,
}

/// Why a call, fetch or output failed.
#[derive(
    Serialize, Deserialize, JsonSchema, Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord,
)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    /// A calls B calls A: refused at once rather than deadlocking.
    CallCycle,
    DeadlineExceeded,
    /// The output gate refused the output (its writes did not become durable).
    OutputGate,
    /// The cell (or its process) was fenced: its ownership is gone.
    Fenced,
    /// The cell's namespace does not grant what it asked for.
    Capability,
    /// The application threw, or an outbound connection failed.
    Application,
    /// Spike 10: the callee has too many calls in flight.
    Overloaded,
    NotFound,
    NotOwner,
    Unavailable,
    UnknownOutcome,
    /// The answer came from an ownership epoch older than one the receiver
    /// has already seen answer for that cell (a paused owner's late answer).
    /// The receiver refused it; the caller retries.
    StaleEpoch,
    /// celld's deploy path: a module that does not resolve.
    ModuleNotFound,
    /// The cell's storage could not be brought to its environment's head:
    /// it is not served until a release or a restore changes that
    /// (docs/cell-migrations.md).
    MigrationRequired,
    /// The cell's key names no environment this fleet runs: never created,
    /// stopped, or deleted (docs/environments.md).
    NoEnvironment,
    /// An operator stopped this cell (`cell stop`): it does not run, on any
    /// node, until it is started again. The message says why.
    CellStopped,
    /// An operator retired this cell (`cell retire`): it does not run, on
    /// any node, and its id is not given to a new cell. The message says
    /// why, and whether its data was removed.
    CellRetired,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CallCycle => "CALL_CYCLE",
            Self::DeadlineExceeded => "DEADLINE_EXCEEDED",
            Self::OutputGate => "OUTPUT_GATE",
            Self::Fenced => "FENCED",
            Self::Capability => "CAPABILITY",
            Self::Application => "APPLICATION",
            Self::Overloaded => "OVERLOADED",
            Self::NotFound => "NOT_FOUND",
            Self::NotOwner => "NOT_OWNER",
            Self::Unavailable => "UNAVAILABLE",
            Self::MigrationRequired => "MIGRATION_REQUIRED",
            Self::NoEnvironment => "NO_ENVIRONMENT",
            Self::CellStopped => "CELL_STOPPED",
            Self::CellRetired => "CELL_RETIRED",
            Self::UnknownOutcome => "UNKNOWN_OUTCOME",
            Self::StaleEpoch => "STALE_EPOCH",
            Self::ModuleNotFound => "MODULE_NOT_FOUND",
        }
    }
}

impl std::fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl PartialEq<&str> for ErrorCode {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

impl std::str::FromStr for ErrorCode {
    type Err = ();
    fn from_str(code: &str) -> Result<Self, ()> {
        serde_json::from_value(Value::String(code.into())).map_err(|_| ())
    }
}

/// A failure crossing the boundary.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct WireError {
    pub code: ErrorCode,
    pub message: String,
}

impl WireError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// An HTTP request crossing the boundary (an outbound fetch).
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct WireRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    /// base64
    #[schemars(extend("x-required" = true))]
    pub body: Option<String>,
}

/// An HTTP response crossing the boundary.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct WireResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    /// base64
    pub body: String,
}

/// A cell's committed alarm, as celld's wake protocol identifies it: the
/// deadline (`null`: none armed), the writer epoch and installation sequence
/// from `_cf_WAKE`, and the write position the commit reached. celld's core
/// arms, covers (wake entry) and fires the alarm from this.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct AlarmSnapshot {
    #[schemars(extend("x-required" = true))]
    pub at: Option<f64>,
    /// `_cf_WAKE.epoch`: the ownership epoch that installed it, 16 hex digits.
    pub epoch: String,
    pub sequence: u64,
    pub position: u64,
}

/// What an alarm firing (`__alarm`) answers, as the value of its result:
/// whether the handler ran and succeeded, and the alarm after it. celld's
/// engine reads it to settle the firing.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct AlarmOutcome {
    pub fired: bool,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The generation the firing ran (`_cf_ALARM.generation`).
    #[schemars(extend("x-required" = true))]
    pub generation: Option<u64>,
    pub retry: u64,
    #[schemars(extend("x-required" = true))]
    pub alarm: Option<AlarmSnapshot>,
    /// This firing found another still running and answered with its outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub joined: Option<bool>,
    /// Spike 11: the named alarms this firing ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub named: Option<Vec<String>>,
}

/// Spike 11: the release an activation runs under.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct ReleaseRef {
    pub id: String,
    pub deployment: String,
    pub environment: String,
}

/// How a process reads a cell that is being paged in (docs/paging.md).
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AssignPages {
    /// libcellpager as the sandbox sees it.
    pub pager_path: String,
    /// The node's page socket for the cell, as the sandbox sees it (in the
    /// cell's directory, so reachable only while the cell is opened: the
    /// pager connects when the cell is registered).
    pub socket: String,
    pub page_size: u32,
}

/// A cell's storage for an activation (docs/cell-migrations.md): the head's
/// version, the graph of versions with their artifacts, and what the process
/// is to do.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AssignStorage {
    pub mode: StorageMode,
    /// The storage version of the environment's head, for this cell type.
    pub head: String,
    /// Every version a cell may be at, with what it migrates from.
    pub graph: BTreeMap<String, StorageVersionRef>,
    /// Rows one housekeeping or migration step may touch (the node's
    /// `INKIBRA_CELL_STORAGE_STEP_ROWS`); the runner's default when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_rows: Option<u32>,
}

#[derive(Serialize, Deserialize, JsonSchema, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum StorageMode {
    /// Run the cell: create its database when it was never stored, refuse it
    /// when it is not at the head, then run its factory and its housekeeping.
    Serve,
    /// Move the cell to the head (settle each old version's housekeeping,
    /// run each migration) and answer; the factory does not run.
    CatchUp,
}

#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct StorageVersionRef {
    /// The version's storage artifact, as the process sees it (a path); empty when it has none.
    pub artifact: String,
    /// The artifact's identity (its SHA-256): what a migration in progress is tied to.
    pub hash: String,
    pub from: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
}

/// Spike 11: the cell's identity on one database its namespace grants (the
/// host's database socket; the host authenticates to the database itself).
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct DatabaseGrant {
    pub username: String,
    pub password: String,
    pub database: String,
}

/// A frame on a client's WebSocket: `text`, `binary` (base64 in `data`) or
/// `close` (its code, and the reason in `data`).
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SocketFrame {
    pub kind: String,
    #[serde(default)]
    pub data: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<u16>,
}

/// Spike 11: an object store the cell's namespace grants, resolved.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedObjectStore {
    pub endpoint: String,
    pub bucket: String,
    pub region: String,
}

/// A feature flag's state in the environment's live values.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug, Default)]
pub struct FlagState {
    /// Share of subjects (cells, tenants) with the flag on, 0-100, by a consistent hash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollout: Option<f64>,
    /// Subjects always on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub targets: Option<Vec<String>>,
    /// The kill switch: off for everyone, whatever else is set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub killed: Option<bool>,
}

/// A setting's new value for a share of subjects.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct SettingRollout {
    pub percent: f64,
    pub value: Value,
}

/// A setting's state in the environment's live values.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug, Default)]
pub struct SettingState {
    /// The value for everyone outside a rollout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    /// A new value for a share of subjects, by the same consistent hash as flags.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollout: Option<SettingRollout>,
}

/// Spike 11: the environment's live values (flags and settings).
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug, Default)]
pub struct LiveValues {
    pub version: u64,
    pub flags: BTreeMap<String, FlagState>,
    pub settings: BTreeMap<String, SettingState>,
}

/// Spike 9: how a forked process was isolated.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct Isolation {
    pub abi: u64,
    pub net: bool,
    pub scoped: bool,
}

/// Spike 9: a process forked from the template.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Forked {
    pub slot: String,
    pub forked_ms: f64,
    pub epolls: u64,
    pub isolation: Isolation,
}

/// Spike 10: one cell's cost over the last second.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CellStats {
    pub slot: u64,
    pub cpu_ms: f64,
    pub allocated: f64,
    pub deliveries: u64,
    pub queued: u64,
    #[schemars(extend("x-required" = true))]
    pub throttled: Option<f64>,
}

/// Spike 10: the objects one cell alone keeps alive.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct CellAttribution {
    pub slot: u64,
    pub objects: u64,
    pub bytes: u64,
}

// ---- replies ----------------------------------------------------------------

/// A fetch's outcome: the response, or why it did not leave.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(untagged)]
pub enum FetchOutcome {
    Ok {
        ok: True,
        response: WireResponse,
        /// The body follows as `fetch-chunk` messages and a `fetch-end`, as
        /// it arrives (`response.body` is empty): a request that asked to
        /// stream it (`stream`).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        stream: bool,
    },
    Err {
        ok: False,
        error: WireError,
    },
}

impl FetchOutcome {
    pub fn from_result(result: Result<WireResponse, WireError>) -> Self {
        match result {
            Ok(response) => Self::Ok {
                ok: True,
                response,
                stream: false,
            },
            Err(error) => Self::Err { ok: False, error },
        }
    }
}

/// A call's (or an invocation's) outcome: its value, or its error.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(untagged)]
pub enum ValueOutcome {
    Ok {
        ok: True,
        #[serde(default)]
        value: Value,
    },
    Err {
        ok: False,
        error: WireError,
    },
}

impl ValueOutcome {
    pub fn from_result(result: Result<Value, WireError>) -> Self {
        match result {
            Ok(value) => Self::Ok { ok: True, value },
            Err(error) => Self::Err { ok: False, error },
        }
    }
    pub fn into_result(self) -> Result<Value, WireError> {
        match self {
            Self::Ok { value, .. } => Ok(value),
            Self::Err { error, .. } => Err(error),
        }
    }
}

// ---- host → process ---------------------------------------------------------

/// A message from the host to a process.
// Each message is built once and serialized at once: boxing `Assign` would
// buy nothing but an allocation.
#[allow(clippy::large_enum_variant)]
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum HostMessage {
    /// Activate a cell in this process: open its database and run its factory.
    #[serde(rename_all = "camelCase")]
    Assign {
        cell: String,
        key: String,
        db_path: String,
        /// Spike 13: the namespace's per-cell storage quota, in MiB.
        #[serde(
            default,
            rename = "storageMiB",
            skip_serializing_if = "Option::is_none"
        )]
        storage_mib: Option<u64>,
        guard_path: String,
        /// sqlite-vec (libcellvec), for a cell type that asks for it
        /// (`CellOptions.sqliteVec`): loaded on the connection before the
        /// guard, which then allows `vec0`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        vec_path: Option<String>,
        /// celld's scope (`cell:key`) the activation runs under.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<String>,
        /// The ownership epoch the activation runs under.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        epoch: Option<u64>,
        /// The deployment's bindings: configuration and secrets (`env` on a Durable Object).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        env: Option<BTreeMap<String, Value>>,
        /// Spike 11: the release the activation runs under.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        release: Option<ReleaseRef>,
        /// Spike 11: the cell's identity on each database its namespace grants.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        databases: Option<BTreeMap<String, DatabaseGrant>>,
        /// Spike 11: the object stores its namespace grants, resolved.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        object_stores: Option<BTreeMap<String, ResolvedObjectStore>>,
        /// The cell's storage, when its type declares one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        storage: Option<AssignStorage>,
        /// A never-stored cell of a forked environment: the file (in the
        /// cell's directory) holding its tables as the checkpoint has them.
        /// They become the cell's database before anything else runs.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seed: Option<String>,
        /// The cell is being paged in (docs/paging.md): its database file
        /// has holes, and the process reads it through the pager, which asks
        /// the node for each page it has not seen.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pages: Option<AssignPages>,
    },
    /// The cell's directory is detached again (the database stays open).
    Revoked,
    /// Run a method of the cell.
    Invoke {
        id: u64,
        method: String,
        args: Vec<Value>,
        chain: Chain,
    },
    /// A fetch's outcome.
    FetchResult {
        id: u64,
        #[serde(flatten)]
        outcome: FetchOutcome,
    },
    /// A call's outcome.
    CallResult {
        id: u64,
        #[serde(flatten)]
        outcome: ValueOutcome,
    },
    /// A container operation's outcome.
    ContainerResult {
        id: u64,
        #[serde(flatten)]
        outcome: ValueOutcome,
    },
    /// Spike 8: a socket request's outcome (`sid` once opened).
    SocketResult {
        id: u64,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sid: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<WireError>,
    },
    /// Spike 8: bytes the peer sent (base64).
    SocketData { sid: u64, data: String },
    /// Spike 8: the end of the connection (`error: null` for a clean end).
    SocketEnd {
        sid: u64,
        #[serde(default)]
        #[schemars(extend("x-nullable" = true))]
        error: Option<String>,
    },
    /// Part of a streamed fetch's body (base64), in order.
    FetchChunk { id: u64, data: String },
    /// The end of a streamed fetch's body (`error: null` for a clean end).
    FetchEnd {
        id: u64,
        #[serde(default)]
        #[schemars(extend("x-nullable" = true))]
        error: Option<String>,
    },
    /// Spike 9: the cell was fenced: close its connection and forget it.
    Drop,
    /// Spike 10: limit the cell's deliveries to `cap` of each second (`null`: lift it).
    Throttle {
        #[schemars(extend("x-required" = true))]
        cap: Option<f64>,
    },
    /// Spike 10: collect garbage and report at once.
    Gc,
    /// Spike 10: what each cell alone keeps alive (a heap snapshot).
    Attribute,
    /// Spike 11: the cell's write position now (a database session's bytes arrived).
    Ticket { id: u64 },
    /// Spike 11: the environment's live values changed (flags, settings): process-wide.
    Live { live: LiveValues },
    /// The app process: a frame a cell sent on a WebSocket this process holds.
    WsOut { socket: String, frame: SocketFrame },
    /// What the app process is given (docs/environments.md, "The app's
    /// env"): the deployment's configuration and the secrets its release
    /// declares for it, as values; the databases it may use (its identity
    /// on the host's database socket); its object stores. Sent before the
    /// application is imported, and again when the environment's secrets
    /// change.
    #[serde(rename_all = "camelCase")]
    AppEnv {
        /// What names this process as the holder of a client's WebSocket
        /// (its node's internal address and its environment): the start of
        /// each socket's handle.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        socket_holder: Option<String>,
        env: BTreeMap<String, Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        database_socket: Option<String>,
        #[serde(default)]
        databases: BTreeMap<String, DatabaseGrant>,
        #[serde(default)]
        object_stores: BTreeMap<String, ResolvedObjectStore>,
    },
}

/// A host message with the slot it is about (spike 9: in a process holding
/// several cells, the executor's slot; absent for process-wide messages).
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct HostEnvelope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<u64>,
    #[serde(flatten)]
    pub message: HostMessage,
}

impl HostEnvelope {
    pub fn to_line(&self) -> String {
        serde_json::to_string(self).expect("a host message serializes")
    }
}

// ---- process → host ---------------------------------------------------------

/// A message from a process to the host.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum ProcessMessage {
    /// The process has started; the first message it sends.
    #[serde(rename_all = "camelCase")]
    Ready {
        pid: u32,
        bun: String,
        import_ms: f64,
        /// The protocol version the process speaks (absent: version 1).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        protocol: Option<u32>,
        /// Spike 9: forked from the template (`template.ts`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        forked: Option<Forked>,
    },
    /// The cell's database is open.
    #[serde(rename_all = "camelCase")]
    Opened {
        cell: String,
        key: String,
        journal_mode: String,
        sqlite: String,
    },
    /// The cell's factory ran: it serves calls. After a catch-up
    /// (`StorageMode::CatchUp`) the factory did not run, and `storage` says
    /// how the catch-up went.
    #[serde(rename_all = "camelCase")]
    Active {
        factory_ms: f64,
        baseline: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        storage: Option<Value>,
    },
    /// The cell's alarm changed (committed): celld's core arms or disarms it.
    Alarm { alarm: AlarmSnapshot },
    /// An outbound HTTP request; it leaves once the gate releases it.
    Fetch {
        id: u64,
        ticket: Ticket,
        request: WireRequest,
        t0: f64,
        /// Spike 11: a request to another deployment's app process (`service().fetch`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        service: Option<String>,
        /// A request to something the node itself provides (`images`): it
        /// leaves the node for nowhere, so no gate holds it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        node: Option<String>,
        /// The response's body streams back as it arrives (`fetch-chunk`,
        /// `fetch-end`), where the host can: an app process's request to
        /// another deployment's app on this fleet (an event stream, a long
        /// download). Otherwise it comes whole, as without.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        stream: bool,
        /// The request's body follows (`body` is null), as the process
        /// reads it: `fetch-body` messages and a `fetch-body-end`, in order.
        /// Where the host can (`stream`'s requests), the target reads it as
        /// it arrives; otherwise the host gathers it whole first.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        upload: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("x-nullable" = true))]
        chain: Option<Chain>,
        /// The cell sends the request itself, with its runtime's own client
        /// over a connection the host carries: this asks leave to. The host
        /// checks and gates it as a request it would send, records it, and
        /// answers (status 0) with the headers the request is to carry
        /// (`x-cell-release`, `x-cell-executor`, `x-cell-node`) and, where
        /// the operator routes the URL elsewhere, where (`x-cell-rewritten`).
        #[serde(default)]
        open: bool,
    },
    /// A call to another cell (or, spike 11, another deployment's cell).
    #[serde(rename_all = "camelCase")]
    Call {
        id: u64,
        target: CellRef,
        method: String,
        args: Vec<Value>,
        #[schemars(extend("x-required" = true))]
        chain: Option<Chain>,
        ticket: Ticket,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        service: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        deadline_ms: Option<f64>,
    },
    /// The cell's container (`ctx.container`): `op` is `status`, `start`,
    /// `monitor`, `destroy`, `signal`, `inactivity` or `fetch` (a request
    /// to one of its ports). What changes it or reaches it is an output
    /// the gate releases.
    Container {
        id: u64,
        op: String,
        #[serde(default)]
        args: Value,
        ticket: Ticket,
    },
    /// Spike 8: open an outbound TCP connection (`connect()`); an output the gate releases.
    /// The bytes are the cell's: TLS, when it asks for it, is made in its
    /// process over this connection.
    /// `websocket`: it carries a WebSocket (the cell speaks the protocol):
    /// while it is open the cell's environment does not rest, and a
    /// namespace may hold a release for it (`sockets.onRelease`).
    SocketOpen {
        id: u64,
        address: String,
        #[serde(default)]
        websocket: bool,
        /// The cell's runtime connects itself, to a socket the host makes
        /// for this connection beside the channel (`direct-<sid>.sock`):
        /// the bytes do not cross the channel. Each batch it writes is
        /// gated on the cell's write position when it arrived.
        #[serde(default)]
        direct: bool,
        /// A port of the cell's own container (`getTcpPort(port).connect()`,
        /// and a WebSocket to it): the node dials the container, and
        /// `address` only names the connection.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        container: Option<u16>,
        /// A service of the node's (`ai`: a WebSocket run of the fleet's
        /// AI): the node connects to it, and `address` only names the
        /// connection.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        node: Option<String>,
        ticket: Ticket,
    },
    /// Spike 8: a write to a socket (base64); every write is an output the gate releases, in order.
    SocketWrite {
        id: u64,
        sid: u64,
        data: String,
        ticket: Ticket,
    },
    /// Spike 8: the application closed a socket.
    SocketClose { sid: u64 },
    /// Part of an `upload` fetch's request body (base64), in order.
    FetchBody { id: u64, data: String },
    /// The end of an `upload` fetch's request body (`error: null`: it ended
    /// whole; otherwise the target's request fails with it).
    FetchBodyEnd {
        id: u64,
        #[serde(default)]
        #[schemars(extend("x-nullable" = true))]
        error: Option<String>,
    },
    /// A cell sends on a client's WebSocket that an app process holds
    /// (docs/environments.md, "WebSockets"): an output the gate releases,
    /// in the order the cell sent them.
    WsSend {
        socket: String,
        frame: SocketFrame,
        ticket: Ticket,
    },
    /// The app process: how many client WebSockets it holds now.
    WsCount { open: u64 },
    /// An invocation's streamed output; every frame passes the gate.
    Frame {
        id: u64,
        seq: u64,
        data: Value,
        ticket: Ticket,
    },
    /// An invocation's result; it passes the gate.
    Result {
        id: u64,
        #[serde(flatten)]
        outcome: ValueOutcome,
        ticket: Ticket,
    },
    /// Spike 9: the cell's connection is closed and the process holds nothing of it.
    Dropped { closed: bool },
    /// The cell's activation threw (its database could not be opened, its
    /// factory failed, a page of it could not be fetched): the start fails
    /// now, with the reason, where it used to wait out its deadline.
    Failed { error: String },
    /// Spike 10: each cell's cost over the last second (the host's sharing policy).
    Stats {
        at: f64,
        heap: f64,
        cells: Vec<CellStats>,
        /// Reported right after a full collection the host asked for.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        gc: Option<bool>,
    },
    /// Spike 10: the objects each cell alone keeps alive, most first.
    Attribution {
        at: f64,
        ms: f64,
        nodes: u64,
        cells: Vec<CellAttribution>,
    },
    /// Spike 11: the answer to `ticket`: the cell's write position.
    TicketResult { id: u64, ticket: Ticket },
}

/// A process message with the slot it is about (see [`HostEnvelope`]).
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
pub struct ProcessEnvelope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<u64>,
    #[serde(flatten)]
    pub message: ProcessMessage,
}

impl ProcessEnvelope {
    /// The host's refusal of this message, if it is a request (no executor
    /// holds its slot): the reply it waits for, failed with `error`.
    pub fn refusal(&self, error: WireError) -> Option<HostMessage> {
        Some(match &self.message {
            ProcessMessage::Fetch { id, .. } => HostMessage::FetchResult {
                id: *id,
                outcome: FetchOutcome::from_result(Err(error)),
            },
            ProcessMessage::Call { id, .. } => HostMessage::CallResult {
                id: *id,
                outcome: ValueOutcome::from_result(Err(error)),
            },
            ProcessMessage::Container { id, .. } => HostMessage::ContainerResult {
                id: *id,
                outcome: ValueOutcome::from_result(Err(error)),
            },
            ProcessMessage::SocketOpen { id, .. } | ProcessMessage::SocketWrite { id, .. } => {
                HostMessage::SocketResult {
                    id: *id,
                    ok: false,
                    sid: None,
                    error: Some(error),
                }
            }
            _ => return None,
        })
    }

    /// The message's kind, as `t` names it.
    pub fn kind(&self) -> &'static str {
        match &self.message {
            ProcessMessage::Ready { .. } => "ready",
            ProcessMessage::Opened { .. } => "opened",
            ProcessMessage::Active { .. } => "active",
            ProcessMessage::Alarm { .. } => "alarm",
            ProcessMessage::Fetch { .. } => "fetch",
            ProcessMessage::Call { .. } => "call",
            ProcessMessage::Container { .. } => "container",
            ProcessMessage::SocketOpen { .. } => "socket-open",
            ProcessMessage::SocketWrite { .. } => "socket-write",
            ProcessMessage::SocketClose { .. } => "socket-close",
            ProcessMessage::FetchBody { .. } => "fetch-body",
            ProcessMessage::FetchBodyEnd { .. } => "fetch-body-end",
            ProcessMessage::WsSend { .. } => "ws-send",
            ProcessMessage::WsCount { .. } => "ws-count",
            ProcessMessage::Frame { .. } => "frame",
            ProcessMessage::Result { .. } => "result",
            ProcessMessage::Dropped { .. } => "dropped",
            ProcessMessage::Failed { .. } => "failed",
            ProcessMessage::Stats { .. } => "stats",
            ProcessMessage::Attribution { .. } => "attribution",
            ProcessMessage::TicketResult { .. } => "ticket-result",
        }
    }
}

// ---- the fork template's reports ---------------------------------------------

/// What the fork template (`template.ts`) reports on its standard output:
/// that it is ready, and each child it forked.
#[derive(Serialize, Deserialize, JsonSchema, Clone, Debug)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum TemplateReport {
    TemplateReady {
        pid: u32,
        threads: Vec<String>,
        #[serde(flatten)]
        ready: BTreeMap<String, Value>,
    },
    Forked {
        slot: String,
        ms: f64,
    },
}

/// The whole protocol, for the generated schema.
#[derive(JsonSchema)]
#[allow(dead_code)]
pub struct Protocol {
    pub host: HostEnvelope,
    pub process: ProcessEnvelope,
    pub template: TemplateReport,
    pub alarm_outcome: AlarmOutcome,
}

/// Moves fields marked `x-required` (an `Option` that is always sent, as
/// `null` when absent) into their object's `required`, keeping them nullable:
/// `#[schemars(required)]` would drop the `null`.
fn require_marked(value: &mut Value) {
    match value {
        Value::Object(object) => {
            let marked: Vec<String> = object
                .get_mut("properties")
                .and_then(Value::as_object_mut)
                .map(|properties| {
                    properties
                        .iter_mut()
                        .filter_map(|(name, property)| {
                            property
                                .as_object_mut()?
                                .remove("x-required")
                                .map(|_| name.clone())
                        })
                        .collect()
                })
                .unwrap_or_default();
            if !marked.is_empty() {
                let required = object
                    .entry("required")
                    .or_insert_with(|| Value::Array(Vec::new()));
                if let Value::Array(required) = required {
                    for name in marked {
                        if !required.iter().any(|r| r == &Value::String(name.clone())) {
                            required.push(Value::String(name));
                        }
                    }
                }
            }
            for child in object.values_mut() {
                require_marked(child);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(require_marked),
        _ => {}
    }
}

/// The protocol's JSON Schema, as `executor/protocol.schema.json` holds it.
pub fn schema() -> Value {
    let mut schema =
        serde_json::to_value(schemars::schema_for!(Protocol)).expect("the schema serializes");
    require_marked(&mut schema);
    if let Some(object) = schema.as_object_mut() {
        object.insert("x-protocol-version".into(), PROTOCOL_VERSION.into());
    }
    schema
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn messages_keep_their_wire_shape() {
        // Lines the Bun side has always sent: parsing and re-serializing them
        // must give the same JSON (the generated protocol is wire-compatible).
        for line in [
            json!({ "t": "result", "id": 7, "slot": 3, "ok": true, "value": { "a": 1 }, "ticket": { "fingerprint": 12, "start": 10, "chain": "c", "wrote": true } }),
            json!({ "t": "result", "id": 7, "ok": false, "error": { "code": "APPLICATION", "message": "boom" }, "ticket": { "fingerprint": null } }),
            json!({ "t": "socket-write", "id": 9, "sid": 2, "data": "AAE=", "ticket": { "fingerprint": 1 } }),
            json!({ "t": "ticket-result", "id": 4, "slot": 1, "ticket": { "fingerprint": 5 } }),
            json!({ "t": "ready", "pid": 10, "bun": "1.4.4", "importMs": 12.5, "protocol": 2 }),
            json!({ "t": "stats", "at": 1.0, "heap": 2.0, "cells": [{ "slot": 1, "cpuMs": 0.5, "allocated": 10.0, "deliveries": 2, "queued": 0, "throttled": null }] }),
            json!({ "t": "call", "id": 1, "target": { "cell": "c", "key": "k" }, "method": "m", "args": [1], "chain": null, "ticket": { "fingerprint": null }, "deadlineMs": 5.0 }),
        ] {
            let parsed: ProcessEnvelope =
                serde_json::from_value(line.clone()).unwrap_or_else(|e| panic!("{line}: {e}"));
            assert_eq!(serde_json::to_value(&parsed).unwrap(), line);
        }
        let fetch = HostEnvelope {
            slot: Some(2),
            message: HostMessage::FetchResult {
                id: 5,
                outcome: FetchOutcome::from_result(Err(WireError::new(ErrorCode::Fenced, "x"))),
            },
        };
        assert_eq!(
            serde_json::to_value(&fetch).unwrap(),
            json!({ "t": "fetch-result", "slot": 2, "id": 5, "ok": false, "error": { "code": "FENCED", "message": "x" } })
        );
        let end: HostEnvelope =
            serde_json::from_value(json!({ "t": "socket-end", "sid": 1, "error": null })).unwrap();
        assert!(matches!(
            end.message,
            HostMessage::SocketEnd {
                sid: 1,
                error: None
            }
        ));
        let ok: HostEnvelope = serde_json::from_value(
            json!({ "t": "call-result", "id": 1, "ok": true, "value": [1] }),
        )
        .unwrap();
        assert!(matches!(
            ok.message,
            HostMessage::CallResult {
                outcome: ValueOutcome::Ok { .. },
                ..
            }
        ));
    }

    #[test]
    fn mismatched_messages_are_refused() {
        // A field of the wrong type, an unknown kind, a failure with no error:
        // none parses, so drift shows up as an error, not as `undefined`.
        for bad in [
            json!({ "t": "socket-write", "id": "9", "sid": 2, "data": "", "ticket": { "fingerprint": 1 } }),
            json!({ "t": "no-such-message" }),
            json!({ "t": "result", "id": 1, "ok": false, "ticket": { "fingerprint": 1 } }),
            json!({ "t": "socket-close" }),
        ] {
            assert!(
                serde_json::from_value::<ProcessEnvelope>(bad.clone()).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn the_host_serves_this_version_and_the_one_before() {
        assert!(supported(Some(PROTOCOL_VERSION)));
        assert!(supported(Some(PROTOCOL_VERSION - 1)));
        assert!(
            supported(None),
            "a process that names no version is version 1"
        );
        assert!(!supported(Some(PROTOCOL_VERSION + 1)));
        assert!(!supported(Some(0)));
    }

    #[test]
    fn error_codes_compare_with_their_wire_names() {
        assert!(ErrorCode::DeadlineExceeded == "DEADLINE_EXCEEDED");
        assert_eq!(
            "STALE_EPOCH".parse::<ErrorCode>(),
            Ok(ErrorCode::StaleEpoch)
        );
        assert_eq!(ErrorCode::Fenced.to_string(), "FENCED");
    }

    /// The checked-in schema is the one these types generate
    /// (`INKIBRA_CELL_WRITE_PROTOCOL=1 cargo test` rewrites it).
    #[test]
    fn the_checked_in_schema_is_current() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/protocol.schema.json");
        let generated = format!("{}\n", serde_json::to_string_pretty(&schema()).unwrap());
        if std::env::var_os("INKIBRA_CELL_WRITE_PROTOCOL").is_some() {
            std::fs::write(path, &generated).unwrap();
        }
        let current = std::fs::read_to_string(path).unwrap_or_default();
        assert!(
            current == generated,
            "executor/protocol.schema.json is stale: run `INKIBRA_CELL_WRITE_PROTOCOL=1 cargo test -p inkibra-cell-executor protocol` and `bun executor/gen-protocol.ts`"
        );
    }
}
