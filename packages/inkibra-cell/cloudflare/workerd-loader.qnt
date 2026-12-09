// Formal Quint model of inkibra-cell's cloudflare/workerd-loader.ts (BridgeClient)
// <-> bridge.js (workerd Hub) async protocol under concurrent subagent callers.
//
// Models:
//   - Two concurrent callers (C1, C2) sharing one BridgeClient
//   - Out-of-order HTTP responses between POST /call and long-poll POST /receive
//   - Streaming Response bodies (#receive() + #streams + #early)
//   - Outgoing #outbox POST /send (Request.body / cap answers) with transient failures
//   - Transient POST /receive failures (#fail()) racing in-flight POST /call
//   - Hub eviction / workerd restart wiping server-side client state
//
// Three modes:
//   - PreFix     : before 7f367b18df (drops early results, #receive pump race, silent /send,
//                  in-flight /call vs #fail, silent empty-client recreate on Hub eviction)
//   - CurrentFix : commit 7f367b18df (fixes early results & #receive pump; Quint proves the
//                  remaining 3 protocol hangs still fire!)
//   - Hardened   : fixes all 5 races (#earlyResults, #receive pump, fail-fast on /send error,
//                  dead-client fencing on #fail(), and 410 on /receive for unknown/evicted client)

module workerd_loader {
  const MODE: str // "pre_fix" | "current" | "hardened"

  val C1 = 1
  val C2 = 2
  val CALLERS = Set(C1, C2)

  // Caller states: "init" | "posting_call" | "waiting_result" | "reading_stream" | "done_ok" | "done_err"
  var callerState: int -> str

  // BridgeClient state
  var clientDead: bool              // hardened: set true by #fail() so in-flight /call rejects on return
  var clientFailedOnce: bool        // true if #fail() has ever fired on this BridgeClient
  var callsMap: Set[int]            // call IDs registered in #calls
  var earlyResults: Set[int]        // call IDs whose result arrived before POST /call returned
  var streamsMap: Set[int]          // stream IDs registered in #streams (using callId as streamId)
  var earlyStreamEnds: Set[int]     // stream IDs whose end arrived before #receive() registered controller
  var pumping: bool                 // #pumping loop active
  var outboxPending: Set[int]       // callers with unsent Request.body / cap answer in #outbox
  var sendDropped: Set[int]         // callers whose /send failed and was swallowed by console.error

  // Hub (bridge.js) state
  var hubNextCall: int              // monotonically increasing call ID allocated by Hub (1, 2, ...)
  var hubKnownClient: bool          // true once Hub has seen this client; false after Hub eviction
  var hubEvicted: bool              // true if Hub evicted this client while calls were active
  var hubCallOf: int -> int         // caller -> allocated callId (0 if /call not accepted yet)
  // Hub execution state per caller: "none" | "needs_send" | "running" | "result_pushed" | "stream_open" | "stream_ended" | "lost"
  var hubRunState: int -> str
  var hubReturnsStream: int -> bool // whether caller's call returns a streaming Response
  var hubResultEvents: Set[int]     // queued {kind: "result", call: id} in client.events
  var hubStreamEndEvents: Set[int]  // queued {kind: "end", stream: id} in client.events
  var resultDroppedOnFloor: Set[int]// diagnostic: call IDs dropped by `if (call === undefined) return;`

  pure def active(cs: Set[int], ss: Set[int]): bool =
    cs.size() > 0 or ss.size() > 0

  action init = all {
    callerState' = Map(C1 -> "init", C2 -> "init"),
    clientDead' = false,
    clientFailedOnce' = false,
    callsMap' = Set(),
    earlyResults' = Set(),
    streamsMap' = Set(),
    earlyStreamEnds' = Set(),
    pumping' = false,
    outboxPending' = Set(),
    sendDropped' = Set(),
    hubNextCall' = 1,
    hubKnownClient' = true,
    hubEvicted' = false,
    hubCallOf' = Map(C1 -> 0, C2 -> 0),
    hubRunState' = Map(C1 -> "none", C2 -> "none"),
    hubReturnsStream' = Map(C1 -> false, C2 -> false),
    hubResultEvents' = Set(),
    hubStreamEndEvents' = Set(),
    resultDroppedOnFloor' = Set(),
  }

