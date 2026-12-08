//! One cell host of the fleet, as its own process: spike 2's host plus
//! celld's ownership protocol and peer routing.
//!
//! - **Node lease.** The node writes `nodes/<session>.json` with an expiry
//!   and renews it. Its authority ends a margin before that expiry, on the
//!   monotonic clock, measured from the instant before the write. A node
//!   that finds its lease lapsed fences every cell it holds and starts a new
//!   session, as a celld node that loses its lease fences itself and is
//!   restarted.
//! - **Ownership.** A cell's `own.json` names its owner session and a
//!   fencing epoch. A node acquires a cell with a conditional create, by
//!   CAS on a released record, or by seizing it once the owner's lease has
//!   expired; every acquisition advances the epoch. The new owner restores
//!   the newest lineage from the bucket, replicates into its own epoch's
//!   prefix and ships a whole-database pass before it serves.
//! - **Release.** An output leaves only after its durability proof, a
//!   re-read of `own.json` that still names this session at this epoch
//!   (celld: "acknowledgment checks ownership, not a clock"), and, inside
//!   the decision lock, a lease that is still fresh.
//! - **Routing.** A call goes to the local executor when this node owns the
//!   cell, and otherwise to the owner named by `own.json`, at the address
//!   its lease advertises. celld-logic's `Dispatcher` decides whether a
//!   failed forward may be re-sent.

use crate::bucket::{now_ms, Bucket, NodeLease, Owner};
use crate::wire::{self, Pool, PostError};
use anyhow::{Context, Result};
use celld_logic::routing::{Attempt, Dispatcher};
use inkibra_cell_executor::host::{
    Authority, BoxFuture, Cell, CellRef, Chain, Config, ErrorCode, Host, Invoked, OutputTicket,
    Router, Stamp, WireError,
};
use inkibra_cell_executor::now_us;
use inkibra_cell_executor::replicator::Faults;
use inkibra_cell_executor::{ns, verify};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;

pub struct NodeArgs {
    pub name: String,
    pub port: u16,
    pub bucket: PathBuf,
    pub run: PathBuf,
    pub bun: PathBuf,
    pub bundle_dir: PathBuf,
    pub ttl: Duration,
    /// Ablation: release without the ownership re-read or the lease check,
    /// and never self-fence. Shows the checks are what keeps one owner.
    pub no_authority: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Holding {
    Owned { epoch: u64 },
    HandingOff { epoch: u64 },
}

impl Holding {
    fn epoch(self) -> u64 {
        match self {
            Holding::Owned { epoch } | Holding::HandingOff { epoch } => epoch,
        }
    }
}

struct Lease {
    session: String,
    generation: u64,
    etag: Option<u64>,
    /// Authority ends here (monotonic).
    deadline: Instant,
}

#[derive(Clone)]
struct RemoteRoute {
    session: String,
    addr: String,
    valid_until: Instant,
}

#[derive(Deserialize, Default, Clone, Copy)]
struct FaultSpec {
    #[serde(default)]
    delay_ms: u64,
    #[serde(default)]
    crash_rate: f64,
    #[serde(default)]
    failing: bool,
}

#[derive(Deserialize, Serialize, Clone)]
pub struct CallReq {
    pub target: CellRef,
    pub method: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub chain: Option<Chain>,
    #[serde(default)]
    pub deadline_ms: Option<u64>,
}

enum Route {
    Local,
    Remote(RemoteRoute),
}

pub struct Node {
    name: String,
    addr: String,
    bucket: Bucket,
    host: Arc<Host>,
    run: PathBuf,
    ttl: Duration,
    margin: Duration,
    no_authority: bool,
    lease: Mutex<Lease>,
    cells: Mutex<HashMap<String, Holding>>,
    acquiring: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    routes: Mutex<HashMap<String, RemoteRoute>>,
    faults: Mutex<HashMap<String, FaultSpec>>,
    events: Mutex<std::fs::File>,
    pool: Pool,
    scratch: PathBuf,
    next_restore: AtomicU64,
    /// How long each ownership re-read before a release took.
    confirm_us: Mutex<Vec<f64>>,
}

fn err(code: ErrorCode, message: impl Into<String>) -> WireError {
    WireError::new(code, message)
}

/// `ledger/k` → `ledger-k`: the cell's name in the bucket.
fn bucket_name(id: &str) -> String {
    id.replace('/', "-")
}

impl Node {
    fn event(&self, mut value: Value) {
        value["t_us"] = json!(now_us());
        let mut line = value.to_string().into_bytes();
        line.push(b'\n');
        let _ = self.events.lock().unwrap().write_all(&line);
    }

