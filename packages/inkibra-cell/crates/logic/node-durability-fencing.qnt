// Formal Quint model of celld's three-way interaction between:
//   - crates/logic/output_gate.rs   (AwaitDurable -> settle_gate -> reset_cell)
//   - crates/logic/lib.rs           (NodeAuthority / Timer::NodeLeaseRenew / fence_node)
//   - crates/celld/ltx_repl.rs      (sync_loop bundling gate <-> bundle_loop <-> durability timeout)
//   - crates/celld/main.rs          (shutdown handoff drain)
//
// Reproduces the exact 2026-12-15 cell-node-3 production incident:
//   1. ZombieLease: local disk IOPS saturation / uploader stall causes repeated
//      output-gate DurabilityUnproven + reset_cell(epoch -> epoch+1), while
//      NodeLeaseRenew (an S3 CAS independent of local disk/LTX) keeps succeeding
//      every ttl/3, preventing healthy peers from taking over the node's DOs.
//   2. UnboundedEpochChurn: because the degraded node keeps its lease and resets
//      cells locally, hot DOs churn through epochs indefinitely (burning +79 GB/day
//      of unpruned ltx/e* dirs and triggering 5-strike workspace boot failures).
//   3. BundleStarvation: when shipper.active() && manager.bundle_active() stay true
//      while bundle_loop fails S3 PUTs or stalls, sync_loop skips all dirty cells
//      (&& !bundling), stranding the node at cell_puts=0, bundle_puts=0.
//   4. ShutdownHandoffStall: entering graceful shutdown while durability is stalled
//      blocks shutdown handoff on eviction_durability_barrier until the hard 25s
//      process deadline fires.
//
// Two modes:
//   - "current"  : verbatim current Rust state machine -> all 4 liveness/fencing
//                  invariants fail with minimal counterexamples (while safety holds).
//   - "hardened" : adds (A) durability-gated node lease self-fencing,
//                  (B) bundle_loop failure circuit-breaker falling back to sync_loop,
//                  and (C) fast-abort of stalled eviction barriers during shutdown
//                  -> all 6 invariants (safety + liveness/fencing) hold, and all 3
//                  recovery witnesses are verified reachable.

module node_durability_fencing {
  const MODE: str // "current" | "hardened"

  // Nodes: N1 can suffer local disk / uploader degradation; N2 is a healthy peer.
  val N1 = 1
  val N2 = 2

  // Bounded discrete clock & protocol parameters (scaled for exhaustive checking).
  val LEASE_TTL = 3          // node lease TTL in ticks (~10s in prod)
  val RENEW_CADENCE = 1      // renew every ttl/3 (~3.3s in prod)
  val PROOF_BUDGET = 2       // output-gate durability budget (~10s in prod)
  val FENCE_THRESHOLD = 2    // hardened: consecutive node durability failures before self-fence
  val BUNDLE_CIRCUIT_N = 2   // hardened: consecutive bundle PUT failures before falling back to per-cell
  val MAX_DRAIN_TICKS = 2    // max ticks graceful shutdown may stall on an already-degraded node
  val MAX_CLOCK = 14

  // --- Cluster / Lease State ---
  var clock: int
  var n1LeaseHeld: bool       // N1 believes it holds NodeAuthority::Held
  var n1LeaseExpires: int     // published lease expires_ms in S3
  var n1LastRenew: int        // monotonic tick of last lease renewal
  var n1Fenced: bool          // N1 has called fence_node() and stopped serving

  // --- Cell Ownership & Residency ---
  var cellOwner: int          // N1 | N2
  var cellEpoch: int          // monotonic cell epoch (incremented on reset or peer takeover)
  var n1CellResident: bool    // cell is resident on N1 (false during reset/fenced/handed off)
  var n2CellResident: bool    // cell is resident on N2 (must NEVER be true simultaneously with n1CellResident)
  var n1ChurnCount: int       // consecutive reset_cell cycles on N1 without a single successful proof

  // --- Output Gate & Durability State (N1) ---
  var barrierOpen: bool       // an AwaitDurable barrier is open for a write on N1
  var barrierStartedAt: int   // tick when barrier opened
  var consecDurabilityFails: int  // consecutive output-gate DurabilityUnproven failures on N1 since last proof
  var lastProofTick: int      // node_proof_ms on N1
  var pendingWriteVer: int    // local uncommitted/unproven write version on N1
  var durableVer: int         // highest version durable in S3 / replicated log
  var ackedVer: int           // highest version acknowledged to a caller (output_gate released Ok)
  var n2RestoredVer: int      // version restored by N2 upon adopting the cell