  // 1. Caller invokes BridgeClient.call() -> sends POST /call (optionally queueing body chunks via #send -> /send)
  action callerStartsCall(c: int, needsSend: bool, returnsStream: bool): bool = all {
    callerState.get(c) == "init",
    not(clientDead),
    callerState' = callerState.set(c, "posting_call"),
    hubReturnsStream' = hubReturnsStream.set(c, returnsStream),
    outboxPending' = if (needsSend) outboxPending.union(Set(c)) else outboxPending,
    clientDead' = clientDead,
    clientFailedOnce' = clientFailedOnce,
    callsMap' = callsMap,
    earlyResults' = earlyResults,
    streamsMap' = streamsMap,
    earlyStreamEnds' = earlyStreamEnds,
    pumping' = pumping,
    sendDropped' = sendDropped,
    hubNextCall' = hubNextCall,
    hubKnownClient' = hubKnownClient,
    hubEvicted' = hubEvicted,
    hubCallOf' = hubCallOf,
    hubRunState' = hubRunState,
    hubResultEvents' = hubResultEvents,
    hubStreamEndEvents' = hubStreamEndEvents,
    resultDroppedOnFloor' = resultDroppedOnFloor,
  }

  // 2. Hub receives POST /call:
  //    - pre_fix & current: bridge.js `this.client(body.client)` silently resurrects an evicted
  //      client (hiding the eviction from /receive so already-waiting calls hang forever!).
  //    - hardened: ONLY /load creates a client; /call on an unknown client returns 410 -> rejects!
  action hubAcceptsCall(c: int): bool = all {
    callerState.get(c) == "posting_call",
    hubCallOf.get(c) == 0,
    if (MODE == "hardened" and not(hubKnownClient)) {
      // 410 Gone from Hub -> POST /call rejects caller c without resurrecting client!
      all {
        callerState' = callerState.set(c, "done_err"),
        outboxPending' = outboxPending.exclude(Set(c)),
        clientDead' = clientDead,
        clientFailedOnce' = clientFailedOnce,
        callsMap' = callsMap,
        earlyResults' = earlyResults,
        streamsMap' = streamsMap,
        earlyStreamEnds' = earlyStreamEnds,
        pumping' = pumping,
        sendDropped' = sendDropped,
        hubNextCall' = hubNextCall,
        hubKnownClient' = hubKnownClient,
        hubEvicted' = hubEvicted,
        hubCallOf' = hubCallOf,
        hubRunState' = hubRunState,
        hubReturnsStream' = hubReturnsStream,
        hubResultEvents' = hubResultEvents,
        hubStreamEndEvents' = hubStreamEndEvents,
        resultDroppedOnFloor' = resultDroppedOnFloor,
      }
    } else {
      val id = hubNextCall
      val needs = outboxPending.contains(c) or sendDropped.contains(c)
      all {
        hubNextCall' = hubNextCall + 1,
        hubKnownClient' = true,
        hubCallOf' = hubCallOf.set(c, id),
        hubRunState' = hubRunState.set(c, if (needs) "needs_send" else "running"),
        callerState' = callerState,
        clientDead' = clientDead,
        clientFailedOnce' = clientFailedOnce,
        callsMap' = callsMap,
        earlyResults' = earlyResults,
        streamsMap' = streamsMap,
        earlyStreamEnds' = earlyStreamEnds,
        pumping' = pumping,
        outboxPending' = outboxPending,
        sendDropped' = sendDropped,
        hubEvicted' = hubEvicted,
        hubReturnsStream' = hubReturnsStream,
        hubResultEvents' = hubResultEvents,
        hubStreamEndEvents' = hubStreamEndEvents,
        resultDroppedOnFloor' = resultDroppedOnFloor,
      }
    }
  }

  // 3a. Client flushes #outbox POST /send successfully -> Hub unblocks needs_send
  action clientSendOk(c: int): bool = all {
    outboxPending.contains(c),
    outboxPending' = outboxPending.exclude(Set(c)),
    hubRunState' = if (hubRunState.get(c) == "needs_send") hubRunState.set(c, "running") else hubRunState,
    callerState' = callerState,
    clientDead' = clientDead,
    clientFailedOnce' = clientFailedOnce,
    callsMap' = callsMap,
    earlyResults' = earlyResults,
    streamsMap' = streamsMap,
    earlyStreamEnds' = earlyStreamEnds,
    pumping' = pumping,
    sendDropped' = sendDropped,
    hubNextCall' = hubNextCall,
    hubKnownClient' = hubKnownClient,
    hubEvicted' = hubEvicted,
    hubCallOf' = hubCallOf,
    hubReturnsStream' = hubReturnsStream,
    hubResultEvents' = hubResultEvents,
    hubStreamEndEvents' = hubStreamEndEvents,
    resultDroppedOnFloor' = resultDroppedOnFloor,
  }

