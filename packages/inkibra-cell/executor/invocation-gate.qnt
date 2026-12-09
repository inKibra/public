// Formal Quint model of inkibra-cell's executor/shim.ts + input-gate.ts
// invocation lifecycle, outliving SQLite transactions (waitUntil), I/O & timer
// continuations, and RPC chain propagation.
//
// Proves:
//   1. BuggyShim (commit 33bb2750a5f2): violates `noHolderDeadlock` with the
//      exact trace observed in production (exec/55/executor.log):
//        holder = 1, inFlight = Set(), queued = [{ inv: NULL_INV }, { inv: 2 }]
//   2. PartialFix (restores current() only, leaves resumeIn looking up inFlight):
//      violates `noStorageOwnerMismatch` / `noHolderDeadlock` when I/O resumes
//      after the invocation returned and loses its AsyncLocalStorage store.
//   3. FixedShim (separates gate/ALS identity from activeInvocation() chain,
//      and captures InvocationState in resumeIn + timer wrappers):
//      satisfies ALL four invariants across all interleavings.

module invocation_gate {
  pure val NO_HOLDER: int = -1
  pure val NULL_INV: int = 0
  pure val INV1: int = 1
  pure val INV2: int = 2
  pure val INVS: Set[int] = Set(INV1, INV2)

  // Mode controls which shim behavior is modeled:
  //   "buggy"   = commit 33bb2750a5f2 (current() checks inFlight; resumeIn looks up inFlight)
  //   "partial" = current() uses ALS, but resumeIn/timers still drop ALS when !inFlight
  //   "fixed"   = current() uses ALS, resumeIn & timers preserve ALS store, ONLY chain uses inFlight
  const MODE: str

  type Delivery = {
    inv: int,       // NULL_INV (0) or INV1/INV2
    invoke: bool,   // true = new RPC invocation, false = continuation (I/O, timer, hostCall reply)
    task: str,      // "wt_io" | "wt_timer" | "wt_hostcall" | "rpc2"
    capturedStore: int, // ALS store captured at schedule time (used in "fixed" mode)
  }

  // Executor + InputGate state
  var inFlight: Set[int]
  var gateHolder: int        // NO_HOLDER (-1) or NULL_INV/INV1/INV2
  var txOpen: bool
  var queue: List[Delivery]

  // Invocation 1 (e.g. 1694) spawns a detached waitUntil task that holds a SQLite
  // transaction across an async boundary (I/O, timer, or hostCall) after INV1 returns.
  var inv1State: str         // "init" | "running" | "returned"
  var inv2State: str         // "init" | "queued" | "running" | "done"

  // Detached waitUntil work spawned inside INV1
  // Phases:
  //   "none"        -> not spawned yet
  //   "has_tx"      -> opened SQLite tx (gateHolder set), ready to do async op or commit
  //   "in_async"    -> awaiting queued delivery (I/O, timer, or hostCall)
  //   "resumed"     -> delivery ran; ready to issue follow-up hostCall/I/O or COMMIT
  //   "committed"   -> closed tx cleanly
  var wtPhase: str
  var wtAlsStore: int        // Current AsyncLocalStorage store id inside wt (NULL_INV or INV1)

  // Observable safety violation flags
  var storageMismatch: bool  // restricted.observe().before(): holder != current()
  var expiredChainLeak: bool // hostCall sent non-null chain when !inFlight.contains(id)
  var txIsolationViolated: bool // INV2 ran SQL while INV1 held tx

  // Model shim.ts `current()` under each mode
  pure def currentOf(alsStore: int, flight: Set[int]): int =
    if (MODE == "buggy")
      if (alsStore != NULL_INV and flight.contains(alsStore)) alsStore else NULL_INV
    else
      alsStore

  // Model shim.ts `activeInvocation()?.chain ?? null`
  pure def chainOf(alsStore: int, flight: Set[int]): int =
    if (alsStore != NULL_INV and flight.contains(alsStore)) alsStore else NULL_INV

  // Model shim.ts `resumeIn` / timer ALS restoration when a delivery fires
  pure def restoredStore(d: Delivery, flight: Set[int]): int =
    if (MODE == "fixed")
      d.capturedStore
    else
      // Both "buggy" and "partial" look up `inFlight.get(d.inv)` -> undefined once returned!
      if (d.inv != NULL_INV and flight.contains(d.inv)) d.inv else NULL_INV

  // Model input-gate.ts `#deliverable(item)` (with interleave = true, as celld sets CELL_INTERLEAVE=1)
  pure def deliverable(d: Delivery, holder: int): bool =
    if (holder != NO_HOLDER) d.inv == holder
    else true

