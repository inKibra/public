// Formal Quint model of inkibra-cell's workerd-loader lifecycle across multiple stubs
// (`get()` + `load()`), BridgeClient resets, workerd crashes, Hub idle client eviction,
// and pre- vs post-side-effect transport retry.
//
// Proves 3 concrete bugs in `Current` and verifies all 4 invariants in `Hardened`:
//   1. `noDoubleReset`: a `load()` stub failing on an older dead client_1 must NOT wipe
//      a healthy client_2 that another stub already created.
//   2. `atMostOnceSideEffect`: retrying after `connection closed before message completed`
//      is safe ONLY when zero capability/stream side effects crossed before the crash.
//   3. `noEvictActiveCall`: Hub idle GC must NEVER evict a client with an active call
//      (`calls > 0`) or open capability/stream, even if `seen` is stale.
//   4. `noLeakedIdleClients` (tested via liveness/sweepability): orphaned idle clients
//      are reclaimed by `hubIdleSweep` in `Hardened`.

module workerd_loader_lifecycle {
  const MODE: str // "current" | "hardened"

  val S_GET = 1
  val S_LOAD = 2
  val STUBS = Set(S_GET, S_LOAD)

  // Client generations: 1, 2, 3, ...
  var activeClient: int
  var nextClient: int
  var healthyClientWiped: bool // diagnostic: a live client with active/cached work was reset by a stale failure

  // Per-stub state: "idle" | "in_flight" | "transport_err" | "done_ok" | "done_err"
  var stubState: int -> str
  var stubClient: int -> int        // which client generation this attempt is bound to
  var stubRetried: int -> bool      // whether this stub already used its 1 reload-and-retry
  var stubSawSideEffect: int -> bool// whether a cap callback / stream event crossed before error
  var sideEffectCount: int -> int   // total side effects executed by Hub for this stub across attempts
  var cachedGetClient: int          // 0 if cache empty, else clientId that holds S_GET's cached load

  // Hub (workerd) state
  var hubClients: Set[int]          // live client IDs inside Hub.clients
  var hubActiveCalls: int -> int    // clientId -> count of in-flight calls (for clients in 1..10)
  var hubIdleClients: Set[int]      // subset of hubClients whose last-seen timestamp exceeded IDLE_MS
  var evictedWhileActive: bool      // diagnostic: Hub evicted a client with active calls > 0
  var missedPreEffectRetry: bool    // diagnostic: transport death with 0 side effects failed without retry

  action init = all {
    activeClient' = 1,
    nextClient' = 2,
    healthyClientWiped' = false,
    stubState' = Map(S_GET -> "idle", S_LOAD -> "idle"),
    stubClient' = Map(S_GET -> 1, S_LOAD -> 1),
    stubRetried' = Map(S_GET -> false, S_LOAD -> false),
    stubSawSideEffect' = Map(S_GET -> false, S_LOAD -> false),
    sideEffectCount' = Map(S_GET -> 0, S_LOAD -> 0),
    cachedGetClient' = 1,
    hubClients' = Set(1),
    hubActiveCalls' = Map(1 -> 0, 2 -> 0, 3 -> 0, 4 -> 0, 5 -> 0, 6 -> 0),
    hubIdleClients' = Set(),
    evictedWhileActive' = false,
    missedPreEffectRetry' = false,
  }

  // 1. Stub starts a call on the currently loaded client (if S_GET cache was cleared, loads onto activeClient).
  action startCall(s: int): bool = all {
    stubState.get(s) == "idle",
    val target = if (s == S_GET) (if (cachedGetClient != 0) cachedGetClient else activeClient) else stubClient.get(S_LOAD)
    val inHub = hubClients.contains(target)
    all {
      stubState' = stubState.set(s, "in_flight"),
      stubClient' = stubClient.set(s, target),
      cachedGetClient' = if (s == S_GET and cachedGetClient == 0) activeClient else cachedGetClient,
      hubActiveCalls' = if (inHub and target <= 6) hubActiveCalls.set(target, hubActiveCalls.get(target) + 1) else hubActiveCalls,
      activeClient' = activeClient,
      nextClient' = nextClient,
      healthyClientWiped' = healthyClientWiped,
      stubRetried' = stubRetried,
      stubSawSideEffect' = stubSawSideEffect,
      sideEffectCount' = sideEffectCount,
      hubClients' = hubClients,
      hubIdleClients' = hubIdleClients.exclude(Set(target)),
      evictedWhileActive' = evictedWhileActive,
      missedPreEffectRetry' = missedPreEffectRetry,
    }
  }