  // --- LTX Replication / Bundle State (N1) ---
  var n1DiskStalled: bool     // N1 local EBS IOPS / uploader fault active
  var n1BundleFailing: bool   // bundle_loop PUTs are failing (e.g. S3 503 or blocked replica lock)
  var shipperActive: bool     // targets.shipper.active()
  var bundleActive: bool      // targets.manager.bundle_active()
  var consecBundleFails: int  // consecutive put_bundle failures
  var cellDirty: bool         // cell.req_seq > cell.synced_seq
  var perCellFallbackRan: bool // sync_loop executed a per-cell upload while bundle was failing

  // --- Graceful Shutdown / Drain State (N1) ---
  var n1Draining: bool        // SIGTERM received, ShutdownMode::Handoff running
  var drainStartedAt: int     // tick when shutdown handoff began
  var drainDone: bool         // shutdown handoff completed and exited

  action init = all {
    clock' = 0,
    n1LeaseHeld' = true,
    n1LeaseExpires' = LEASE_TTL,
    n1LastRenew' = 0,
    n1Fenced' = false,
    cellOwner' = N1,
    cellEpoch' = 1,
    n1CellResident' = true,
    n2CellResident' = false,
    n1ChurnCount' = 0,
    barrierOpen' = false,
    barrierStartedAt' = 0,
    consecDurabilityFails' = 0,
    lastProofTick' = 0,
    pendingWriteVer' = 0,
    durableVer' = 0,
    ackedVer' = 0,
    n2RestoredVer' = 0,
    n1DiskStalled' = false,
    n1BundleFailing' = false,
    shipperActive' = true,
    bundleActive' = true,
    consecBundleFails' = 0,
    cellDirty' = false,
    perCellFallbackRan' = false,
    n1Draining' = false,
    drainStartedAt' = 0,
    drainDone' = false,
  }

  // --- Fault Injectors ---

  // N1's local EBS gp3 volume saturates or LTX replication stalls.
  action injectDiskStall = all {
    not(n1DiskStalled),
    not(n1Fenced),
    not(drainDone),
    n1DiskStalled' = true,
    n1BundleFailing' = true,
    clock' = clock, n1LeaseHeld' = n1LeaseHeld, n1LeaseExpires' = n1LeaseExpires,
    n1LastRenew' = n1LastRenew, n1Fenced' = n1Fenced, cellOwner' = cellOwner,
    cellEpoch' = cellEpoch, n1CellResident' = n1CellResident, n2CellResident' = n2CellResident,
    n1ChurnCount' = n1ChurnCount, barrierOpen' = barrierOpen, barrierStartedAt' = barrierStartedAt,
    consecDurabilityFails' = consecDurabilityFails, lastProofTick' = lastProofTick,
    pendingWriteVer' = pendingWriteVer, durableVer' = durableVer,
    ackedVer' = ackedVer, n2RestoredVer' = n2RestoredVer,
    shipperActive' = shipperActive, bundleActive' = bundleActive,
    consecBundleFails' = consecBundleFails, cellDirty' = cellDirty,
    perCellFallbackRan' = perCellFallbackRan, n1Draining' = n1Draining,
    drainStartedAt' = drainStartedAt, drainDone' = drainDone,
  }

  // Only bundle_loop fails (S3 503 on bundle key / lock contention) while local disk still allows per-cell upload.
  action injectBundleFailureOnly = all {
    not(n1BundleFailing),
    not(n1Fenced),
    not(drainDone),
    n1BundleFailing' = true,
    clock' = clock, n1LeaseHeld' = n1LeaseHeld, n1LeaseExpires' = n1LeaseExpires,
    n1LastRenew' = n1LastRenew, n1Fenced' = n1Fenced, cellOwner' = cellOwner,
    cellEpoch' = cellEpoch, n1CellResident' = n1CellResident, n2CellResident' = n2CellResident,
    n1ChurnCount' = n1ChurnCount, barrierOpen' = barrierOpen, barrierStartedAt' = barrierStartedAt,
    consecDurabilityFails' = consecDurabilityFails, lastProofTick' = lastProofTick,
    pendingWriteVer' = pendingWriteVer, durableVer' = durableVer,
    ackedVer' = ackedVer, n2RestoredVer' = n2RestoredVer,
    n1DiskStalled' = n1DiskStalled, shipperActive' = shipperActive, bundleActive' = bundleActive,
    consecBundleFails' = consecBundleFails, cellDirty' = cellDirty,
    perCellFallbackRan' = perCellFallbackRan, n1Draining' = n1Draining,
    drainStartedAt' = drainStartedAt, drainDone' = drainDone,
  }