    pub fn session(&self) -> String {
        self.lease.lock().unwrap().session.clone()
    }

    fn lease_fresh(&self) -> bool {
        self.lease.lock().unwrap().deadline > Instant::now()
    }

    fn holding(&self, id: &str) -> Option<Holding> {
        self.cells.lock().unwrap().get(id).copied()
    }

    // ---- the node lease ---------------------------------------------------

    async fn renew(self: &Arc<Self>) {
        let lapsed = {
            let lease = self.lease.lock().unwrap();
            lease.etag.is_some() && lease.deadline <= Instant::now()
        };
        if lapsed && !self.no_authority {
            self.self_fence("the node lease lapsed before it was renewed")
                .await;
        }
        let (session, generation, etag) = {
            let lease = self.lease.lock().unwrap();
            (lease.session.clone(), lease.generation, lease.etag)
        };
        // The expiry peers judge by is computed before the write; so is the
        // end of this node's authority, a margin earlier.
        let anchor_mono = Instant::now();
        let anchor_ms = now_ms();
        let record = NodeLease {
            session: session.clone(),
            name: self.name.clone(),
            addr: self.addr.clone(),
            expires_ms: anchor_ms + self.ttl.as_millis() as u64,
        };
        match self
            .bucket
            .put_cas(&Bucket::lease_key(&session), &record, etag)
        {
            Ok(Some(new_etag)) => {
                let mut lease = self.lease.lock().unwrap();
                if lease.generation == generation {
                    lease.etag = Some(new_etag);
                    lease.deadline = anchor_mono + self.ttl - self.margin;
                    let until_us =
                        anchor_ms as f64 * 1000.0 + (self.ttl - self.margin).as_secs_f64() * 1e6;
                    drop(lease);
                    self.event(json!({ "t": "lease", "session": session, "authority_until_us": until_us, "expires_ms": record.expires_ms }));
                }
            }
            Ok(None) => {
                if !self.no_authority {
                    self.self_fence("the node lease record was replaced").await;
                }
            }
            Err(error) => eprintln!("lease renewal: {error:#}"),
        }
    }

    /// Fences every cell this node holds and continues under a new session.
    async fn self_fence(self: &Arc<Self>, reason: &str) {
        let held: Vec<(String, Holding)> = self.cells.lock().unwrap().drain().collect();
        let old = self.session();
        for (id, holding) in &held {
            self.evict_held(id, holding.epoch(), &old, reason).await;
        }
        self.routes.lock().unwrap().clear();
        let mut lease = self.lease.lock().unwrap();
        lease.generation += 1;
        lease.session = format!("{}.{}", self.name, lease.generation);
        lease.etag = None;
        lease.deadline = Instant::now();
        self.event(json!({
            "t": "self_fence",
            "session": old,
            "new_session": lease.session,
            "reason": reason,
            "cells": held.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>(),
        }));
    }

    async fn evict_held(&self, id: &str, epoch: u64, session: &str, reason: &str) {
        let fenced_us = now_us();
        let report = self.host.remove_cell(id).await;
        self.event(json!({
            "t": "fence",
            "cell": id,
            "session": session,
            "epoch": epoch,
            "fenced_us": fenced_us,
            "reason": reason,
            "report": report,
        }));
    }

    /// Stops holding `id` at `epoch` (another node owns it now).
    async fn evict(&self, id: &str, epoch: u64, reason: &str) {
        let removed = {
            let mut cells = self.cells.lock().unwrap();
            match cells.get(id) {
                Some(h) if h.epoch() == epoch => cells.remove(id),
                _ => None,
            }
        };
        if removed.is_some() {
            self.evict_held(id, epoch, &self.session(), reason).await;
        }
    }

    // ---- ownership ----------------------------------------------------------

    fn acquisition_lock(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.acquiring
            .lock()
            .unwrap()
            .entry(id.to_string())
            .or_default()
            .clone()
    }