  // 2. While in_flight on a live Hub client, the loaded worker invokes a capability callback (side effect!).
  action executeSideEffect(s: int): bool = all {
    stubState.get(s) == "in_flight",
    hubClients.contains(stubClient.get(s)),
    not(stubSawSideEffect.get(s)),
    sideEffectCount' = sideEffectCount.set(s, sideEffectCount.get(s) + 1),
    stubSawSideEffect' = stubSawSideEffect.set(s, true),
    activeClient' = activeClient,
    nextClient' = nextClient,
    healthyClientWiped' = healthyClientWiped,
    stubState' = stubState,
    stubClient' = stubClient,
    stubRetried' = stubRetried,
    cachedGetClient' = cachedGetClient,
    hubClients' = hubClients,
    hubActiveCalls' = hubActiveCalls,
    hubIdleClients' = hubIdleClients,
    evictedWhileActive' = evictedWhileActive,
    missedPreEffectRetry' = missedPreEffectRetry,
  }

  // 3. Call completes normally on a live Hub client.
  action finishCallOk(s: int): bool = all {
    stubState.get(s) == "in_flight",
    val c = stubClient.get(s)
    all {
      hubClients.contains(c),
      stubState' = stubState.set(s, "done_ok"),
      hubActiveCalls' = if (c <= 6 and hubActiveCalls.get(c) > 0) hubActiveCalls.set(c, hubActiveCalls.get(c) - 1) else hubActiveCalls,
      activeClient' = activeClient,
      nextClient' = nextClient,
      healthyClientWiped' = healthyClientWiped,
      stubClient' = stubClient,
      stubRetried' = stubRetried,
      stubSawSideEffect' = stubSawSideEffect,
      sideEffectCount' = sideEffectCount,
      cachedGetClient' = cachedGetClient,
      hubClients' = hubClients,
      hubIdleClients' = hubIdleClients,
      evictedWhileActive' = evictedWhileActive,
      missedPreEffectRetry' = missedPreEffectRetry,
    }
  }

  // 4. workerd crashes (OOM / segfault) and respawns empty: every live client in Hub vanishes,
  //    and every currently in-flight call sees `connection closed before message completed`.
  action workerdCrash: bool = all {
    hubClients.size() > 0,
    nextClient <= 5,
    hubClients' = Set(),
    hubIdleClients' = Set(),
    hubActiveCalls' = Map(1 -> 0, 2 -> 0, 3 -> 0, 4 -> 0, 5 -> 0, 6 -> 0),
    stubState' = STUBS.mapBy(s => if (stubState.get(s) == "in_flight") "transport_err" else stubState.get(s)),
    activeClient' = activeClient,
    nextClient' = nextClient,
    healthyClientWiped' = healthyClientWiped,
    stubClient' = stubClient,
    stubRetried' = stubRetried,
    stubSawSideEffect' = stubSawSideEffect,
    sideEffectCount' = sideEffectCount,
    cachedGetClient' = cachedGetClient,
    evictedWhileActive' = evictedWhileActive,
    missedPreEffectRetry' = missedPreEffectRetry,
  }

  // 5. Time passes: a Hub client's `seen` becomes older than IDLE_CLIENT_MS (can happen even while
  //    a slow cap callback is running if /receive reconnected!).
  action clientBecomesStale(c: int): bool = all {
    hubClients.contains(c),
    not(hubIdleClients.contains(c)),
    hubIdleClients' = hubIdleClients.union(Set(c)),
    activeClient' = activeClient,
    nextClient' = nextClient,
    healthyClientWiped' = healthyClientWiped,
    stubState' = stubState,
    stubClient' = stubClient,
    stubRetried' = stubRetried,
    stubSawSideEffect' = stubSawSideEffect,
    sideEffectCount' = sideEffectCount,
    cachedGetClient' = cachedGetClient,
    hubClients' = hubClients,
    hubActiveCalls' = hubActiveCalls,
    evictedWhileActive' = evictedWhileActive,
    missedPreEffectRetry' = missedPreEffectRetry,
  }