  // --- Write & Output Gate on N1 ---

  // A request writes to the resident cell on N1, opening an AwaitDurable barrier.
  action n1StartWrite = all {
    n1CellResident,
    not(n1Fenced),
    not(n1Draining),
    not(barrierOpen),
    barrierOpen' = true,
    barrierStartedAt' = clock,
    cellDirty' = true,
    pendingWriteVer' = durableVer + 1,
    durableVer' = durableVer,
    ackedVer' = ackedVer,
    n2RestoredVer' = n2RestoredVer,
    clock' = clock, n1LeaseHeld' = n1LeaseHeld, n1LeaseExpires' = n1LeaseExpires,
    n1LastRenew' = n1LastRenew, n1Fenced' = n1Fenced, cellOwner' = cellOwner,
    cellEpoch' = cellEpoch, n1CellResident' = n1CellResident, n2CellResident' = n2CellResident,
    n1ChurnCount' = n1ChurnCount, consecDurabilityFails' = consecDurabilityFails,
    lastProofTick' = lastProofTick, n1DiskStalled' = n1DiskStalled,
    n1BundleFailing' = n1BundleFailing, shipperActive' = shipperActive,
    bundleActive' = bundleActive, consecBundleFails' = consecBundleFails,
    perCellFallbackRan' = perCellFallbackRan, n1Draining' = n1Draining,
    drainStartedAt' = drainStartedAt, drainDone' = drainDone,
  }

  // bundle_loop runs a flush attempt on N1 (ltx_repl.rs:5571-5674).
  action n1BundleTick = all {
    not(n1Fenced),
    not(drainDone),
    bundleActive,
    cellDirty,
    if (not(n1BundleFailing) and not(n1DiskStalled)) all {
      // Bundle PUT succeeds: persists pendingWriteVer, releases output_gate Ok (acks write), resets counters.
      cellDirty' = false,
      consecBundleFails' = 0,
      consecDurabilityFails' = 0,
      n1ChurnCount' = 0,
      lastProofTick' = clock,
      barrierOpen' = false,
      bundleActive' = true,
      durableVer' = pendingWriteVer,
      ackedVer' = pendingWriteVer,
    } else all {
      // Bundle PUT fails (S3 503 or disk stall): cell stays dirty, write stays UNACKNOWLEDGED.
      cellDirty' = true,
      consecBundleFails' = consecBundleFails + 1,
      consecDurabilityFails' = consecDurabilityFails,
      n1ChurnCount' = n1ChurnCount,
      lastProofTick' = lastProofTick,
      barrierOpen' = barrierOpen,
      durableVer' = durableVer,
      ackedVer' = ackedVer,
      // Hardened Fix B: trip circuit breaker after BUNDLE_CIRCUIT_N consecutive failures
      // so sync_loop immediately falls back to per-cell uploads.
      // Current: bundle_active() stays true forever (!closing && inner.is_some()).
      bundleActive' = if (MODE == "hardened" and consecBundleFails + 1 >= BUNDLE_CIRCUIT_N) false else true,
    },
    pendingWriteVer' = pendingWriteVer, n2RestoredVer' = n2RestoredVer,
    clock' = clock, n1LeaseHeld' = n1LeaseHeld, n1LeaseExpires' = n1LeaseExpires,
    n1LastRenew' = n1LastRenew, n1Fenced' = n1Fenced, cellOwner' = cellOwner,
    cellEpoch' = cellEpoch, n1CellResident' = n1CellResident, n2CellResident' = n2CellResident,
    barrierStartedAt' = barrierStartedAt, n1DiskStalled' = n1DiskStalled,
    n1BundleFailing' = n1BundleFailing, shipperActive' = shipperActive,
    perCellFallbackRan' = perCellFallbackRan, n1Draining' = n1Draining,
    drainStartedAt' = drainStartedAt, drainDone' = drainDone,
  }