    async fn resolve(
        self: &Arc<Self>,
        target: &CellRef,
        deadline: Instant,
    ) -> Result<Route, WireError> {
        let id = target.id();
        let name = bucket_name(&id);
        loop {
            if Instant::now() >= deadline {
                return Err(err(
                    ErrorCode::DeadlineExceeded,
                    format!("{id}: no owner before the deadline"),
                ));
            }
            match self.holding(&id) {
                Some(Holding::Owned { .. }) => return Ok(Route::Local),
                Some(Holding::HandingOff { .. }) => {
                    tokio::time::sleep(Duration::from_millis(3)).await;
                    continue;
                }
                None => {}
            }
            if let Some(route) = self.routes.lock().unwrap().get(&id).cloned() {
                if route.valid_until > Instant::now() {
                    return Ok(Route::Remote(route));
                }
            }
            let lock = self.acquisition_lock(&id);
            let _guard = lock.lock().await;
            if let Some(Holding::Owned { .. }) = self.holding(&id) {
                return Ok(Route::Local);
            }
            if !self.lease_fresh() {
                return Err(err(ErrorCode::Unavailable, "this node holds no lease yet"));
            }
            let record = self
                .bucket
                .get::<Owner>(&Bucket::owner_key(&name))
                .map_err(|e| err(ErrorCode::Unavailable, format!("{e:#}")))?;
            let session = self.session();
            let claimed = match record {
                None => self.acquire(target, None, 1, None).await?,
                Some((owner, etag)) if owner.node.is_empty() => {
                    self.acquire(target, Some(etag), owner.epoch + 1, None)
                        .await?
                }
                Some((owner, etag)) if owner.node == session => {
                    // The record names this session, but it does not hold
                    // the cell (an acquisition that failed after its CAS).
                    self.acquire(target, Some(etag), owner.epoch + 1, Some(owner))
                        .await?
                }
                Some((owner, etag)) => {
                    let lease = self
                        .bucket
                        .get::<NodeLease>(&Bucket::lease_key(&owner.node))
                        .map_err(|e| err(ErrorCode::Unavailable, format!("{e:#}")))?;
                    let now = now_ms();
                    match lease {
                        Some((lease, _)) if now < lease.expires_ms => {
                            let route = RemoteRoute {
                                session: owner.node.clone(),
                                addr: lease.addr,
                                valid_until: Instant::now()
                                    + Duration::from_millis(lease.expires_ms - now),
                            };
                            self.routes
                                .lock()
                                .unwrap()
                                .insert(id.clone(), route.clone());
                            return Ok(Route::Remote(route));
                        }
                        // The owner's lease expired: seize at the next epoch.
                        _ => {
                            self.acquire(target, Some(etag), owner.epoch + 1, Some(owner))
                                .await?
                        }
                    }
                }
            };
            if claimed {
                return Ok(Route::Local);
            }
        }
    }

