// Copyright 2026 Deno Land Inc. Apache-2.0 license.

//! When a write's durability proof gives up, sans-IO.
//!
//! A write's response waits until the node proves the write durable. The
//! wait has a budget, but the budget measures a stall, not a queue: a node
//! that commits more writes than it can upload at once keeps the excess in a
//! queue behind its upload slots, and a write at the back of that queue is
//! not failing -- it is waiting its turn while the node proves other writes.
//! Measured on one c3-standard-4 (2026-09-01), 4,000 cells that committed in
//! the same second needed about nine seconds to drain through 64 upload
//! slots; a fixed ten-second budget counted from each write's commit failed
//! the last third of them, reset those cells, and re-fired their alarms 30 to
//! 110 seconds late, with the store healthy throughout.
//!
//! The rule here therefore has two regimes. While the upload that covers the
//! write has not started, the wait extends as long as the node lands proofs,
//! up to [`QUEUED_BUDGETS`] budgets in total. Once that upload is in flight,
//! the fixed budget runs from the moment it began, exactly as before, so a
//! stuck upload still fails in one budget. The two together mean a stalled
//! store fails every waiter one budget after its last proof, a stuck cell
//! fails one budget after its capture, and a healthy but busy node fails
//! nobody. Raising the budget instead would move the same false failure to
//! a bigger burst.

/// One write's wait for its proof.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProofWait {
    /// Monotonic ms when the wait began, right after the write took its
    /// ticket.
    pub started_ms: u64,
    /// The durability ticket the write took. A capture whose `capture_seq`
    /// reaches it covers this write.
    pub ticket: u64,
    /// The budget for one proof, in ms (`CELLD_LTX_DURABILITY_TIMEOUT_SECS`).
    pub budget_ms: u64,
}

/// What the node has done since, as the executor observes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProofProgress {
    /// Monotonic ms of the last proof any cell on the node landed; 0 when
    /// none has yet.
    pub node_proof_ms: u64,
    /// The highest ticket a capture of this cell has begun for.
    pub capture_seq: u64,
    /// Monotonic ms when the capture that reached `capture_seq` began.
    pub capture_started_ms: u64,
}

/// How many budgets a queued write may wait in total while the node keeps
/// proving other writes. The cap bounds a client's wait under sustained
/// overload, where the queue never empties; six budgets is a minute at the
/// default, and the operation deadline usually ends the wait first.
pub const QUEUED_BUDGETS: u64 = 6;

/// The monotonic ms at which this wait gives up, given what the node has done
/// so far. Recomputed on every wake, so a proof landing elsewhere on the node
/// or the cell's own capture beginning moves the deadline forward.
pub fn proof_deadline(wait: &ProofWait, progress: &ProofProgress) -> u64 {
    if progress.capture_seq >= wait.ticket {
        // In flight: the fixed budget, from the capture that covers this
        // write. A capture cannot cover a ticket taken after it, so the
        // `max` only guards a clock read that raced the ticket.
        return progress
            .capture_started_ms
            .max(wait.started_ms)
            .saturating_add(wait.budget_ms);
    }
    // Queued: one budget after the node's last proof, bounded in total.
    let anchor = progress.node_proof_ms.max(wait.started_ms);
    let cap = wait
        .started_ms
        .saturating_add(wait.budget_ms.saturating_mul(QUEUED_BUDGETS));
    anchor.saturating_add(wait.budget_ms).min(cap)
}

/// How many proofs fail in a row on a serving node, with none landing between
/// them, before it may give itself up ([`DurabilityStall`]).
pub const STALL_FAILURES: u32 = 5;

/// How long those failures must span. A store that stalls for one budget fails
/// every write waiting on it at the same moment, whatever their number, and
/// recovers; a node that proves nothing for a minute has not.
pub const STALL_WINDOW_MS: u64 = 60_000;

/// The same for a node that is handing its cells over (`ShutdownMode::Handoff`):
/// it has nothing to keep serving, and waits no longer than the process
/// deadline (25 s) anyway.
pub const DRAIN_STALL_FAILURES: u32 = 2;

/// How long nothing must have been proven, counted from the handoff's start or
/// its last proof. A handoff proves many cells at once: two failures that
/// arrive side by side between other cells' proofs are not a stall.
pub const DRAIN_STALL_WINDOW_MS: u64 = 5_000;