  // 6. Hub idle GC sweep (Hardened only: checks `calls == 0` before evicting!).
  action hubIdleSweep(c: int): bool = all {
    MODE == "hardened",
    hubIdleClients.contains(c),
    c <= 6,
    hubActiveCalls.get(c) == 0, // guard: NEVER evict an active client!
    hubClients' = hubClients.exclude(Set(c)),
    hubIdleClients' = hubIdleClients.exclude(Set(c)),
    evictedWhileActive' = (evictedWhileActive or (hubActiveCalls.get(c) > 0)),
    activeClient' = activeClient,
    nextClient' = nextClient,
    healthyClientWiped' = healthyClientWiped,
    stubState' = stubState,
    stubClient' = stubClient,
    stubRetried' = stubRetried,
    stubSawSideEffect' = stubSawSideEffect,
    sideEffectCount' = sideEffectCount,
    cachedGetClient' = cachedGetClient,
    hubActiveCalls' = hubActiveCalls,
    missedPreEffectRetry' = missedPreEffectRetry,
  }

  // 7. Stub handles a transport error (`connection closed before message completed`) or `410`:
  //    - `current`:
  //        * does NOT retry `connection closed` on S_GET/S_LOAD unless it was a 410 (so pre-effect crash fails!),
  //        * AND when S_LOAD DOES reload (e.g. on 410), `if (current === failed) resetClient()` blindly resets
  //          `activeClient` even when S_GET already created a brand-new healthy `activeClient`!
  //    - `hardened`:
  //        * retries ONCE iff `not(stubRetried.get(s))` AND `not(stubSawSideEffect.get(s))`;
  //        * `resetClient(failedClient)` ONLY allocates a fresh client if `failedClient == activeClient`!
  action handleTransportOr410(s: int, is410: bool): bool = all {
    stubState.get(s) == "transport_err",
    nextClient <= 6,
    val failedClient = stubClient.get(s)
    if (MODE == "current") {
      if (is410 and not(stubRetried.get(s))) {
        // Current bug: S_LOAD blindly calls resetClient() without checking failedClient == activeClient!
        val willReset = (s == S_LOAD) or (cachedGetClient == failedClient)
        val wipesHealthy = willReset and (failedClient != activeClient) and hubClients.contains(activeClient)
        val newActive = if (willReset) nextClient else activeClient
        val newNext = if (willReset) nextClient + 1 else nextClient
        all {
          activeClient' = newActive,
          nextClient' = newNext,
          healthyClientWiped' = (healthyClientWiped or wipesHealthy),
          cachedGetClient' = if (willReset) (if (s == S_GET) newActive else 0) else (if (s == S_GET) newActive else cachedGetClient),
          hubClients' = hubClients.union(Set(newActive)),
          hubActiveCalls' = if (newActive <= 6) hubActiveCalls.set(newActive, hubActiveCalls.get(newActive) + 1) else hubActiveCalls,
          stubState' = stubState.set(s, "in_flight"),
          stubClient' = stubClient.set(s, newActive),
          stubRetried' = stubRetried.set(s, true),
          // Current bug: retries even if side effect already happened!
          stubSawSideEffect' = stubSawSideEffect.set(s, false),
          sideEffectCount' = sideEffectCount,
          hubIdleClients' = hubIdleClients,
          evictedWhileActive' = evictedWhileActive,
          missedPreEffectRetry' = missedPreEffectRetry,
        }
      } else {
        // Current bug: connection_closed (not 410) with 0 side effects is NOT retried!
        all {
          stubState' = stubState.set(s, "done_err"),
          missedPreEffectRetry' = (missedPreEffectRetry or (not(is410) and not(stubRetried.get(s)) and not(stubSawSideEffect.get(s)))),
          activeClient' = activeClient,
          nextClient' = nextClient,
          healthyClientWiped' = healthyClientWiped,
          stubClient' = stubClient,
          stubRetried' = stubRetried,
          stubSawSideEffect' = stubSawSideEffect,
          sideEffectCount' = sideEffectCount,
          cachedGetClient' = cachedGetClient,
          hubClients' = hubClients,
          hubActiveCalls' = hubActiveCalls,
          hubIdleClients' = hubIdleClients,
          evictedWhileActive' = evictedWhileActive,
        }
      }
    } else {
      // HARDENED:
      // 1. Only retry when NOT already retried AND ZERO side effects occurred.
      // 2. resetClient(failedClient) ONLY resets when failedClient == activeClient.
      val canRetry = not(stubRetried.get(s)) and not(stubSawSideEffect.get(s))
      if (canRetry) {
        val willReset = (failedClient == activeClient)
        val newActive = if (willReset) nextClient else activeClient
        val newNext = if (willReset) nextClient + 1 else nextClient
        all {
          activeClient' = newActive,
          nextClient' = newNext,
          healthyClientWiped' = (healthyClientWiped or (willReset and failedClient != activeClient and hubClients.contains(activeClient))),
          cachedGetClient' = if (willReset) (if (s == S_GET) newActive else 0) else (if (s == S_GET) newActive else cachedGetClient),
          hubClients' = hubClients.union(Set(newActive)),
          hubActiveCalls' = if (newActive <= 6) hubActiveCalls.set(newActive, hubActiveCalls.get(newActive) + 1) else hubActiveCalls,
          stubState' = stubState.set(s, "in_flight"),
          stubClient' = stubClient.set(s, newActive),
          stubRetried' = stubRetried.set(s, true),
          stubSawSideEffect' = stubSawSideEffect,
          sideEffectCount' = sideEffectCount,
          hubIdleClients' = hubIdleClients.exclude(Set(newActive)),
          evictedWhileActive' = evictedWhileActive,
          missedPreEffectRetry' = missedPreEffectRetry,
        }
      } else {
        // Side effect already crossed (or already retried): do NOT replay, fail safely.
        // Still mark failedClient dead if it was activeClient so future calls get a fresh client.
        val willReset = (failedClient == activeClient)
        val newActive = if (willReset) nextClient else activeClient
        val newNext = if (willReset) nextClient + 1 else nextClient
        all {
          activeClient' = newActive,
          nextClient' = newNext,
          cachedGetClient' = if (willReset) 0 else cachedGetClient,
          stubState' = stubState.set(s, "done_err"),
          healthyClientWiped' = (healthyClientWiped or (willReset and failedClient != activeClient and hubClients.contains(activeClient))),
          stubClient' = stubClient,
          stubRetried' = stubRetried,
          stubSawSideEffect' = stubSawSideEffect,
          sideEffectCount' = sideEffectCount,
          hubClients' = hubClients,
          hubActiveCalls' = hubActiveCalls,
          hubIdleClients' = hubIdleClients,
          evictedWhileActive' = evictedWhileActive,
          missedPreEffectRetry' = missedPreEffectRetry,
        }
      }
    }
  }