    /// Claims `target` at `epoch` (CAS on `expect`), restores the newest
    /// lineage and ships the first pass. `Ok(false)`: the CAS lost.
    async fn acquire(
        self: &Arc<Self>,
        target: &CellRef,
        expect: Option<u64>,
        epoch: u64,
        prior: Option<Owner>,
    ) -> Result<bool, WireError> {
        let id = target.id();
        let name = bucket_name(&id);
        let session = self.session();
        let started = Instant::now();
        let record = Owner {
            node: session.clone(),
            epoch,
        };
        match self
            .bucket
            .put_cas(&Bucket::owner_key(&name), &record, expect)
        {
            Ok(Some(_)) => {}
            Ok(None) => return Ok(false),
            Err(e) => return Err(err(ErrorCode::Unavailable, format!("claim: {e:#}"))),
        }
        let claim_us = now_us();
        self.routes.lock().unwrap().remove(&id);
        self.event(json!({
            "t": "claim", "cell": id, "session": session, "epoch": epoch,
            "claim_us": claim_us, "prior": prior,
        }));
        // Restore the newest lineage into a fresh local directory.
        let dir = self.run.join("cells").join(format!("{name}-e{epoch}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).map_err(|e| err(ErrorCode::Application, e.to_string()))?;
        let lineage = self.bucket.latest_lineage(&name, epoch);
        let restore_started = Instant::now();
        let mut restored_rows = None;
        if let Some(from) = lineage {
            let replica = self.bucket.epoch_dir(&name, from);
            let scratch = self
                .scratch
                .join(self.next_restore.fetch_add(1, Ordering::SeqCst).to_string());
            let out = tokio::task::spawn_blocking(move || verify::restore(&replica, &scratch, 0))
                .await
                .map_err(|e| err(ErrorCode::Application, e.to_string()))?
                .map_err(|e| err(ErrorCode::Unavailable, format!("restore epoch {from}: {e:#}")))?;
            std::fs::rename(&out, dir.join("cell.db"))
                .map_err(|e| err(ErrorCode::Application, e.to_string()))?;
            restored_rows = rusqlite::Connection::open(dir.join("cell.db"))
                .ok()
                .and_then(|c| {
                    c.query_row("SELECT count(*) FROM items", [], |r| r.get::<_, i64>(0))
                        .ok()
                });
        }
        let restore_ms = restore_started.elapsed().as_secs_f64() * 1000.0;
        let replica = self.bucket.epoch_dir(&name, epoch);
        let cell = self
            .host
            .install_cell(target, &dir, &replica)
            .map_err(|e| err(ErrorCode::Application, format!("install: {e:#}")))?;
        if let Some(spec) = self.faults.lock().unwrap().get(&id).copied() {
            cell.replicator.set_faults(Faults {
                delay_ms: spec.delay_ms,
                crash_rate: spec.crash_rate,
            });
        }
        self.cells
            .lock()
            .unwrap()
            .insert(id.clone(), Holding::Owned { epoch });
        // The first pass is a whole-database snapshot into this epoch's
        // prefix. Until it lands the cell serves nothing.
        let seal_started = Instant::now();
        let sealed = self.seal(&cell).await;
        self.event(json!({
            "t": "acquired", "cell": id, "session": session, "epoch": epoch,
            "restored_from": lineage, "restored_rows": restored_rows,
            "restore_ms": restore_ms,
            "seal_ms": seal_started.elapsed().as_secs_f64() * 1000.0,
            "sealed": sealed.as_ref().ok(), "seal_error": sealed.as_ref().err(),
            "acquire_ms": started.elapsed().as_secs_f64() * 1000.0,
        }));
        sealed.map_err(|e| {
            err(
                ErrorCode::OutputGate,
                format!("the first pass of epoch {epoch} failed: {e}"),
            )
        })?;
        Ok(true)
    }

    async fn seal(&self, cell: &Cell) -> Result<u64, String> {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match cell.replicator.durable().await {
                Ok(txid) => return Ok(txid),
                Err(error) if Instant::now() >= deadline || cell.is_closed() => return Err(error),
                Err(_) => tokio::time::sleep(Duration::from_millis(20)).await,
            }
        }
    }

    // ---- routing ------------------------------------------------------------

    pub async fn route(
        self: &Arc<Self>,
        req: CallReq,
        from_peer: bool,
    ) -> Result<(Invoked, bool), WireError> {
        let key = req.target.id();
        let chain = req.chain.clone().unwrap_or_else(|| Chain {
            id: format!("{:016x}", rand::random::<u64>()),
            stack: Vec::new(),
            deadline: now_us() / 1000.0 + req.deadline_ms.unwrap_or(10_000) as f64,
            caller: None,
        });
        // The chain travels with the call, so a cycle fails at whichever
        // host sees it first, before any network hop.
        if chain.stack.contains(&key) {
            return Err(err(
                ErrorCode::CallCycle,
                format!(
                    "{key} is already waiting in call chain {} ({} -> {key})",
                    chain.id,
                    chain.stack.join(" -> ")
                ),
            ));
        }
        let remaining = chain.deadline - now_us() / 1000.0;
        if remaining <= 0.0 {
            return Err(err(
                ErrorCode::DeadlineExceeded,
                format!("{key}.{}: the chain's deadline has passed", req.method),
            ));
        }
        let deadline = Instant::now() + Duration::from_secs_f64(remaining / 1000.0);
        let mut dispatcher = Dispatcher::default();
        loop {
            match self.resolve(&req.target, deadline).await? {
                Route::Local => {
                    let result = self
                        .host
                        .call(
                            &req.target,
                            &req.method,
                            req.args.clone(),
                            Some(chain.clone()),
                            None,
                        )
                        .await;
                    match result {
                        Err(e) if e.code == "NOT_OWNER" && !from_peer => {
                            if dispatcher.redispatch(Attempt::NotOwner) {
                                continue;
                            }
                            return Err(e);
                        }
                        other => return other.map(|i| (i, false)),
                    }
                }
                Route::Remote(route) => {
                    if from_peer {
                        return Err(err(
                            ErrorCode::NotOwner,
                            format!("{key} is owned by {}", route.session),
                        ));
                    }
                    let body = json!({
                        "target": req.target, "method": req.method, "args": req.args, "chain": chain,
                    });
                    let timeout = deadline
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_secs(2));
                    match self
                        .pool
                        .post(
                            &route.addr,
                            "/call",
                            &body,
                            &[("x-cell-peer", self.session())],
                            timeout,
                        )
                        .await
                    {
                        Ok(reply) if reply["ok"] == json!(true) => {
                            let invoked: Invoked = serde_json::from_value(reply["invoked"].clone())
                                .map_err(|e| err(ErrorCode::Application, e.to_string()))?;
                            return Ok((invoked, true));
                        }
                        Ok(reply) => {
                            let error: WireError = serde_json::from_value(reply["error"].clone())
                                .unwrap_or_else(|_| err(ErrorCode::Application, reply.to_string()));
                            if error.code == "NOT_OWNER" {
                                self.routes.lock().unwrap().remove(&key);
                                if dispatcher.redispatch(Attempt::NotOwner) {
                                    continue;
                                }
                            }
                            return Err(error);
                        }
                        Err(PostError::NeverConnected(message)) => {
                            self.routes.lock().unwrap().remove(&key);
                            if dispatcher.redispatch(Attempt::NeverConnected) {
                                continue;
                            }
                            return Err(err(
                                ErrorCode::Unavailable,
                                format!("owner {} unreachable: {message}", route.session),
                            ));
                        }
                        Err(PostError::Ambiguous(message)) => {
                            self.routes.lock().unwrap().remove(&key);
                            return Err(err(
                                ErrorCode::UnknownOutcome,
                                format!("forward to {}: {message}", route.session),
                            ));
                        }
                    }
                }
            }
        }
    }