/// Whether a node that holds its lease can still prove anything, sans-IO.
///
/// The lease is one small PUT, independent of the node's disk and uploader: a
/// node whose disk or uploader has stalled can renew it forever, failing each
/// write, while healthy peers that could serve its cells must not touch them.
/// Once this says the node has stalled it self-fences
/// (`HaltReason::DurabilityStalled`) and they adopt its cells.
///
/// Fencing on less than a real stall does harm of its own, so three things
/// have to hold: enough failures with no proof between them, over enough time,
/// and of more than one object. An object that can never be proven (and its
/// facets) moves with its owner: if it alone could fence a node, it would halt
/// each node of the fleet in turn.
///
/// What counts as a proof is a write's, at the output gate: it needed the
/// uploader. An idle cell's, before its eviction, may have had nothing to
/// upload, so only a handoff counts those.
///
/// Model: `node-durability-fencing.qnt` (`NoZombieLease`,
/// `NoFenceWithoutStall`, `HandoffTried`, `BoundedShutdownDrain`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DurabilityStall {
    failures: u32,
    /// The object whose proof failed first.
    first: String,
    several: bool,
    since_ms: u64,
}

impl DurabilityStall {
    /// A proof landed, or a handoff begins.
    pub fn restart(&mut self, now_ms: u64) {
        self.failures = 0;
        self.several = false;
        self.since_ms = now_ms;
    }

    /// A proof of `cell` failed. Returns whether the node has stalled.
    pub fn failed(&mut self, cell: &str, now_ms: u64, draining: bool) -> bool {
        // A facet's id is its object's and a name, `object/facet`.
        let object = cell.split('/').next().unwrap_or(cell);
        if self.failures == 0 {
            self.first = object.to_string();
            // A quiet node's last proof can be hours old: its run of failures
            // starts with the first. A handoff's starts with the handoff.
            if !draining {
                self.since_ms = now_ms;
            }
        } else if self.first != object {
            self.several = true;
        }
        self.failures = self.failures.saturating_add(1);
        let (failures, window_ms) = if draining {
            (DRAIN_STALL_FAILURES, DRAIN_STALL_WINDOW_MS)
        } else {
            (STALL_FAILURES, STALL_WINDOW_MS)
        };
        self.several
            && self.failures >= failures
            && now_ms.saturating_sub(self.since_ms) >= window_ms
    }
}

/// Consecutive `put_bundle` failures before `BundleCircuit` opens and
/// temporarily disables `bundle_active()` so `sync_loop` falls back to
/// per-cell LTX uploads (`NoBundleStarvation`).
pub const BUNDLE_CIRCUIT_FAILURE_THRESHOLD: u32 = 3;

/// Cooldown window while `BundleCircuit` stays open before probing bundle PUTs
/// again, in milliseconds.
pub const BUNDLE_CIRCUIT_COOLDOWN_MS: u64 = 15_000;

/// Sans-IO circuit breaker for the node's bundle PUT sink (`NodeLogManager`).
///
/// While `shipper.active() && manager.bundle_active()`, `sync_loop` skips
/// per-cell uploads (`&& !bundling`). If `put_bundle` fails repeatedly (e.g.
/// transient S3 503s or bundle key failures), leaving `bundle_active() == true`
/// strands the node at `cell_puts=0, bundle_puts=0`. Opening the circuit for a
/// bounded cooldown immediately unblocks per-cell fallback uploads.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BundleCircuit {
    consecutive_failures: u32,
    open_until_mono_ms: u64,
}

impl BundleCircuit {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }

    /// Record a credited bundle PUT: close the circuit and reset failures.
    pub fn record_success(&mut self) {
        self.consecutive_failures = 0;
        self.open_until_mono_ms = 0;
    }

    /// Record a failed bundle PUT at `now_mono_ms`. Returns `true` when this
    /// failure trips (or re-arms) the circuit breaker.
    pub fn record_failure(&mut self, now_mono_ms: u64) -> bool {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.consecutive_failures >= BUNDLE_CIRCUIT_FAILURE_THRESHOLD {
            self.open_until_mono_ms = now_mono_ms.saturating_add(BUNDLE_CIRCUIT_COOLDOWN_MS);
            return true;
        }
        false
    }

    /// Whether the circuit is currently open (bundle sink disabled so
    /// `sync_loop` drains via per-cell uploads).
    pub fn is_open(&self, now_mono_ms: u64) -> bool {
        now_mono_ms < self.open_until_mono_ms
    }
}