  // Index of first deliverable item in queue, or -1 if none
  pure def firstDeliverableIdx(q: List[Delivery], holder: int): int =
    q.indices().fold(-1, (acc, i) =>
      if (acc != -1) acc
      else if (deliverable(q[i], holder)) i
      else -1
    )

  pure def removeAt(q: List[Delivery], idx: int): List[Delivery] =
    q.slice(0, idx).concat(q.slice(idx + 1, q.length()))

  action init = all {
    inFlight' = Set(),
    gateHolder' = NO_HOLDER,
    txOpen' = false,
    queue' = List(),
    inv1State' = "init",
    inv2State' = "init",
    wtPhase' = "none",
    wtAlsStore' = NULL_INV,
    storageMismatch' = false,
    expiredChainLeak' = false,
    txIsolationViolated' = false,
  }

  // 1. Invocation 1 starts (like RPC 1694)
  action startInv1 = all {
    inv1State == "init",
    inv1State' = "running",
    inFlight' = inFlight.union(Set(INV1)),
    gateHolder' = gateHolder,
    txOpen' = txOpen,
    queue' = queue,
    inv2State' = inv2State,
    wtPhase' = wtPhase,
    wtAlsStore' = wtAlsStore,
    storageMismatch' = storageMismatch,
    expiredChainLeak' = expiredChainLeak,
    txIsolationViolated' = txIsolationViolated,
  }

  // 2. While INV1 is running, waitUntil work opens a SQLite transaction (BEGIN)
  action wtBeginTx = all {
    inv1State == "running",
    wtPhase == "none",
    not(txOpen),
    val owner = currentOf(INV1, inFlight)
    all {
      txOpen' = true,
      gateHolder' = owner,
      wtPhase' = "has_tx",
      wtAlsStore' = INV1,
      inFlight' = inFlight,
      queue' = queue,
      inv1State' = inv1State,
      inv2State' = inv2State,
      storageMismatch' = storageMismatch,
      expiredChainLeak' = expiredChainLeak,
      txIsolationViolated' = txIsolationViolated,
    }
  }

  // 3. INV1 finishes and returns its RPC response while waitUntil still holds the tx
  //    (shim.ts:2019-2035: inFlight.delete(1694), gate.finished(1694), tx stays open!)
  action inv1Returns = all {
    inv1State == "running",
    inv1State' = "returned",
    inFlight' = inFlight.exclude(Set(INV1)),
    gateHolder' = gateHolder,
    txOpen' = txOpen,
    queue' = queue,
    inv2State' = inv2State,
    wtPhase' = wtPhase,
    wtAlsStore' = wtAlsStore,
    storageMismatch' = storageMismatch,
    expiredChainLeak' = expiredChainLeak,
    txIsolationViolated' = txIsolationViolated,
  }

  // 4. While holding the tx (either before or after INV1 returns), waitUntil schedules
  //    an async I/O callback, timer, or hostCall — queueing its completion delivery.
  action wtScheduleAsync(kind: str): bool = all {
    wtPhase == "has_tx" or wtPhase == "resumed",
    val tagInv = currentOf(wtAlsStore, inFlight)
    val sentChain =
      if (kind == "wt_hostcall") chainOf(wtAlsStore, inFlight) else NULL_INV
    val leaked =
      kind == "wt_hostcall" and sentChain != NULL_INV and not(inFlight.contains(sentChain))
    val delivery: Delivery = {
      inv: tagInv,
      invoke: false,
      task: kind,
      capturedStore: wtAlsStore,
    }
    all {
      wtPhase' = "in_async",
      queue' = queue.append(delivery),
      expiredChainLeak' = (expiredChainLeak or leaked),
      inFlight' = inFlight,
      gateHolder' = gateHolder,
      txOpen' = txOpen,
      inv1State' = inv1State,
      inv2State' = inv2State,
      wtAlsStore' = wtAlsStore,
      storageMismatch' = storageMismatch,
      txIsolationViolated' = txIsolationViolated,
    }
  }

  // 5. A new RPC (INV2, like 1750) arrives and enters the input gate queue.
  action arriveInv2 = all {
    inv2State == "init",
    inv2State' = "queued",
    queue' = queue.append({ inv: INV2, invoke: true, task: "rpc2", capturedStore: INV2 }),
    inFlight' = inFlight,
    gateHolder' = gateHolder,
    txOpen' = txOpen,
    inv1State' = inv1State,
    wtPhase' = wtPhase,
    wtAlsStore' = wtAlsStore,
    storageMismatch' = storageMismatch,
    expiredChainLeak' = expiredChainLeak,
    txIsolationViolated' = txIsolationViolated,
  }

