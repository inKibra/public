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

/// How many consecutive node-wide durability proof failures (across any cells,
/// with no intervening proven write) cause a lease-holding node to self-fence
/// (`HaltReason::DurabilityStalled`) so healthy peers adopt its cells instead
/// of letting a disk- or uploader-stalled node renew its lease forever.
/// Verified by `crates/logic/node-durability-fencing.qnt` (`NoZombieLease`,
/// `BoundedEpochChurn`).
pub const DURABILITY_FENCE_THRESHOLD: u32 = 5;

/// Faster self-fence threshold while graceful shutdown (`ShutdownMode::Handoff`)
/// is already draining: once two consecutive durability proofs fail during
/// drain, fast-abort and let peers recover from S3/replicated log instead of
/// stalling until the hard 25 s process deadline (`BoundedShutdownDrain`).
pub const DRAIN_DURABILITY_FENCE_THRESHOLD: u32 = 2;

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