    // ---- planned moves ------------------------------------------------------

    /// Hands `target` to the node at `to`: quiesce, final pass, fence,
    /// release the record (keeping its epoch), then ask the successor to
    /// adopt it.
    async fn handoff(self: &Arc<Self>, target: &CellRef, to: &str) -> Result<Value, WireError> {
        let id = target.id();
        let name = bucket_name(&id);
        let started = Instant::now();
        let epoch = {
            let mut cells = self.cells.lock().unwrap();
            match cells.get(&id).copied() {
                Some(Holding::Owned { epoch }) => {
                    cells.insert(id.clone(), Holding::HandingOff { epoch });
                    epoch
                }
                _ => return Err(err(ErrorCode::NotOwner, format!("{id} is not held here"))),
            }
        };
        let cell = self
            .host
            .held(&id)
            .ok_or_else(|| err(ErrorCode::NotOwner, "no cell"))?;
        let restore = |node: &Self| {
            node.cells
                .lock()
                .unwrap()
                .insert(id.clone(), Holding::Owned { epoch });
        };
        // Let the running handler (and its gated outputs) finish, then
        // hold the turn so no new one starts.
        let turn = match tokio::time::timeout(Duration::from_secs(2), cell.quiesce()).await {
            Ok(turn) => turn,
            Err(_) => {
                restore(self);
                return Err(err(ErrorCode::Unavailable, "the running handler did not finish"));
            }
        };
        let quiesced_ms = started.elapsed().as_secs_f64() * 1000.0;
        let final_txid = match self.seal(&cell).await {
            Ok(txid) => txid,
            Err(error) => {
                drop(turn);
                restore(self);
                return Err(err(ErrorCode::OutputGate, format!("final pass: {error}")));
            }
        };
        let session = self.session();
        let current = self
            .bucket
            .get::<Owner>(&Bucket::owner_key(&name))
            .ok()
            .flatten();
        let Some((owner, etag)) = current.filter(|(o, _)| o.node == session && o.epoch == epoch)
        else {
            drop(turn);
            self.evict(&id, epoch, "handoff found the record changed")
                .await;
            return Err(err(
                ErrorCode::Fenced,
                "the ownership record no longer names this node",
            ));
        };
        let fenced_us = now_us();
        drop(turn);
        let report = self.host.remove_cell(&id).await;
        self.event(json!({
            "t": "fence", "cell": id, "session": session, "epoch": epoch,
            "fenced_us": fenced_us, "reason": "handoff", "report": report,
        }));
        let released = self.bucket.put_cas(
            &Bucket::owner_key(&name),
            &Owner {
                node: String::new(),
                epoch: owner.epoch,
            },
            Some(etag),
        );
        let released_us = now_us();
        self.event(json!({ "t": "release", "cell": id, "session": session, "epoch": epoch, "ok": matches!(released, Ok(Some(_))) }));
        let release_ms = started.elapsed().as_secs_f64() * 1000.0;
        let adopted = self
            .pool
            .post(
                to,
                "/peer/adopt",
                &json!({ "target": target }),
                &[],
                Duration::from_secs(8),
            )
            .await;
        // Calls that arrived meanwhile were waiting for this; they now
        // resolve to the successor.
        self.cells.lock().unwrap().remove(&id);
        Ok(json!({
            "epoch": epoch, "final_txid": final_txid, "quiesced_ms": quiesced_ms,
            "released_ms": release_ms, "released_us": released_us,
            "total_ms": started.elapsed().as_secs_f64() * 1000.0,
            "adopted": match adopted { Ok(v) => v, Err(e) => json!({ "ok": false, "error": e.to_string() }) },
        }))
    }