  // 6. InputGate pumps the first deliverable item from queue
  action pumpGate = {
    val idx = firstDeliverableIdx(queue, gateHolder)
    all {
      idx != -1,
      val d = queue[idx]
      val nextQ = removeAt(queue, idx)
      if (d.task == "rpc2") all {
        // INV2 starts and runs SQL; must never happen while txOpen by INV1!
        queue' = nextQ,
        inv2State' = "done",
        txIsolationViolated' = (txIsolationViolated or (txOpen and gateHolder != INV2)),
        inFlight' = inFlight,
        gateHolder' = gateHolder,
        txOpen' = txOpen,
        inv1State' = inv1State,
        wtPhase' = wtPhase,
        wtAlsStore' = wtAlsStore,
        storageMismatch' = storageMismatch,
        expiredChainLeak' = expiredChainLeak,
      } else all {
        // waitUntil continuation resumes (I/O, timer, or hostCall reply)
        queue' = nextQ,
        wtPhase' = "resumed",
        wtAlsStore' = restoredStore(d, inFlight),
        inFlight' = inFlight,
        gateHolder' = gateHolder,
        txOpen' = txOpen,
        inv1State' = inv1State,
        inv2State' = inv2State,
        storageMismatch' = storageMismatch,
        expiredChainLeak' = expiredChainLeak,
        txIsolationViolated' = txIsolationViolated,
      }
    }
  }

  // 7. waitUntil runs SQL COMMIT to close its transaction
  //    (restricted.observe().before() checks holder != current())
  action wtCommitTx = all {
    wtPhase == "has_tx" or wtPhase == "resumed",
    txOpen,
    val cur = currentOf(wtAlsStore, inFlight)
    if (gateHolder != NO_HOLDER and gateHolder != cur) all {
      // Storage throws `storage used by invocation null while invocation 1 holds a transaction`!
      // The COMMIT fails, leaving txOpen = true and gateHolder stuck!
      storageMismatch' = true,
      inFlight' = inFlight,
      gateHolder' = gateHolder,
      txOpen' = txOpen,
      queue' = queue,
      inv1State' = inv1State,
      inv2State' = inv2State,
      wtPhase' = wtPhase,
      wtAlsStore' = wtAlsStore,
      expiredChainLeak' = expiredChainLeak,
      txIsolationViolated' = txIsolationViolated,
    } else all {
      txOpen' = false,
      gateHolder' = NO_HOLDER,
      wtPhase' = "committed",
      inFlight' = inFlight,
      queue' = queue,
      inv1State' = inv1State,
      inv2State' = inv2State,
      wtAlsStore' = wtAlsStore,
      storageMismatch' = storageMismatch,
      expiredChainLeak' = expiredChainLeak,
      txIsolationViolated' = txIsolationViolated,
    }
  }

  // Stutter once everything completed cleanly
  action stutter = all {
    inv1State == "returned",
    wtPhase == "committed",
    inv2State == "done",
    queue.length() == 0,
    inFlight' = inFlight,
    gateHolder' = gateHolder,
    txOpen' = txOpen,
    queue' = queue,
    inv1State' = inv1State,
    inv2State' = inv2State,
    wtPhase' = wtPhase,
    wtAlsStore' = wtAlsStore,
    storageMismatch' = storageMismatch,
    expiredChainLeak' = expiredChainLeak,
    txIsolationViolated' = txIsolationViolated,
  }

  action step = any {
    startInv1,
    wtBeginTx,
    inv1Returns,
    wtScheduleAsync("wt_io"),
    wtScheduleAsync("wt_timer"),
    wtScheduleAsync("wt_hostcall"),
    arriveInv2,
    pumpGate,
    wtCommitTx,
    stutter,
  }

  // =========================================================================
  // Formal invariants
  // =========================================================================

  // Inv 1: No gate deadlock — if a transaction is open and waitUntil is waiting
  // on an async delivery, the gate MUST have a deliverable item (never wedged
  // with holder != NO_HOLDER and every queued item blocked!).
  val noHolderDeadlock: bool =
    not(txOpen and wtPhase == "in_async" and firstDeliverableIdx(queue, gateHolder) == -1)

  // Inv 2: No storage owner mismatch (`storage used by invocation null while invocation X holds a transaction`)
  val noStorageOwnerMismatch: bool = not(storageMismatch)

  // Inv 3: Detached hostCall after INV1 returned NEVER leaks INV1's expired chain
  val noExpiredChainLeak: bool = not(expiredChainLeak)

  // Inv 4: INV2 never runs while INV1 holds an open transaction
  val txIsolation: bool = not(txIsolationViolated)

  val allInvariants: bool = and {
    noHolderDeadlock,
    noStorageOwnerMismatch,
    noExpiredChainLeak,
    txIsolation,
  }
}

module BuggyShim {
  import invocation_gate(MODE = "buggy").*
}

module PartialFix {
  import invocation_gate(MODE = "partial").*
}

module FixedShim {
  import invocation_gate(MODE = "fixed").*
}
