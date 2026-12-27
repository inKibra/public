// Formal Quint model of celld's three-way interaction between:
//   - crates/logic/output_gate.rs   (AwaitDurable -> settle_gate -> reset_cell)
//   - crates/logic/lib.rs           (NodeAuthority / Timer::NodeLeaseRenew / note_unproven / release_all)
//   - crates/logic/durability.rs    (DurabilityStall, BundleCircuit)
//   - crates/celld/ltx_repl.rs      (sync_loop bundling gate <-> bundle_loop <-> durability timeout)
//   - crates/celld/main.rs          (shutdown handoff drain)
//
// Reproduces a production incident of 2026-12-15 on one node:
//   1. ZombieLease: local disk IOPS saturation / uploader stall fails every
//      write's proof and resets its cell (epoch -> epoch+1), while the node's
//      lease (an S3 CAS independent of disk and uploader) keeps renewing, so
//      healthy peers may not take the node's objects over.
//   2. BundleStarvation: while shipper.active() && manager.bundle_active()
//      stay true and bundle_loop fails its PUTs, sync_loop skips every dirty
//      cell (&& !bundling): cell_puts=0, bundle_puts=0.
//   3. ShutdownHandoffStall: a graceful shutdown on a stalled node waits for
//      eviction proofs that never land, until the hard process deadline.
//
// Three modes:
//   - "current":  before the fix. All three happen, with small
//                 counterexamples, while safety holds.
//   - "counted":  the first fix, which fenced on a count of failures alone. It
//                 ends all three, and fences without a stall: one hiccup of the
//                 store fails every waiting write at once, one object that can
//                 never be proven fails alone, and failures from before a
//                 handoff ended it untried.
//   - "hardened": what the code does. Every invariant holds.

module node_durability_fencing {
  const MODE: str // "current" | "counted" | "hardened"

  // The object whose versions are followed, and any other object of N1.
  val MAIN = 1
  val OTHER = 2

  // Bounded discrete clock & protocol parameters (scaled for exhaustive checking).
  val LEASE_TTL = 3        // node lease TTL in ticks
  val PROOF_BUDGET = 2     // one proof's budget (10 s)
  val SERVING_FAILURES = 3 // durability.rs STALL_FAILURES (5)
  val DRAIN_FAILURES = 2   // durability.rs DRAIN_STALL_FAILURES (2)
  val STALL_WINDOW = 2     // durability.rs STALL_WINDOW_MS (60 s): longer than one instant
  val DRAIN_WINDOW = 1     // durability.rs DRAIN_STALL_WINDOW_MS (5 s): shorter than a budget
  val BUNDLE_CIRCUIT_N = 2 // durability.rs BUNDLE_CIRCUIT_FAILURE_THRESHOLD (3)
  val HARD_DEADLINE = 4    // the process deadline of a shutdown (25 s)
  val MAX_CLOCK = 14

  type State = {
    clock: int,
    // --- N1's lease, as N1 believes and as published ---
    leaseHeld: bool,
    leaseExpires: int,
    lastRenew: int,
    fenced: bool,         // fence_node() ran: nothing is served, the process exits
    // --- MAIN's ownership and residency ---
    epoch: int,
    resident1: bool,
    resident2: bool,      // N2, a healthy peer, serves MAIN
    released: bool,       // N1 handed MAIN's owner record over
    // --- N1's open proofs: the tick each began, -1 for none ---
    mainAt: int,
    otherAt: int,
    // --- DurabilityStall ---
    failures: int,
    failedObjects: Set[int],
    since: int,
    // --- MAIN's versions ---
    pendingVer: int,
    durableVer: int,
    ackedVer: int,
    restoredVer: int,
    // --- replication ---
    diskStalled: bool,
    bundleFailing: bool,
    bundleActive: bool,
    bundleFails: int,
    fallbackRan: bool,
    // --- shutdown ---
    draining: bool,
    drainAt: int,
    drainFailed: Set[int],
    drainProven: bool,    // a proof landed during the handoff
    drainDone: bool,
    // --- diagnostics ---
    stalled: bool,        // the node met the definition of a stall
    needlessFence: bool,  // it fenced for its proofs without meeting it
    untriedHandoff: bool, // a handoff ended before any proof of its own failed
  }

  var s: State