  // sync_loop per-cell upload path (ltx_repl.rs:5470-5488).
  // Runs ONLY when !(shipperActive && bundleActive).
  action n1PerCellSync = all {
    not(n1Fenced),
    not(drainDone),
    cellDirty,
    not(shipperActive and bundleActive), // exact `&& !bundling` guard from ltx_repl.rs:5480
    not(n1DiskStalled),                  // per-cell upload succeeds if disk itself is healthy
    cellDirty' = false,
    barrierOpen' = false,
    consecDurabilityFails' = 0,
    n1ChurnCount' = 0,
    lastProofTick' = clock,
    perCellFallbackRan' = true,
    durableVer' = pendingWriteVer,
    ackedVer' = pendingWriteVer,
    pendingWriteVer' = pendingWriteVer,
    n2RestoredVer' = n2RestoredVer,
    clock' = clock, n1LeaseHeld' = n1LeaseHeld, n1LeaseExpires' = n1LeaseExpires,
    n1LastRenew' = n1LastRenew, n1Fenced' = n1Fenced, cellOwner' = cellOwner,
    cellEpoch' = cellEpoch, n1CellResident' = n1CellResident, n2CellResident' = n2CellResident,
    barrierStartedAt' = barrierStartedAt, n1DiskStalled' = n1DiskStalled,
    n1BundleFailing' = n1BundleFailing, shipperActive' = shipperActive,
    bundleActive' = bundleActive, consecBundleFails' = consecBundleFails,
    n1Draining' = n1Draining, drainStartedAt' = drainStartedAt, drainDone' = drainDone,
  }

  // Output gate durability proof times out (durability.rs:proof_deadline + output_gate.rs:settle_gate).
  // Releases DurabilityUnproven (write is NOT acknowledged!) and calls reset_cell(id, epoch).
  action n1DurabilityTimeout = all {
    barrierOpen,
    not(n1Fenced),
    clock - barrierStartedAt >= PROOF_BUDGET,
    val nextFails = consecDurabilityFails + 1
    val shouldSelfFence = (MODE == "hardened" and nextFails >= FENCE_THRESHOLD)
    all {
      barrierOpen' = false,
      cellDirty' = false,
      consecDurabilityFails' = nextFails,
      pendingWriteVer' = durableVer, // unproven write discarded with cell reset
      durableVer' = durableVer,
      ackedVer' = ackedVer,
      n2RestoredVer' = n2RestoredVer,
      if (shouldSelfFence) all {
        // Hardened Fix A: node self-fences immediately on repeated durability failures;
        // drops all resident cells and stops renewing its lease so N2 adopts cleanly.
        n1Fenced' = true,
        n1LeaseHeld' = false,
        n1CellResident' = false,
        cellEpoch' = cellEpoch,
        n1ChurnCount' = n1ChurnCount,
      } else all {
        // Current (or below threshold): reset_cell tears down the cell; because N1 still
        // holds its lease, the next request immediately re-activates at epoch + 1 on N1!
        n1Fenced' = false,
        n1LeaseHeld' = n1LeaseHeld,
        n1CellResident' = true,
        cellEpoch' = cellEpoch + 1,
        n1ChurnCount' = n1ChurnCount + 1,
      },
      clock' = clock, n1LeaseExpires' = n1LeaseExpires, n1LastRenew' = n1LastRenew,
      cellOwner' = cellOwner, n2CellResident' = n2CellResident,
      barrierStartedAt' = barrierStartedAt, lastProofTick' = lastProofTick,
      n1DiskStalled' = n1DiskStalled, n1BundleFailing' = n1BundleFailing,
      shipperActive' = shipperActive, bundleActive' = bundleActive,
      consecBundleFails' = consecBundleFails, perCellFallbackRan' = perCellFallbackRan,
      n1Draining' = n1Draining, drainStartedAt' = drainStartedAt, drainDone' = drainDone,
    }
  }

  // --- Node Lease Renewal & Expiry (crates/logic/lib.rs:3088-3139) ---