    async fn adopt(self: &Arc<Self>, target: &CellRef) -> Value {
        let started = Instant::now();
        let deadline = Instant::now() + Duration::from_secs(6);
        // The predecessor just released the record: a cached route to it
        // is stale.
        self.routes.lock().unwrap().remove(&target.id());
        match self.resolve(target, deadline).await {
            Ok(Route::Local) => {
                let id = target.id();
                let epoch = self.holding(&id).map(Holding::epoch);
                if let Some(cell) = self.host.held(&id) {
                    let _ = self.host.activate(&cell).await;
                }
                json!({ "ok": true, "epoch": epoch, "ms": started.elapsed().as_secs_f64() * 1000.0 })
            }
            Ok(Route::Remote(route)) => json!({ "ok": false, "owner": route.session }),
            Err(error) => json!({ "ok": false, "error": error }),
        }
    }

    // ---- the request surface -----------------------------------------------

    async fn handle(
        self: Arc<Self>,
        path: String,
        headers: hyper::HeaderMap,
        body: Value,
    ) -> Value {
        match path.as_str() {
            "/call" => {
                let from_peer = headers.contains_key("x-cell-peer");
                let req: CallReq = match serde_json::from_value(body) {
                    Ok(req) => req,
                    Err(e) => {
                        return json!({ "ok": false, "error": err(ErrorCode::Application, e.to_string()) })
                    }
                };
                match self.route(req, from_peer).await {
                    Ok((invoked, forwarded)) => json!({
                        "ok": true, "invoked": invoked, "forwarded": forwarded, "via": self.session(),
                    }),
                    Err(error) => json!({ "ok": false, "error": error, "via": self.session() }),
                }
            }
            "/peer/adopt" => match serde_json::from_value::<CellRef>(body["target"].clone()) {
                Ok(target) => self.adopt(&target).await,
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            },
            "/admin/handoff" => {
                let target: CellRef = match serde_json::from_value(body["target"].clone()) {
                    Ok(t) => t,
                    Err(e) => return json!({ "ok": false, "error": e.to_string() }),
                };
                let to = body["to"].as_str().unwrap_or_default().to_string();
                match self.handoff(&target, &to).await {
                    Ok(report) => json!({ "ok": true, "report": report }),
                    Err(error) => json!({ "ok": false, "error": error }),
                }
            }
            "/admin/faults" => {
                let target: CellRef = match serde_json::from_value(body["target"].clone()) {
                    Ok(t) => t,
                    Err(e) => return json!({ "ok": false, "error": e.to_string() }),
                };
                let spec: FaultSpec =
                    serde_json::from_value(body["faults"].clone()).unwrap_or_default();
                let id = target.id();
                self.faults.lock().unwrap().insert(id.clone(), spec);
                if let Some(cell) = self.host.held(&id) {
                    cell.replicator.set_faults(Faults {
                        delay_ms: spec.delay_ms,
                        crash_rate: spec.crash_rate,
                    });
                }
                json!({ "ok": true })
            }
            "/admin/sync" => {
                let target: CellRef = match serde_json::from_value(body["target"].clone()) {
                    Ok(t) => t,
                    Err(e) => return json!({ "ok": false, "error": e.to_string() }),
                };
                let id = target.id();
                let (Some(cell), Some(holding)) = (self.host.held(&id), self.holding(&id)) else {
                    return json!({ "ok": false, "error": "not held" });
                };
                match self.seal(&cell).await {
                    Ok(txid) => json!({
                        "ok": true, "txid": txid, "epoch": holding.epoch(), "db": cell.db,
                        "replica": cell.replicator.replica(), "session": self.session(),
                        "replicator": cell.replicator.stats(),
                    }),
                    Err(e) => json!({ "ok": false, "error": e }),
                }
            }
            "/admin/state" => {
                let cells: HashMap<String, u64> = self
                    .cells
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(k, h)| (k.clone(), h.epoch()))
                    .collect();
                json!({
                    "ok": true, "session": self.session(), "cells": cells, "lease_fresh": self.lease_fresh(),
                    "confirm_us": inkibra_cell_sqlite::stats::summary(&self.confirm_us.lock().unwrap()),
                })
            }
            _ => json!({ "ok": false, "error": format!("no route {path}") }),
        }
    }

