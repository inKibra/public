// inKibra Cell: warm handoff (docs/warm-handoff.md).
//
// A node that is about to give its cells up (a drain, a runtime roll) first
// asks the node that will take each one to build a copy of it from the
// bucket, while the cell is still served here. At the switch only the last
// writes cross: the outgoing node closes the cell, and sends with its
// handoff the position and checksum of the closed database; the destination
// applies the change files after its copy's position, and serves the copy
// only if it is then that database, byte for byte. Anything else, and it
// restores from the bucket as before.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use crate::actor::rank_handoff_candidates;
use crate::ltx_repl::LtxRepl;
use crate::ownership_store::BucketOwnership;
use crate::peer_auth::{self, PeerAuth};

/// A closed cell as its last owner left it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FinalState {
    pub epoch: u64,
    /// The last transaction of the closed database.
    pub txid: u64,
    /// The closed database file's checksum (`celld_ltx::replica::database_checksum`).
    pub checksum: u64,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrewarmRequest {
    pub cell: String,
    /// The epoch the asking node owns the cell at.
    pub epoch: u64,
}

static LTX: OnceLock<Arc<LtxRepl>> = OnceLock::new();
/// Outgoing: cells a peer holds a copy of, and the peer.
static PREWARMED: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);
/// Outgoing: closed cells' final states, until their handoff carries them.
static CLOSED: Mutex<Option<HashMap<String, FinalState>>> = Mutex::new(None);
/// Destination: the final states handoffs brought, until the cell starts.
static EXPECTED: Mutex<Option<HashMap<String, FinalState>>> = Mutex::new(None);

pub fn set_replication(ltx: Arc<LtxRepl>) {
    let _ = LTX.set(ltx);
}

/// On unless `CELLD_WARM_HANDOFF=0`.
pub fn enabled() -> bool {
    std::env::var("CELLD_WARM_HANDOFF").map_or(true, |value| value != "0")
}

/// How long a node that was told to stop keeps serving while its peers
/// build their copies (`CELLD_PREWARM_MS`, 10 s), at most half of its
/// shutdown time: the drain that follows is short for the cells that have
/// a copy, and the rest need what is left.
pub fn prewarm_budget(shutdown_total_ms: u64) -> Duration {
    let asked = std::env::var("CELLD_PREWARM_MS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(10_000u64);
    Duration::from_millis(asked.min(shutdown_total_ms / 2))
}

pub fn prewarmed(cell: &str) -> bool {
    prewarmed_by(cell).is_some()
}

/// Outgoing: the peer that holds a copy of `cell`: the one its handoff is
/// offered to first.
pub fn prewarmed_by(cell: &str) -> Option<String> {
    PREWARMED.lock().unwrap().as_ref()?.get(cell).cloned()
}

/// Outgoing: the cell was closed at `state`.
pub fn closed(cell: &str, state: FinalState) {
    CLOSED
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert(cell.to_string(), state);
}

/// Outgoing: what the handoff of `cell`, released at `epoch`, carries.
pub fn take_closed(cell: &str, epoch: u64) -> Option<FinalState> {
    let mut closed = CLOSED.lock().unwrap();
    let state = closed.as_mut()?.remove(cell)?;
    (state.epoch == epoch).then_some(state)
}

/// Destination: a handoff of `cell` said it was closed at `state`.
pub fn expect(cell: &str, state: FinalState) {
    EXPECTED
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert(cell.to_string(), state);
}

/// Destination: what the cell's copy must be to be served.
pub fn take_expected(cell: &str) -> Option<FinalState> {
    EXPECTED.lock().unwrap().as_mut()?.remove(cell)
}

/// A closed database file's checksum: one pass, the XOR of its pages'
/// CRC64s.
pub fn database_checksum(path: &Path) -> anyhow::Result<u64> {
    celld_ltx::replica::database_checksum(path)
        .map_err(|error| anyhow::anyhow!("checksum {}: {error}", path.display()))
}

/// Destination: build a copy of `cell` from the bucket (`/peer/prewarm`).
pub async fn accept(request: &PrewarmRequest) -> anyhow::Result<serde_json::Value> {
    anyhow::ensure!(enabled(), "warm handoff is off");
    let ltx = LTX.get().ok_or_else(|| anyhow::anyhow!("no replication"))?;
    let started = crate::asyncrt::mono_ms();
    let (txid, bytes) = ltx.prewarm(&request.cell, request.epoch).await?;
    let ms = crate::asyncrt::mono_ms().saturating_sub(started);
    tracing::info!(event = "prewarmed", cell = %request.cell, epoch = request.epoch, txid, bytes, ms, "built a copy of a cell a peer is about to hand off");
    Ok(serde_json::json!({ "ok": true, "txid": txid, "bytes": bytes, "ms": ms }))
}

/// Outgoing: ask, for every cell this node holds, the peer that would adopt
/// it to build its copy; returns when all have answered or `budget` is
/// over. `(asked, built)`.
pub async fn prewarm_resident(
    ownership: &BucketOwnership,
    auth: &Arc<PeerAuth>,
    source: &str,
    budget: Duration,
) -> (usize, usize) {
    let Some(ltx) = LTX.get().filter(|_| enabled() && !budget.is_zero()) else {
        return (0, 0);
    };
    let cells = ltx.resident();
    if cells.is_empty() {
        return (0, 0);
    }
    let peers = ownership.read_capacity_peers().await.unwrap_or_default();
    let now_ms = crate::ownership_store::now_ms();
    let http = reqwest::Client::new();
    let asked = cells.len();
    // The largest first: they gain the most, and the time may not reach
    // them all. One after another across the peers that could adopt, so
    // the copies are built on every one of them at once, and the cells do
    // not all land on one node.
    let requests = cells.into_iter().enumerate().map(|(index, (cell, epoch))| {
        let eligible: Vec<_> = rank_handoff_candidates(peers.clone(), source, &cell, now_ms)
            .into_iter()
            .filter(|peer| !peer.addr.is_empty() && peer.peer_protocol == peer_auth::PROTOCOL_VERSION)
            .collect();
        let peer = (!eligible.is_empty()).then(|| eligible[index % eligible.len()].clone());
        let http = http.clone();
        let auth = auth.clone();
        async move {
            let peer = peer?;
            let path = "/peer/prewarm";
            let body = serde_json::to_vec(&PrewarmRequest { cell: cell.clone(), epoch }).ok()?;
            let request = auth.sign(http.post(format!("http://{}{path}", peer.addr)), "POST", path, &body, &peer.node).ok()?.body(body).build().ok()?;
            let response = http.execute(request).await.ok()?;
            if !response.status().is_success() {
                tracing::info!(event = "prewarm_refused", %cell, epoch, peer = %peer.node, status = response.status().as_u16(), "a peer did not build a copy; the handoff of this cell will be cold");
                return None;
            }
            PREWARMED.lock().unwrap().get_or_insert_with(HashMap::new).insert(cell.clone(), peer.node.clone());
            Some(cell)
        }
    });
    let built = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = built.clone();
    let all = async move {
        for cell in futures_util::future::join_all(requests).await {
            if cell.is_some() {
                counted.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        }
    };
    let _ = tokio::time::timeout(budget, all).await;
    (
        asked,
        PREWARMED
            .lock()
            .unwrap()
            .as_ref()
            .map_or(0, HashMap::len)
            .max(built.load(std::sync::atomic::Ordering::Relaxed)),
    )
}