  // Timer::NodeLeaseRenew fires on N1.
  // Because CasNodeLease is a tiny S3 PUT, it succeeds EVEN WHEN local disk / LTX is stalled!
  action n1LeaseRenew = all {
    n1LeaseHeld,
    not(n1Fenced),
    not(n1Draining),
    clock < n1LeaseExpires,
    clock - n1LastRenew >= RENEW_CADENCE,
    val durabilityUnhealthy = (MODE == "hardened" and consecDurabilityFails >= FENCE_THRESHOLD)
    if (durabilityUnhealthy) all {
      // Hardened Fix A (defense in depth): refuse renewal and self-fence.
      n1Fenced' = true,
      n1LeaseHeld' = false,
      n1CellResident' = false,
      barrierOpen' = false,
      n1LeaseExpires' = n1LeaseExpires,
      n1LastRenew' = n1LastRenew,
    } else all {
      // Current: unconditionally extends published lease expiry in S3!
      n1Fenced' = false,
      n1LeaseHeld' = true,
      n1CellResident' = n1CellResident,
      barrierOpen' = barrierOpen,
      n1LeaseExpires' = clock + LEASE_TTL,
      n1LastRenew' = clock,
    },
    clock' = clock, cellOwner' = cellOwner, cellEpoch' = cellEpoch,
    n2CellResident' = n2CellResident, n1ChurnCount' = n1ChurnCount,
    barrierStartedAt' = barrierStartedAt, consecDurabilityFails' = consecDurabilityFails,
    lastProofTick' = lastProofTick, pendingWriteVer' = pendingWriteVer,
    durableVer' = durableVer, ackedVer' = ackedVer, n2RestoredVer' = n2RestoredVer,
    n1DiskStalled' = n1DiskStalled, n1BundleFailing' = n1BundleFailing,
    shipperActive' = shipperActive, bundleActive' = bundleActive,
    consecBundleFails' = consecBundleFails, cellDirty' = cellDirty,
    perCellFallbackRan' = perCellFallbackRan, n1Draining' = n1Draining,
    drainStartedAt' = drainStartedAt, drainDone' = drainDone,
  }

  // Timer::NodeLeaseFence fires when clock reaches n1LeaseExpires (lib.rs:3088-3092).
  action n1LeaseFenceOnExpiry = all {
    n1LeaseHeld,
    clock >= n1LeaseExpires,
    n1LeaseHeld' = false,
    n1Fenced' = true,
    n1CellResident' = false,
    barrierOpen' = false,
    pendingWriteVer' = durableVer,
    durableVer' = durableVer,
    ackedVer' = ackedVer,
    n2RestoredVer' = n2RestoredVer,
    clock' = clock, n1LeaseExpires' = n1LeaseExpires, n1LastRenew' = n1LastRenew,
    cellOwner' = cellOwner, cellEpoch' = cellEpoch, n2CellResident' = n2CellResident,
    n1ChurnCount' = n1ChurnCount, barrierStartedAt' = barrierStartedAt,
    consecDurabilityFails' = consecDurabilityFails, lastProofTick' = lastProofTick,
    n1DiskStalled' = n1DiskStalled, n1BundleFailing' = n1BundleFailing,
    shipperActive' = shipperActive, bundleActive' = bundleActive,
    consecBundleFails' = consecBundleFails, cellDirty' = cellDirty,
    perCellFallbackRan' = perCellFallbackRan, n1Draining' = n1Draining,
    drainStartedAt' = drainStartedAt, drainDone' = drainDone,
  }

  // --- Peer Takeover (N2) ---

  // Healthy peer N2 adopts the cell ONLY once N1's published lease has expired
  // (or N1 completed a shutdown handoff/release), restoring durableVer from S3/replicated log.
  action n2AdoptCell = all {
    cellOwner == N1,
    (clock >= n1LeaseExpires) or drainDone,
    not(n1CellResident),
    cellOwner' = N2,
    cellEpoch' = cellEpoch + 1,
    n2CellResident' = true,
    n2RestoredVer' = durableVer,
    pendingWriteVer' = durableVer,
    durableVer' = durableVer,
    ackedVer' = ackedVer,
    clock' = clock, n1LeaseHeld' = n1LeaseHeld, n1LeaseExpires' = n1LeaseExpires,
    n1LastRenew' = n1LastRenew, n1Fenced' = n1Fenced, n1CellResident' = n1CellResident,
    n1ChurnCount' = n1ChurnCount, barrierOpen' = barrierOpen, barrierStartedAt' = barrierStartedAt,
    consecDurabilityFails' = consecDurabilityFails, lastProofTick' = lastProofTick,
    n1DiskStalled' = n1DiskStalled, n1BundleFailing' = n1BundleFailing,
    shipperActive' = shipperActive, bundleActive' = bundleActive,
    consecBundleFails' = consecBundleFails, cellDirty' = cellDirty,
    perCellFallbackRan' = perCellFallbackRan, n1Draining' = n1Draining,
    drainStartedAt' = drainStartedAt, drainDone' = drainDone,
  }