    /// The failing-replication fault: the current epoch's replica refuses
    /// writes for 150 ms of every 400 ms, in this host's namespace only.
    async fn failing_loop(self: Arc<Self>) {
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let targets: Vec<(String, u64, PathBuf)> = {
                let faults = self.faults.lock().unwrap().clone();
                let cells = self.cells.lock().unwrap();
                faults
                    .iter()
                    .filter(|(_, f)| f.failing)
                    .filter_map(|(id, _)| {
                        let epoch = cells.get(id)?.epoch();
                        Some((
                            id.clone(),
                            epoch,
                            self.bucket.epoch_dir(&bucket_name(id), epoch),
                        ))
                    })
                    .collect()
            };
            if targets.is_empty() {
                continue;
            }
            let mut down = Vec::new();
            for (id, epoch, dir) in &targets {
                if ns::make_read_only(dir).is_ok() {
                    // What the replica already holds: outputs up to here
                    // may still be released during the window.
                    down.push((id.clone(), *epoch, dir.clone(), replica_txid(dir)));
                }
            }
            let start = now_us();
            tokio::time::sleep(Duration::from_millis(150)).await;
            for (id, epoch, dir, txid) in &down {
                let _ = ns::make_writable(dir);
                self.event(json!({ "t": "window", "cell": id, "epoch": epoch, "replica_txid": txid, "session": self.session(), "start_us": start, "end_us": now_us() }));
            }
        }
    }
}

/// The highest TXID of the L0 files in a file replica.
fn replica_txid(dir: &Path) -> u64 {
    std::fs::read_dir(dir.join("ltx").join("0"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let max = name.strip_suffix(".ltx")?.split('-').nth(1)?;
            u64::from_str_radix(max, 16).ok()
        })
        .max()
        .unwrap_or(0)
}

impl Authority for Node {
    fn confirm<'a>(
        &'a self,
        cell: &'a str,
        _ticket: &'a OutputTicket,
    ) -> BoxFuture<'a, Result<(), WireError>> {
        Box::pin(async move {
            if self.no_authority {
                return Ok(());
            }
            let Some(holding) = self.holding(cell) else {
                return Err(err(ErrorCode::Fenced, format!("this node no longer holds {cell}")));
            };
            let session = self.session();
            let started = Instant::now();
            let record = self
                .bucket
                .get::<Owner>(&Bucket::owner_key(&bucket_name(cell)))
                .map_err(|e| err(ErrorCode::Fenced, format!("ownership re-read failed: {e:#}")))?;
            self.confirm_us
                .lock()
                .unwrap()
                .push(started.elapsed().as_secs_f64() * 1e6);
            match record {
                Some((owner, _)) if owner.node == session && owner.epoch == holding.epoch() => {
                    Ok(())
                }
                other => {
                    let named = other.map(|(o, _)| format!("{} at epoch {}", o.node, o.epoch));
                    self.evict(
                        cell,
                        holding.epoch(),
                        "the ownership re-read found another owner",
                    )
                    .await;
                    Err(err(
                        ErrorCode::Fenced,
                        format!("{cell} is no longer owned by {session} at epoch {}: the record names {named:?}", holding.epoch()),
                    ))
                }
            }
        })
    }

    fn stamp(&self, cell: &str) -> Result<Stamp, WireError> {
        let session = self.session();
        let epoch = self.holding(cell).map(Holding::epoch);
        if self.no_authority {
            return Ok(Stamp {
                node: session,
                epoch: epoch.unwrap_or(0),
            });
        }
        let Some(epoch) = epoch else {
            return Err(err(ErrorCode::Fenced, format!("this node no longer holds {cell}")));
        };
        if !self.lease_fresh() {
            return Err(err(ErrorCode::Fenced, "the node lease is no longer fresh"));
        }
        Ok(Stamp {
            node: session,
            epoch,
        })
    }
}

/// Calls executors make: routed like any other call, chain included.
struct NodeRouter(std::sync::Weak<Node>);

impl Router for NodeRouter {
    fn call<'a>(
        &'a self,
        target: CellRef,
        method: String,
        args: Value,
        chain: Option<Chain>,
    ) -> BoxFuture<'a, Result<Invoked, WireError>> {
        Box::pin(async move {
            let node = self
                .0
                .upgrade()
                .ok_or_else(|| err(ErrorCode::Unavailable, "node stopped"))?;
            node.route(
                CallReq {
                    target,
                    method,
                    args,
                    chain,
                    deadline_ms: None,
                },
                false,
            )
            .await
            .map(|(invoked, _)| invoked)
        })
    }
}