  action init = s' = {
    clock: 0,
    leaseHeld: true, leaseExpires: LEASE_TTL, lastRenew: 0, fenced: false,
    epoch: 1, resident1: true, resident2: false, released: false,
    mainAt: -1, otherAt: -1,
    failures: 0, failedObjects: Set(), since: 0,
    pendingVer: 0, durableVer: 0, ackedVer: 0, restoredVer: 0,
    diskStalled: false, bundleFailing: false, bundleActive: true, bundleFails: 0, fallbackRan: false,
    draining: false, drainAt: 0, drainFailed: Set(), drainProven: false, drainDone: false,
    stalled: false, needlessFence: false, untriedHandoff: false,
  }

  action become(guard: bool, after: State): bool = all { guard, s' = after }

  pure def alive(n: State): bool = not(n.fenced) and not(n.drainDone)

  // --- Pure parts of the code ---

  // lib.rs fence_node: an unproven write is dropped, never acknowledged.
  pure def fence(n: State): State = {
    ...n,
    fenced: true, leaseHeld: false, resident1: false,
    mainAt: -1, otherAt: -1, pendingVer: n.durableVer,
    drainDone: n.draining,
  }

  // A proof landed: DurabilityStall::restart.
  pure def proven(n: State): State =
    { ...n, failures: 0, failedObjects: Set(), since: n.clock, drainProven: n.draining }

  // lib.rs note_unproven -> DurabilityStall::failed.
  def unproven(n: State, object: int): State = {
    val failures = n.failures + 1
    val objects = n.failedObjects.union(Set(object))
    // A serving node's run starts with its first failure; a handoff's with the handoff or its last proof.
    val since = if (n.failures == 0 and not(n.draining)) n.clock else n.since
    val window = if (n.draining) DRAIN_WINDOW else STALL_WINDOW
    val enough = failures >= (if (n.draining) DRAIN_FAILURES else SERVING_FAILURES)
    val isStall = enough and objects.size() >= 2 and n.clock - since >= window
    val fences =
      if (MODE == "hardened") isStall
      else MODE == "counted" and enough
    val failed = {
      ...n,
      failures: failures, failedObjects: objects, since: since,
      stalled: n.stalled or isStall,
      needlessFence: n.needlessFence or (fences and not(isStall)),
    }
    if (fences) fence(failed) else failed
  }

  // --- Fault injectors ---

  // N1's volume saturates or its uploader stalls: nothing of it is proven.
  action injectDiskStall = become(alive(s) and not(s.diskStalled),
    { ...s, diskStalled: true, bundleFailing: true })

  // One hiccup: it passes.
  action storeRecovers = become(alive(s) and s.diskStalled,
    { ...s, diskStalled: false, bundleFailing: false })

  // Only bundles fail, while a cell's own upload still works.
  action injectBundleFailureOnly = become(alive(s) and not(s.bundleFailing),
    { ...s, bundleFailing: true })

  // --- Writes and proofs on N1 ---

  action startWrite = become(alive(s) and not(s.draining) and s.resident1 and s.mainAt < 0,
    { ...s, mainAt: s.clock, pendingVer: s.durableVer + 1 })

  action startOtherWrite = become(alive(s) and not(s.draining) and s.otherAt < 0,
    { ...s, otherAt: s.clock })

  pure def mainProven(n: State): State =
    { ...proven(n), mainAt: -1, durableVer: n.pendingVer, ackedVer: n.pendingVer }

  // bundle_loop: one PUT for every dirty cell. A failure counts towards the circuit.
  action bundleTick = become(alive(s) and s.bundleActive and s.mainAt >= 0,
    if (not(s.bundleFailing)) { ...mainProven(s), bundleFails: 0 }
    else {
      ...s,
      bundleFails: s.bundleFails + 1,
      bundleActive: not(MODE != "current" and s.bundleFails + 1 >= BUNDLE_CIRCUIT_N),
    })

  // sync_loop's per-cell upload: only while bundles are off (`&& !bundling`).
  action perCellSync = become(alive(s) and s.mainAt >= 0 and not(s.bundleActive) and not(s.diskStalled),
    { ...mainProven(s), fallbackRan: true })

  action otherProof = become(
    alive(s) and s.otherAt >= 0 and not(s.diskStalled) and not(s.bundleFailing and s.bundleActive),
    { ...proven(s), otherAt: -1 })

  // The budget ran out: the write is refused, and its cell reset at the next epoch.
  // An object can also fail alone, with the store healthy: nothing of it can be proven.
  action mainTimeout = become(alive(s) and s.mainAt >= 0 and s.clock - s.mainAt >= PROOF_BUDGET,
    unproven({ ...s, mainAt: -1, pendingVer: s.durableVer, epoch: s.epoch + 1 }, MAIN))

  action otherTimeout = become(alive(s) and s.otherAt >= 0 and s.clock - s.otherAt >= PROOF_BUDGET,
    unproven({ ...s, otherAt: -1 }, OTHER))

  // --- Lease ---

  // A tiny PUT: it succeeds however stalled the node is.
  action leaseRenew = become(
    alive(s) and s.leaseHeld and s.clock < s.leaseExpires and s.clock > s.lastRenew,
    { ...s, leaseExpires: s.clock + LEASE_TTL, lastRenew: s.clock })

  action leaseFenceOnExpiry = become(s.leaseHeld and s.clock >= s.leaseExpires, fence(s))

  // --- Takeover ---

  // Only once N1's published lease has lapsed, or N1 gave the record up.
  action adopt = become(not(s.resident2) and not(s.resident1) and (s.released or s.clock >= s.leaseExpires),
    { ...s, resident2: true, epoch: s.epoch + 1, restoredVer: s.durableVer })

  // --- Shutdown handoff ---

  action beginShutdown = become(alive(s) and not(s.draining),
    val started = { ...s, draining: true, drainAt: s.clock }
    if (MODE == "counted" and s.failures >= DRAIN_FAILURES) { ...fence(started), untriedHandoff: true }
    // release_all: what failed before says nothing of the handoff.
    else if (MODE == "hardened") { ...proven(started), drainProven: false }
    else started)

  // Healthy: the last proofs land and the owner records are released.
  action handOver = become(alive(s) and s.draining and not(s.diskStalled), {
    ...s,
    drainDone: true, fenced: true, leaseHeld: false, resident1: false, released: true,
    mainAt: -1, otherAt: -1, durableVer: s.pendingVer,
  })

  // Stalled: an object's eviction proof runs out of its budget.
  def drainProofDue(object: int): bool =
    alive(s) and s.draining and s.diskStalled and not(s.drainFailed.contains(object))
      and s.clock - s.drainAt >= PROOF_BUDGET

  action drainTimeout(object: int): bool = become(drainProofDue(object),
    unproven({ ...s, drainFailed: s.drainFailed.union(Set(object)) }, object))

  action hardDeadline = become(alive(s) and s.draining and s.clock - s.drainAt >= HARD_DEADLINE, fence(s))

  // --- Time: what is due happens before it passes ---

  action tick = become(
    s.clock < MAX_CLOCK
      and not(s.leaseHeld and s.clock >= s.leaseExpires)
      and not(drainProofDue(MAIN)) and not(drainProofDue(OTHER))
      and not(alive(s) and s.draining and not(s.diskStalled) and s.clock - s.drainAt >= PROOF_BUDGET)
      and not(alive(s) and s.draining and s.clock - s.drainAt >= HARD_DEADLINE),
    { ...s, clock: s.clock + 1 })

  action step = any {
    injectDiskStall, storeRecovers, injectBundleFailureOnly,
    startWrite, startOtherWrite, bundleTick, perCellSync, otherProof, mainTimeout, otherTimeout,
    leaseRenew, leaseFenceOnExpiry, adopt,
    beginShutdown, handOver, drainTimeout(MAIN), drainTimeout(OTHER), hardDeadline,
    tick,
  }

  // =========================================================================
  // INVARIANTS
  // =========================================================================

  // Safety, in every mode: MAIN is never served twice, and no acknowledged
  // write is lost, across a self-fence or a handoff cut short.
  val NoSplitBrain = not(s.resident1 and s.resident2)
  val NoAcknowledgedWriteLost =
    s.ackedVer <= s.durableVer and (s.resident2 implies s.restoredVer >= s.ackedVer)

  // A node that has stalled gives its lease up, so its objects stop churning
  // through epochs there and its peers adopt them.
  val NoZombieLease = s.stalled implies not(s.leaseHeld)

  // It fences for its proofs only when it has stalled: not for one hiccup,
  // and not for one object.
  val NoFenceWithoutStall = not(s.needlessFence)

  // A handoff is tried, whatever failed before it.
  val HandoffTried = not(s.untriedHandoff)

  // Failing bundles stop holding the cells' own uploads back.
  val NoBundleStarvation = s.bundleFails >= BUNDLE_CIRCUIT_N implies not(s.bundleActive)

  // A handoff in which nothing can be proven ends with its proofs' budget. One
  // that proved something is tried on, up to the process deadline.
  val BoundedShutdownDrain =
    (s.draining and not(s.drainDone) and s.diskStalled) implies
      s.clock - s.drainAt <= (if (s.drainProven) HARD_DEADLINE else PROOF_BUDGET)

  val AllInvariants = and {
    NoSplitBrain,
    NoAcknowledgedWriteLost,
    NoZombieLease,
    NoFenceWithoutStall,
    HandoffTried,
    NoBundleStarvation,
    BoundedShutdownDrain,
  }

  // Witnesses (negated: each must be VIOLATED in HardenedModel, or the
  // invariants above hold for want of anything happening).
  val WitnessPeerTakeoverAfterStall = not(s.stalled and s.resident2 and not(s.draining))
  val WitnessPerCellFallbackRecovered = not(s.bundleFailing and s.fallbackRan)
  val WitnessStalledShutdownEndsEarly =
    not(s.draining and s.stalled and s.drainDone and s.clock - s.drainAt < HARD_DEADLINE)
  val WitnessServesThroughOneHiccup =
    not(s.failedObjects.size() >= 2 and s.leaseHeld and not(s.stalled) and not(s.draining))
}

module CurrentModel {
  import node_durability_fencing(MODE = "current").*
}

module CountedModel {
  import node_durability_fencing(MODE = "counted").*
}

module HardenedModel {
  import node_durability_fencing(MODE = "hardened").*
}