  // --- Graceful Shutdown Handoff (crates/celld/main.rs:5823-5865) ---

  action n1BeginShutdown = all {
    not(n1Draining),
    not(drainDone),
    n1Draining' = true,
    drainStartedAt' = clock,
    clock' = clock, n1LeaseHeld' = n1LeaseHeld, n1LeaseExpires' = n1LeaseExpires,
    n1LastRenew' = n1LastRenew, n1Fenced' = n1Fenced, cellOwner' = cellOwner,
    cellEpoch' = cellEpoch, n1CellResident' = n1CellResident, n2CellResident' = n2CellResident,
    n1ChurnCount' = n1ChurnCount, barrierOpen' = barrierOpen, barrierStartedAt' = barrierStartedAt,
    consecDurabilityFails' = consecDurabilityFails, lastProofTick' = lastProofTick,
    pendingWriteVer' = pendingWriteVer, durableVer' = durableVer,
    ackedVer' = ackedVer, n2RestoredVer' = n2RestoredVer,
    n1DiskStalled' = n1DiskStalled, n1BundleFailing' = n1BundleFailing,
    shipperActive' = shipperActive, bundleActive' = bundleActive,
    consecBundleFails' = consecBundleFails, cellDirty' = cellDirty,
    perCellFallbackRan' = perCellFallbackRan, drainDone' = drainDone,
  }

  // Complete shutdown handoff:
  //   - If disk/durability is healthy, eviction_durability_barrier succeeds immediately.
  //   - If disk is stalled:
  //       * Current: stalls waiting for eviction_durability_barrier until hard process deadline!
  //       * Hardened Fix C: once durability is already proven unhealthy (or node fenced, or
  //         eviction barrier exceeds bounded grace), fast-abort eviction barrier and exit cleanly
  //         so peers recover durableVer from S3/replicated log without a 25s stall.
  action n1FinishShutdown = all {
    n1Draining,
    not(drainDone),
    val canFinishNow =
      not(n1DiskStalled)
      or n1Fenced
      or (MODE == "hardened" and (consecDurabilityFails >= FENCE_THRESHOLD or (clock - drainStartedAt >= 1)))
    all {
      canFinishNow,
      drainDone' = true,
      n1CellResident' = false,
      n1LeaseHeld' = false,
      n1Fenced' = true,
      barrierOpen' = false,
      pendingWriteVer' = durableVer,
      durableVer' = durableVer,
      ackedVer' = ackedVer,
      n2RestoredVer' = n2RestoredVer,
      clock' = clock, n1LeaseExpires' = n1LeaseExpires, n1LastRenew' = n1LastRenew,
      cellOwner' = cellOwner, cellEpoch' = cellEpoch, n2CellResident' = n2CellResident,
      n1ChurnCount' = n1ChurnCount, barrierStartedAt' = barrierStartedAt,
      consecDurabilityFails' = consecDurabilityFails, lastProofTick' = lastProofTick,
      n1DiskStalled' = n1DiskStalled, n1BundleFailing' = n1BundleFailing,
      shipperActive' = shipperActive, bundleActive' = bundleActive,
      consecBundleFails' = consecBundleFails, cellDirty' = cellDirty,
      perCellFallbackRan' = perCellFallbackRan, n1Draining' = n1Draining,
      drainStartedAt' = drainStartedAt,
    }
  }

  // --- Discrete Time Advance ---