/// Authority wrapper so the host can hold the node weakly.
struct NodeAuthority(std::sync::Weak<Node>);

impl Authority for NodeAuthority {
    fn confirm<'a>(
        &'a self,
        cell: &'a str,
        ticket: &'a OutputTicket,
    ) -> BoxFuture<'a, Result<(), WireError>> {
        Box::pin(async move {
            match self.0.upgrade() {
                Some(node) => node.confirm(cell, ticket).await,
                None => Err(err(ErrorCode::Fenced, "node stopped")),
            }
        })
    }
    fn stamp(&self, cell: &str) -> Result<Stamp, WireError> {
        match self.0.upgrade() {
            Some(node) => node.stamp(cell),
            None => Err(err(ErrorCode::Fenced, "node stopped")),
        }
    }
}

pub fn node_main(args: NodeArgs, exe: PathBuf, app_dir: &Path) -> Result<()> {
    let guard = exe.parent().context("exe dir")?.join("libcellguard.so");
    let rel = |p: &Path| -> Result<String> {
        Ok(format!(
            "/app/{}",
            p.strip_prefix(app_dir)
                .context("the build lives under packages/inkibra-cell")?
                .display()
        ))
    };
    let guard_in_sandbox = rel(&guard)?;
    let launcher_in_sandbox = rel(&exe)?;
    std::fs::create_dir_all(&args.run)?;
    ns::enter_host_namespace()?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        let host = Host::new(Config {
            exe: exe.clone(),
            bun: args.bun.clone(),
            app_dir: app_dir.to_path_buf(),
            bundle_dir: args.bundle_dir.clone(),
            guard_in_sandbox,
            launcher_in_sandbox,
            run: args.run.clone(),
            gate_timeout: Duration::from_secs(2),
            default_deadline: Duration::from_secs(10),
            pool_size: 2,
            release_log: Some(args.run.join("releases.jsonl")),
            create_cells_on_demand: false,
            external_storage: false,
            inspect: false,
            interleave: true,
            template: false,
            // Spike 9: cells per executor process, from the environment.
            cells_per_executor: std::env::var("INKIBRA_CELL_CELLS_PER_EXECUTOR")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(1),
            policy: inkibra_cell_executor::policy::Policy::from_env(),
            bytecode: std::env::var("INKIBRA_CELL_BYTECODE").as_deref() == Ok("1"),
            db_file: "cell.db".into(),
        });
        let listener = TcpListener::bind(("127.0.0.1", args.port)).await?;
        let addr = listener.local_addr()?.to_string();
        let generation = now_ms();
        let node = Arc::new(Node {
            name: args.name.clone(),
            addr: addr.clone(),
            bucket: Bucket::new(&args.bucket)?,
            host: host.clone(),
            run: args.run.clone(),
            ttl: args.ttl,
            margin: args.ttl / 5,
            no_authority: args.no_authority,
            lease: Mutex::new(Lease {
                session: format!("{}.{generation}", args.name),
                generation,
                etag: None,
                deadline: Instant::now(),
            }),
            cells: Mutex::new(HashMap::new()),
            acquiring: Mutex::new(HashMap::new()),
            routes: Mutex::new(HashMap::new()),
            faults: Mutex::new(HashMap::new()),
            events: Mutex::new(
                std::fs::OpenOptions::new().create(true).append(true).open(args.run.join("events.jsonl"))?,
            ),
            pool: Pool::default(),
            scratch: args.run.join("restores"),
            next_restore: AtomicU64::new(0),
            confirm_us: Mutex::new(Vec::new()),
        });
        host.set_authority(Arc::new(NodeAuthority(Arc::downgrade(&node))));
        host.set_router(Arc::new(NodeRouter(Arc::downgrade(&node))));
        node.renew().await;
        let renewer = node.clone();
        let period = args.ttl / 5;
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(period).await;
                renewer.renew().await;
            }
        });
        tokio::spawn(node.clone().failing_loop());
        host.pool_ready().await;
        node.event(json!({ "t": "start", "session": node.session(), "addr": addr, "pid": std::process::id() }));
        std::fs::write(
            args.run.join("ready.json"),
            json!({ "addr": addr, "session": node.session(), "pid": std::process::id() }).to_string(),
        )?;
        let handler_node = node.clone();
        wire::serve(listener, move |path, headers, body| {
            let node = handler_node.clone();
            async move { node.handle(path, headers, body).await }
        })
        .await;
        anyhow::Ok(())
    })
}