  // 3b. Client POST /send fails transiently!
  //   - pre_fix & current: swallowed by console.error()! Hub stays in "needs_send" forever.
  //   - hardened: calls #fail(error), poisoning the client and failing active calls/streams fast.
  action clientSendFails(c: int): bool = all {
    outboxPending.contains(c),
    if (MODE == "hardened") {
      all {
        clientDead' = true,
        clientFailedOnce' = true,
        outboxPending' = Set(),
        sendDropped' = sendDropped,
        callsMap' = Set(),
        earlyResults' = Set(),
        streamsMap' = Set(),
        earlyStreamEnds' = Set(),
        pumping' = false,
        callerState' = CALLERS.mapBy(k =>
          val s = callerState.get(k)
          if (s == "waiting_result" or s == "reading_stream") "done_err" else s
        ),
        hubNextCall' = hubNextCall,
        hubKnownClient' = hubKnownClient,
        hubEvicted' = hubEvicted,
        hubCallOf' = hubCallOf,
        hubRunState' = hubRunState,
        hubReturnsStream' = hubReturnsStream,
        hubResultEvents' = hubResultEvents,
        hubStreamEndEvents' = hubStreamEndEvents,
        resultDroppedOnFloor' = resultDroppedOnFloor,
      }
    } else {
      all {
        outboxPending' = outboxPending.exclude(Set(c)),
        sendDropped' = sendDropped.union(Set(c)),
        callerState' = callerState,
        clientDead' = clientDead,
        clientFailedOnce' = clientFailedOnce,
        callsMap' = callsMap,
        earlyResults' = earlyResults,
        streamsMap' = streamsMap,
        earlyStreamEnds' = earlyStreamEnds,
        pumping' = pumping,
        hubNextCall' = hubNextCall,
        hubKnownClient' = hubKnownClient,
        hubEvicted' = hubEvicted,
        hubCallOf' = hubCallOf,
        hubRunState' = hubRunState,
        hubReturnsStream' = hubReturnsStream,
        hubResultEvents' = hubResultEvents,
        hubStreamEndEvents' = hubStreamEndEvents,
        resultDroppedOnFloor' = resultDroppedOnFloor,
      }
    }
  }

  // 4. Hub finishes run() and pushes { kind: "result", call: id } to client.events
  //    (CAN HAPPEN BEFORE POST /call's HTTP response arrives back at client!)
  action hubPushesResult(c: int): bool = all {
    hubRunState.get(c) == "running",
    val id = hubCallOf.get(c)
    val isStream = hubReturnsStream.get(c)
    all {
      hubResultEvents' = hubResultEvents.union(Set(id)),
      hubRunState' = hubRunState.set(c, if (isStream) "stream_open" else "result_pushed"),
      callerState' = callerState,
      clientDead' = clientDead,
      clientFailedOnce' = clientFailedOnce,
      callsMap' = callsMap,
      earlyResults' = earlyResults,
      streamsMap' = streamsMap,
      earlyStreamEnds' = earlyStreamEnds,
      pumping' = pumping,
      outboxPending' = outboxPending,
      sendDropped' = sendDropped,
      hubNextCall' = hubNextCall,
      hubKnownClient' = hubKnownClient,
      hubEvicted' = hubEvicted,
      hubCallOf' = hubCallOf,
      hubReturnsStream' = hubReturnsStream,
      hubStreamEndEvents' = hubStreamEndEvents,
      resultDroppedOnFloor' = resultDroppedOnFloor,
    }
  }

  // 5. Hub finishes streaming response and pushes { kind: "end", stream: id }
  action hubPushesStreamEnd(c: int): bool = all {
    hubRunState.get(c) == "stream_open",
    val id = hubCallOf.get(c)
    all {
      hubStreamEndEvents' = hubStreamEndEvents.union(Set(id)),
      hubRunState' = hubRunState.set(c, "stream_ended"),
      callerState' = callerState,
      clientDead' = clientDead,
      clientFailedOnce' = clientFailedOnce,
      callsMap' = callsMap,
      earlyResults' = earlyResults,
      streamsMap' = streamsMap,
      earlyStreamEnds' = earlyStreamEnds,
      pumping' = pumping,
      outboxPending' = outboxPending,
      sendDropped' = sendDropped,
      hubNextCall' = hubNextCall,
      hubKnownClient' = hubKnownClient,
      hubEvicted' = hubEvicted,
      hubCallOf' = hubCallOf,
      hubReturnsStream' = hubReturnsStream,
      hubResultEvents' = hubResultEvents,
      resultDroppedOnFloor' = resultDroppedOnFloor,
    }
  }

  // 6. Client receives POST /call HTTP response `{ call: id }` and runs .then()
  action clientReceivesCallResponse(c: int): bool = all {
    callerState.get(c) == "posting_call",
    hubCallOf.get(c) != 0,
    val id = hubCallOf.get(c)
    val isStream = hubReturnsStream.get(c)
    if (MODE == "hardened" and clientDead) {
      // Hardened: client already failed while POST /call was in flight -> reject immediately!
      all {
        callerState' = callerState.set(c, "done_err"),
        clientDead' = clientDead,
        clientFailedOnce' = clientFailedOnce,
        callsMap' = callsMap,
        earlyResults' = earlyResults,
        streamsMap' = streamsMap,
        earlyStreamEnds' = earlyStreamEnds,
        pumping' = pumping,
        outboxPending' = outboxPending,
        sendDropped' = sendDropped,
        hubNextCall' = hubNextCall,
        hubKnownClient' = hubKnownClient,
        hubEvicted' = hubEvicted,
        hubCallOf' = hubCallOf,
        hubRunState' = hubRunState,
        hubReturnsStream' = hubReturnsStream,
        hubResultEvents' = hubResultEvents,
        hubStreamEndEvents' = hubStreamEndEvents,
        resultDroppedOnFloor' = resultDroppedOnFloor,
      }
    } else if (MODE != "pre_fix" and earlyResults.contains(id)) {
      // Current & Hardened: result arrived early on concurrent /receive -> resolve immediately!
      val alreadyEnded = earlyStreamEnds.contains(id)
      val nextStreams = if (isStream and not(alreadyEnded)) streamsMap.union(Set(id)) else streamsMap
      all {
        earlyResults' = earlyResults.exclude(Set(id)),
        earlyStreamEnds' = earlyStreamEnds.exclude(Set(id)),
        streamsMap' = nextStreams,
        callerState' = callerState.set(c,
          if (not(isStream)) "done_ok"
          else if (alreadyEnded) "done_ok"
          else "reading_stream"
        ),
        pumping' = (pumping or active(callsMap, nextStreams)),
        clientDead' = clientDead,
        clientFailedOnce' = clientFailedOnce,
        callsMap' = callsMap,
        outboxPending' = outboxPending,
        sendDropped' = sendDropped,
        hubNextCall' = hubNextCall,
        hubKnownClient' = hubKnownClient,
        hubEvicted' = hubEvicted,
        hubCallOf' = hubCallOf,
        hubRunState' = hubRunState,
        hubReturnsStream' = hubReturnsStream,
        hubResultEvents' = hubResultEvents,
        hubStreamEndEvents' = hubStreamEndEvents,
        resultDroppedOnFloor' = resultDroppedOnFloor,
      }
    } else {
      // Normal path: register in #calls and ensure pump is started
      all {
        callsMap' = callsMap.union(Set(id)),
        callerState' = callerState.set(c, "waiting_result"),
        pumping' = true,
        clientDead' = clientDead,
        clientFailedOnce' = clientFailedOnce,
        earlyResults' = earlyResults,
        streamsMap' = streamsMap,
        earlyStreamEnds' = earlyStreamEnds,
        outboxPending' = outboxPending,
        sendDropped' = sendDropped,
        hubNextCall' = hubNextCall,
        hubKnownClient' = hubKnownClient,
        hubEvicted' = hubEvicted,
        hubCallOf' = hubCallOf,
        hubRunState' = hubRunState,
        hubReturnsStream' = hubReturnsStream,
        hubResultEvents' = hubResultEvents,
        hubStreamEndEvents' = hubStreamEndEvents,
        resultDroppedOnFloor' = resultDroppedOnFloor,
      }
    }
  }

  // 7a. Active /receive poll drains ONE queued { kind: "result", call: id } from Hub
  action clientReceiveDrainsResult(c: int): bool = all {
    pumping,
    val id = hubCallOf.get(c)
    val isStream = hubReturnsStream.get(c)
    all {
      id != 0,
      hubResultEvents.contains(id),
      if (callsMap.contains(id)) {
        val nextCalls = callsMap.exclude(Set(id))
        val alreadyEnded = earlyStreamEnds.contains(id)
        val nextStreams = if (isStream and not(alreadyEnded)) streamsMap.union(Set(id)) else streamsMap
        // In pre_fix, #receive() called #start() BEFORE #streams.set(id), so if pumping stopped
        // on nextCalls empty (modeled here: pre_fix checks active(nextCalls, streamsMap) BEFORE adding id!)
        val nextPump = if (MODE == "pre_fix") active(nextCalls, streamsMap) else active(nextCalls, nextStreams)
        all {
          hubResultEvents' = hubResultEvents.exclude(Set(id)),
          callsMap' = nextCalls,
          streamsMap' = nextStreams,
          earlyStreamEnds' = earlyStreamEnds.exclude(Set(id)),
          callerState' = callerState.set(c,
            if (not(isStream)) "done_ok"
            else if (alreadyEnded) "done_ok"
            else "reading_stream"
          ),
          pumping' = nextPump,
          clientDead' = clientDead,
          clientFailedOnce' = clientFailedOnce,
          earlyResults' = earlyResults,
          outboxPending' = outboxPending,
          sendDropped' = sendDropped,
          hubNextCall' = hubNextCall,
          hubKnownClient' = hubKnownClient,
          hubEvicted' = hubEvicted,
          hubCallOf' = hubCallOf,
          hubRunState' = hubRunState,
          hubReturnsStream' = hubReturnsStream,
          hubStreamEndEvents' = hubStreamEndEvents,
          resultDroppedOnFloor' = resultDroppedOnFloor,
        }
      } else {
        // Result arrived BEFORE POST /call registered #calls.set(id)!
        all {
          hubResultEvents' = hubResultEvents.exclude(Set(id)),
          earlyResults' = if (MODE == "pre_fix") earlyResults else earlyResults.union(Set(id)),
          resultDroppedOnFloor' = if (MODE == "pre_fix") resultDroppedOnFloor.union(Set(id)) else resultDroppedOnFloor,
          pumping' = active(callsMap, streamsMap),
          callerState' = callerState,
          clientDead' = clientDead,
          clientFailedOnce' = clientFailedOnce,
          callsMap' = callsMap,
          streamsMap' = streamsMap,
          earlyStreamEnds' = earlyStreamEnds,
          outboxPending' = outboxPending,
          sendDropped' = sendDropped,
          hubNextCall' = hubNextCall,
          hubKnownClient' = hubKnownClient,
          hubEvicted' = hubEvicted,
          hubCallOf' = hubCallOf,
          hubRunState' = hubRunState,
          hubReturnsStream' = hubReturnsStream,
          hubStreamEndEvents' = hubStreamEndEvents,
        }
      }
    }
  }

  // 7b. Active /receive poll drains ONE queued { kind: "end", stream: id } from Hub
  action clientReceiveDrainsStreamEnd(c: int): bool = all {
    pumping,
    val id = hubCallOf.get(c)
    all {
      id != 0,
      hubStreamEndEvents.contains(id),
      if (streamsMap.contains(id)) {
        val nextStreams = streamsMap.exclude(Set(id))
        all {
          hubStreamEndEvents' = hubStreamEndEvents.exclude(Set(id)),
          streamsMap' = nextStreams,
          callerState' = callerState.set(c, "done_ok"),
          pumping' = active(callsMap, nextStreams),
          clientDead' = clientDead,
          clientFailedOnce' = clientFailedOnce,
          callsMap' = callsMap,
          earlyResults' = earlyResults,
          earlyStreamEnds' = earlyStreamEnds,
          outboxPending' = outboxPending,
          sendDropped' = sendDropped,
          hubNextCall' = hubNextCall,
          hubKnownClient' = hubKnownClient,
          hubEvicted' = hubEvicted,
          hubCallOf' = hubCallOf,
          hubRunState' = hubRunState,
          hubReturnsStream' = hubReturnsStream,
          hubResultEvents' = hubResultEvents,
          resultDroppedOnFloor' = resultDroppedOnFloor,
        }
      } else {
        // Early stream end before #receive() registered stream -> buffered in #early
        all {
          hubStreamEndEvents' = hubStreamEndEvents.exclude(Set(id)),
          earlyStreamEnds' = earlyStreamEnds.union(Set(id)),
          pumping' = active(callsMap, streamsMap),
          callerState' = callerState,
          clientDead' = clientDead,
          clientFailedOnce' = clientFailedOnce,
          callsMap' = callsMap,
          earlyResults' = earlyResults,
          streamsMap' = streamsMap,
          outboxPending' = outboxPending,
          sendDropped' = sendDropped,
          hubNextCall' = hubNextCall,
          hubKnownClient' = hubKnownClient,
          hubEvicted' = hubEvicted,
          hubCallOf' = hubCallOf,
          hubRunState' = hubRunState,
          hubReturnsStream' = hubReturnsStream,
          hubResultEvents' = hubResultEvents,
          resultDroppedOnFloor' = resultDroppedOnFloor,
        }
      }
    }
  }

  // 8. Transient /receive failure -> client runs #fail(error)
  action clientReceiveFails: bool = all {
    pumping,
    clientDead' = (MODE == "hardened"),
    clientFailedOnce' = true,
    callsMap' = Set(),
    earlyResults' = Set(),
    streamsMap' = Set(),
    earlyStreamEnds' = Set(),
    outboxPending' = if (MODE == "hardened") Set() else outboxPending,
    pumping' = false,
    callerState' = CALLERS.mapBy(k =>
      val s = callerState.get(k)
      if (s == "waiting_result" or s == "reading_stream") "done_err" else s
    ),
    sendDropped' = sendDropped,
    hubNextCall' = hubNextCall,
    hubKnownClient' = hubKnownClient,
    hubEvicted' = hubEvicted,
    hubCallOf' = hubCallOf,
    hubRunState' = hubRunState,
    hubReturnsStream' = hubReturnsStream,
    hubResultEvents' = hubResultEvents,
    hubStreamEndEvents' = hubStreamEndEvents,
    resultDroppedOnFloor' = resultDroppedOnFloor,
  }

  // 9. Hub evicts this client (idle eviction or workerd restart) while calls/streams are active!
  action hubEvictsClient: bool = all {
    hubKnownClient,
    active(callsMap, streamsMap),
    hubKnownClient' = false,
    hubEvicted' = true,
    hubResultEvents' = Set(),
    hubStreamEndEvents' = Set(),
    hubRunState' = CALLERS.mapBy(k =>
      val s = hubRunState.get(k)
      if (s == "needs_send" or s == "running" or s == "stream_open") "lost" else s
    ),
    callerState' = callerState,
    clientDead' = clientDead,
    clientFailedOnce' = clientFailedOnce,
    callsMap' = callsMap,
    earlyResults' = earlyResults,
    streamsMap' = streamsMap,
    earlyStreamEnds' = earlyStreamEnds,
    pumping' = pumping,
    outboxPending' = outboxPending,
    sendDropped' = sendDropped,
    hubNextCall' = hubNextCall,
    hubCallOf' = hubCallOf,
    hubReturnsStream' = hubReturnsStream,
    resultDroppedOnFloor' = resultDroppedOnFloor,
  }

  // 10. Active /receive polls the evicted Hub!
  //   - pre_fix & current: bridge.js:210 `this.client(body.client)` silently creates a fresh
  //     empty Client and returns { events: [] } forever -> caller hangs forever!
  //   - hardened: bridge.js /receive returns 410 for unknown client -> #post throws -> #fail()!
  action clientReceivePollsEvictedHub: bool = all {
    pumping,
    not(hubKnownClient),
    if (MODE == "hardened") {
      all {
        clientDead' = true,
        clientFailedOnce' = true,
        callsMap' = Set(),
        earlyResults' = Set(),
        streamsMap' = Set(),
        earlyStreamEnds' = Set(),
        outboxPending' = Set(),
        pumping' = false,
        callerState' = CALLERS.mapBy(k =>
          val s = callerState.get(k)
          if (s == "waiting_result" or s == "reading_stream") "done_err" else s
        ),
        sendDropped' = sendDropped,
        hubNextCall' = hubNextCall,
        hubKnownClient' = hubKnownClient,
        hubEvicted' = hubEvicted,
        hubCallOf' = hubCallOf,
        hubRunState' = hubRunState,
        hubReturnsStream' = hubReturnsStream,
        hubResultEvents' = hubResultEvents,
        hubStreamEndEvents' = hubStreamEndEvents,
        resultDroppedOnFloor' = resultDroppedOnFloor,
      }
    } else {
      // Silently recreates empty client on Hub while callers stay stuck in waiting_result/reading_stream!
      all {
        hubKnownClient' = true,
        callerState' = callerState,
        clientDead' = clientDead,
        clientFailedOnce' = clientFailedOnce,
        callsMap' = callsMap,
        earlyResults' = earlyResults,
        streamsMap' = streamsMap,
        earlyStreamEnds' = earlyStreamEnds,
        pumping' = pumping,
        outboxPending' = outboxPending,
        sendDropped' = sendDropped,
        hubNextCall' = hubNextCall,
        hubEvicted' = hubEvicted,
        hubCallOf' = hubCallOf,
        hubRunState' = hubRunState,
        hubReturnsStream' = hubReturnsStream,
        hubResultEvents' = hubResultEvents,
        hubStreamEndEvents' = hubStreamEndEvents,
        resultDroppedOnFloor' = resultDroppedOnFloor,
      }
    }
  }

  action step = {
    nondet c = CALLERS.oneOf()
    any {
      callerStartsCall(c, false, false),
      callerStartsCall(c, false, true),
      callerStartsCall(c, true, false),
      hubAcceptsCall(c),
      clientSendOk(c),
      clientSendFails(c),
      hubPushesResult(c),
      hubPushesStreamEnd(c),
      clientReceivesCallResponse(c),
      clientReceiveDrainsResult(c),
      clientReceiveDrainsStreamEnd(c),
      clientReceiveFails,
      hubEvictsClient,
      clientReceivePollsEvictedHub,
    }
  }

  // ---- INVARIANTS ------------------------------------------------------------------------

  // INV 1: No caller is stuck waiting_result for a call whose result was already dropped on the floor.
  val noDroppedResultHang: bool =
    CALLERS.forall(c =>
      not(callerState.get(c) == "waiting_result" and resultDroppedOnFloor.contains(hubCallOf.get(c)))
    )

  // INV 2: No caller is stuck reading_stream while the /receive pump has stopped (no stream_end buffered).
  val noStreamPumpStall: bool =
    CALLERS.forall(c =>
      not(callerState.get(c) == "reading_stream" and not(pumping) and not(earlyStreamEnds.contains(hubCallOf.get(c))))
    )

  // INV 3: No caller is stuck waiting on a Hub run whose /send failed and was silently swallowed.
  val noSilentSendHang: bool =
    CALLERS.forall(c =>
      not(
        (callerState.get(c) == "waiting_result" or callerState.get(c) == "posting_call") and
        sendDropped.contains(c)
      )
    )

  // INV 4: Once #fail() has fired on a BridgeClient, no caller may subsequently register into #calls
  //        on that failed client (in-flight POST /call vs #fail race).
  val noPostFailOrphan: bool =
    not(clientFailedOnce and callsMap.size() > 0)

  // INV 5: If Hub evicted the client and /receive polled it, callers must NOT remain stuck waiting
  //        on a silently recreated empty Hub client whose runState is "lost".
  val noEvictedEmptyPollHang: bool =
    CALLERS.forall(c =>
      not(
        hubEvicted and
        hubKnownClient and
        hubRunState.get(c) == "lost" and
        (callerState.get(c) == "waiting_result" or callerState.get(c) == "reading_stream")
      )
    )

  val allInvariants: bool =
    noDroppedResultHang and
    noStreamPumpStall and
    noSilentSendHang and
    noPostFailOrphan and
    noEvictedEmptyPollHang
}

module PreFix {
  import workerd_loader(MODE = "pre_fix").*
}

module CurrentFix {
  import workerd_loader(MODE = "current").*
}

module Hardened {
  import workerd_loader(MODE = "hardened").*
}