  action tick = all {
    clock < MAX_CLOCK,
    not(n1LeaseHeld and clock >= n1LeaseExpires),
    not(MODE == "hardened" and n1Draining and not(drainDone) and (clock - drainStartedAt >= 1)),
    clock' = clock + 1,
    n1LeaseHeld' = n1LeaseHeld, n1LeaseExpires' = n1LeaseExpires,
    n1LastRenew' = n1LastRenew, n1Fenced' = n1Fenced, cellOwner' = cellOwner,
    cellEpoch' = cellEpoch, n1CellResident' = n1CellResident, n2CellResident' = n2CellResident,
    n1ChurnCount' = n1ChurnCount, barrierOpen' = barrierOpen, barrierStartedAt' = barrierStartedAt,
    consecDurabilityFails' = consecDurabilityFails, lastProofTick' = lastProofTick,
    pendingWriteVer' = pendingWriteVer, durableVer' = durableVer,
    ackedVer' = ackedVer, n2RestoredVer' = n2RestoredVer,
    n1DiskStalled' = n1DiskStalled, n1BundleFailing' = n1BundleFailing,
    shipperActive' = shipperActive, bundleActive' = bundleActive,
    consecBundleFails' = consecBundleFails, cellDirty' = cellDirty,
    perCellFallbackRan' = perCellFallbackRan, n1Draining' = n1Draining,
    drainStartedAt' = drainStartedAt, drainDone' = drainDone,
  }

  action step = any {
    injectDiskStall,
    injectBundleFailureOnly,
    n1StartWrite,
    n1BundleTick,
    n1PerCellSync,
    n1DurabilityTimeout,
    n1LeaseRenew,
    n1LeaseFenceOnExpiry,
    n2AdoptCell,
    n1BeginShutdown,
    n1FinishShutdown,
    tick,
  }

  // =========================================================================
  // INVARIANTS
  // =========================================================================

  // Safety 0a (must hold in BOTH current and hardened): never dual-resident split-brain!
  val NoSplitBrain = not(n1CellResident and n2CellResident)

  // Safety 0b (must hold in BOTH current and hardened): no acknowledged write is ever lost,
  // even across self-fence or fast-abort shutdown handoff + peer adoption!
  val NoAcknowledgedWriteLost =
    (ackedVer <= durableVer) and (n2CellResident implies n2RestoredVer >= ackedVer)

  // Safety 1 (Bug 1 — Zombie Lease):
  // A node whose durability path has failed >= FENCE_THRESHOLD consecutive times
  // MUST NOT still hold/renew an active NodeLease.
  val NoZombieLease =
    (consecDurabilityFails >= FENCE_THRESHOLD) implies not(n1LeaseHeld)

  // Safety 2 (Bug 2 — Unbounded Epoch Churn):
  // A degraded node cannot spin a cell through unbounded local reset epochs
  // without self-fencing.
  val BoundedEpochChurn =
    n1ChurnCount < FENCE_THRESHOLD

  // Safety 3 (Bug 3 — Bundle Starvation / cell_puts=0, bundle_puts=0):
  // After BUNDLE_CIRCUIT_N consecutive bundle PUT failures, bundleActive MUST trip
  // to false so sync_loop unblocks per-cell fallback uploads.
  val NoBundleStarvation =
    (consecBundleFails >= BUNDLE_CIRCUIT_N) implies not(bundleActive)

  // Safety 4 (Bug 4 — Shutdown Handoff Stall):
  // Entering shutdown while durability is stalled must not hang in draining past MAX_DRAIN_TICKS.
  val BoundedShutdownDrain =
    (n1Draining and not(drainDone)) implies (clock - drainStartedAt <= MAX_DRAIN_TICKS)

  // Combined invariant checked in hardened mode.
  val AllInvariants = and {
    NoSplitBrain,
    NoAcknowledgedWriteLost,
    NoZombieLease,
    BoundedEpochChurn,
    NoBundleStarvation,
    BoundedShutdownDrain,
  }

  // Non-vacuousness reachability witnesses (negated invariants — expected to VIOLATE
  // in HardenedModel, proving every recovery path is actually reachable):
  val WitnessPeerTakeoverAfterSelfFence = not(n1Fenced and n2CellResident)
  val WitnessPerCellFallbackRecovered = not(n1BundleFailing and perCellFallbackRan)
  val WitnessFastShutdownUnderStall = not(n1DiskStalled and drainDone and n2CellResident)
}

module CurrentModel {
  import node_durability_fencing(MODE = "current").*
}

module HardenedModel {
  import node_durability_fencing(MODE = "hardened").*
}