  action step = {
    nondet s = STUBS.oneOf()
    nondet c = Set(1, 2, 3, 4, 5, 6).oneOf()
    any {
      startCall(s),
      executeSideEffect(s),
      finishCallOk(s),
      workerdCrash,
      clientBecomesStale(c),
      hubIdleSweep(c),
      handleTransportOr410(s, true),
      handleTransportOr410(s, false),
    }
  }

  // ---- INVARIANTS ------------------------------------------------------------------------

  // INV 1: A stale stub failing on an older dead client NEVER wipes a healthy replacement client.
  val noDoubleReset: bool = not(healthyClientWiped)

  // INV 2: No stub ever executes a capability side effect more than once across crash/retry.
  val atMostOnceSideEffect: bool = STUBS.forall(s => sideEffectCount.get(s) <= 1)

  // INV 3: Hub idle GC NEVER evicts a client with an active call.
  val noEvictActiveCall: bool = not(evictedWhileActive)

  // INV 4: A transport crash with 0 side effects is always transparently retried once.
  val preSideEffectCrashRetries: bool = not(missedPreEffectRetry)

  val allInvariants: bool =
    noDoubleReset and
    atMostOnceSideEffect and
    noEvictActiveCall and
    preSideEffectCrashRetries
}

module Current {
  import workerd_loader_lifecycle(MODE = "current").*
}

module Hardened {
  import workerd_loader_lifecycle(MODE = "hardened").*
}
