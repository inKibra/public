// The cell executor's entry. The host starts it inside the executor sandbox
// (no network, only the bundle, a scratch /tmp and an empty, read-only cell
// mount). Before any application module is imported it connects to the
// host, installs the mediated fetch and the cell runtime, then imports the
// bundle and waits warm. On assignment the host mounts the cell's directory;
// the shim opens the database through cellguard, tells the host, and the
// host unmounts the directory again before the factory runs. Application
// code only ever reaches the cell's data through ctx.sqlite (and its alarms
// through ctx.alarms).
//
// Invocations interleave at real I/O (a mediated fetch, a cell call, a timer)
// through the input gate (input-gate.ts), which stays closed to every other
// invocation while one holds a storage transaction.
//
// Spike 7: the assignment carries the deployment's bindings (`ctx.env`) and
// the ownership epoch; the cell's alarm (alarms.ts) is installed under that
// epoch before the factory runs, every committed change is reported to the
// host, and celld's core fires it as the `__alarm` invocation, which the
// input gate delivers like any other.
//
// Spike 9: as the template (`CELL_TEMPLATE=1`, template.ts) the shim
// installs the same runtime and imports the bundle, but connects to no host:
// it forks a child per executor the host asks for, and only the child goes
// on from here, connecting to its slot's host socket.
//
// env: CELL_HOST_SOCKET (the host channel), CELL_BUNDLE (the application bundle),
//      CELL_INTERLEAVE ("0": one invocation at a time, start to finish),
//      CELL_TEMPLATE ("1": the template)

import { AsyncLocalStorage } from 'node:async_hooks';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  heapSize,
  heapStats,
  profile,
  type SamplingProfileStackFrame,
} from 'bun:jsc';
import {
  openCellDatabase,
  unregisterPaged,
  RestrictedSqlite,
} from '../sqlite/restricted-sqlite';
import {
  CapabilityError,
  type CellContainer,
  type DatabaseOptions,
  installLiveValues,
  installRuntime,
  LIFECYCLE_METHODS,
  type Methods,
  fromWire,
  registry,
  type Release,
  toWire,
} from './cell';
import { Channel } from './channel';
import { InputGate, type Invocation } from './input-gate';
import {
  type Chain,
  fromBase64,
  type HostMessage,
  PROTOCOL_VERSION,
  type ProcessMessage,
  type Ticket,
  toBase64,
  type WireRequest,
  type WireResponse,
} from './protocol';
import { CellAlarms } from './alarms';
import {
  type Storage,
  type StorageDb,
  storageDefinitions,
} from '../cell/storage';
import {
  catchUp,
  create,
  DEFAULT_LIMITS,
  dueTasks,
  housekeepingStep,
  type Limits,
  position,
  type RunnerDb,
  schemaFingerprint,
  StorageError,
  type StorageGraph,
} from './storage-runner';
import { createContext } from './context';
import {
  createContainer,
  outbound,
  outboundFrame,
  type OutboundTarget,
} from './container';
import { forgetStreamed, receiveStreamed, streamedBody } from './streamed';
import { createLoader } from './loader';
import { type ResolvedObjectStore } from '../cell/object-store';
import { diagnostics, installIo, io, type IoContext } from './io';
import { cellProxy, installSockets, SocketHub } from './sockets';
import { REFUSED } from '../cell/ws-carry';
import { routeWsImports } from './ws-imports';
import {
  type Forked,
  SANDBOX_LAYOUT,
  serveForks,
  threadNames,
} from './template';

const started = performance.now();
const template = process.env.CELL_TEMPLATE === '1';
if (template)
  console.error(`template: shim started; threads ${threadNames().join(',')}`);
// The template opens no channel: its children open their own after the fork.
let channel: Channel = template
  ? (undefined as unknown as Channel)
  : await Channel.open(process.env.CELL_HOST_SOCKET ?? '/run/cell/host.sock');

// The input gate (input-gate.ts). Its own turn boundary uses the real
// setImmediate, captured before application code can replace it.
const realSetImmediate = globalThis.setImmediate;
const realSetTimeoutTop = globalThis.setTimeout;
const realSetIntervalTop = globalThis.setInterval;
const newGate = () =>
  new InputGate(process.env.CELL_INTERLEAVE !== '0', (run) => {
    realSetImmediate(run);
  });

/** Spike 10: what a cell's deliveries cost since the last report. */
type SlotCost = { cpuMs: number; allocated: number; deliveries: number };
/**
 * Spike 10: the delivery running now, for the watchdog thread: [slot, start
 * (seconds), start (milliseconds within the second), delivery serial].
 * Slot -1: none.
 */
const running = new Int32Array(new SharedArrayBuffer(16));
Atomics.store(running, 0, -1);
let deliverySerial = 0;
const meterFor = (slotId: number, cost: SlotCost) => ({
  now: () => performance.now(),
  // Spike 13: `heapUsed`, not `bun:jsc`'s heapSize(). heapSize() walks the
  // heap (0.7 ms at 300 MB) and moves only at a collection, so read twice per
  // delivery it was 38% of a soak executor's CPU and charged cells nothing;
  // heapUsed costs 0.014 ms and follows each allocation.
  heap: () => process.memoryUsage().heapUsed,
  started() {
    const at = Date.now();
    Atomics.store(running, 1, Math.floor(at / 1000));
    Atomics.store(running, 2, at % 1000);
    Atomics.store(running, 3, ++deliverySerial);
    Atomics.store(running, 0, slotId);
  },
  finished(ms: number, allocated: number) {
    Atomics.store(running, 0, -1);
    cost.cpuMs += ms;
    cost.allocated += allocated;
    cost.deliveries += 1;
  },
});

/**
 * One cell this process holds. Spike 9: a process may hold several (the
 * host's `cells_per_executor`), each in its own slot with its own
 * connection, alarm, instance and input gate; a process of one cell has
 * slot 0 unless the host names it.
 */
type Slot = {
  id: number;
  db?: { close(throwOnError?: boolean): void; run(sql: string): unknown };
  /** The database's path, while the cell is read through the pager (docs/paging.md). */
  paged?: string;
  sqlite?: RestrictedSqlite;
  /** The runtime's privileged handle on the same connection (its own `_cf_` tables; spike 12's import). */
  runtimeSql?: ReturnType<RestrictedSqlite['runtime']>;
  instance?: Methods;
  /** The release whose code the cell runs. */
  release?: Release;
  /** The cell's container, when its type declares one. */
  container?: CellContainer;
  alarms?: CellAlarms;
  /** Spike 11: what the cell loaded at runtime (`ctx.loader`), ended with the cell. */
  loader?: ReturnType<typeof createLoader>;
  /** Spike 11: the host-pooled databases and object stores its namespace grants. */
  databases?: Record<
    string,
    Omit<DatabaseOptions, 'path' | 'adapter' | 'prepare'>
  >;
  objectStores?: Record<string, ResolvedObjectStore>;
  gate: InputGate;
  revoked?: () => void;
  /** The cell's storage at the head: its housekeeping runs between calls. */
  storage?: {
    db: RunnerDb;
    definition: Storage;
    limits: Limits;
    retryAt: Map<string, number>;
  };
  /** Fenced and forgotten: nothing of it runs again. */
  dropped: boolean;
  /** Spike 10: its deliveries' cost since the last report. */
  cost: SlotCost;
};
const slots = new Map<number, Slot>();
const slotFor = (id: number | undefined): Slot => {
  const key = id ?? 0;
  let slot = slots.get(key);
  if (slot === undefined) {
    const cost: SlotCost = { cpuMs: 0, allocated: 0, deliveries: 0 };
    slot = { id: key, gate: newGate(), dropped: false, cost };
    // Spike 10: a named edge the heap snapshot shows, so the memory rule
    // can tell which objects only this cell holds (`attributeHeap`).
    Object.defineProperty(slot, `cellRoot${key}`, {
      value: {},
      enumerable: false,
    });
    slot.gate.meter = meterFor(key, cost);
    slot.gate.later = (run, ms) => {
      realSetTimeoutTop(run, ms);
    };
    slots.set(key, slot);
  }
  return slot;
};
/** Deliveries that belong to no cell (a reply to a request made outside every invocation). */
const processGate = newGate();

/** One invocation's context: its cell, its chain, where the fingerprint stood when it started, and whether it wrote. */
type InvocationState = {
  id: number;
  slot: Slot;
  chain: Chain;
  start: number | null;
  wrote: boolean;
  began: number;
  method: string;
};
const invocation = new AsyncLocalStorage<InvocationState>();
const inFlight = new Map<number, InvocationState>();
/** Every invocation's cell, by id (a reply resumes it through that cell's gate). */
const invocationSlots = new Map<number, Slot>();
/** The running invocation, or undefined once the invocation that spawned this continuation has returned. */
const activeInvocation = (): InvocationState | undefined => {
  const store = invocation.getStore();
  return store !== undefined && inFlight.has(store.id) ? store : undefined;
};
/**
 * The AsyncLocalStorage invocation identity for the input gate and storage
 * transaction ownership. Kept even after the invocation returns so outliving
 * `waitUntil` / timer / I/O continuations that still hold a transaction or
 * `blockConcurrencyWhile` lock remain deliverable and can commit cleanly.
 * Outbound RPC `chain` propagation uses `activeInvocation()` instead.
 */
const current = (): Invocation => invocation.getStore()?.id ?? null;
/**
 * The cell the running code belongs to, apart from its invocation: work an
 * invocation leaves running (ConstructCell's impulse after its alarm has
 * answered) resumes outside any invocation, as before, and still belongs
 * to its cell, so its outputs name it.
 */
const cellContext = new AsyncLocalStorage<Slot>();
const currentSlot = (): Slot | undefined => {
  const slot = invocation.getStore()?.slot ?? cellContext.getStore();
  if (slot !== undefined) return slot;
  return slots.size === 1 ? [...slots.values()][0] : undefined;
};
/** Runs `run` in `slot`'s cell context (as is, without one). */
const inCell = <T>(slot: Slot | undefined, run: () => T): T =>
  slot === undefined ? run() : cellContext.run(slot, run);
/** Gated timeouts scheduled and not yet delivered (diagnostics). */
const pendingTimers = new Set<unknown>();

/** Resumes `run` for `id` through its cell's gate; nothing runs for a dropped cell. */
/** Deliveries for a dropped cell, discarded (diagnostics). */
let discardedDeliveries = 0;
const deliverFor = (id: Invocation, run: () => void, slot?: Slot) => {
  const target = slot ?? (id === null ? undefined : invocationSlots.get(id));
  if (target?.dropped === true) {
    discardedDeliveries += 1;
    return;
  }
  (target?.gate ?? processGate).deliver(id, run);
};
// Diagnostics: SIGUSR1 dumps what the executor waits on to its log.
const onDiagnostics = () => {
  console.error(
    'executor state',
    JSON.stringify({
      cells: [...slots.values()].map((slot) => ({
        slot: slot.id,
        gate: slot.gate.snapshot(),
        stats: slot.gate.stats,
      })),
      inFlight: [...inFlight.values()].map((state) => ({
        id: state.id,
        chain: state.chain.id,
        wrote: state.wrote,
      })),
      waitingForHost: channel.pending(),
      transactions: [...slots.values()].map(
        (slot) => slot.sqlite?.inTransaction() ?? null,
      ),
      timers: pendingTimers.size,
      discardedDeliveries,
      alarms: [...slots.values()].map((slot) => slot.alarms?.state() ?? null),
      memory: (() => {
        const heap = heapStats();
        return {
          ...process.memoryUsage(),
          heapSize: heap.heapSize,
          heapCapacity: heap.heapCapacity,
          extraMemorySize: heap.extraMemorySize,
          objectCount: heap.objectCount,
        };
      })(),
      ...diagnostics(),
    }),
  );
};
// Diagnostics (spike 13): SIGUSR2 samples where the process spends its CPU
// for 60 s (JavaScriptCore's sampling profiler) and logs the top functions,
// by samples on top of the stack (self) and anywhere on it (total).
{
  const realTimeout = globalThis.setTimeout;
  let profiling = false;
  process.on('SIGUSR2', () => {
    if (profiling) return;
    profiling = true;
    const started = performance.now();
    void profile(
      () => new Promise<void>((resolve) => realTimeout(resolve, 60_000)),
    ).then((sampled) => {
      profiling = false;
      const traces = sampled.stackTraces.traces;
      const label = (f: SamplingProfileStackFrame) =>
        `${f.name || '(anonymous)'} ${(f.sourceURL ?? '?').split('/').slice(-2).join('/')}${f.line < 1e9 ? `:${f.line}` : ''}`;
      const self = new Map<string, number>();
      const total = new Map<string, number>();
      for (const trace of traces) {
        const top = trace.frames[0];
        if (top !== undefined)
          self.set(label(top), (self.get(label(top)) ?? 0) + 1);
        for (const name of new Set(trace.frames.map(label)))
          total.set(name, (total.get(name) ?? 0) + 1);
      }
      const top = (m: Map<string, number>) =>
        [...m].sort((a, b) => b[1] - a[1]).slice(0, 40);
      console.error(
        'cpu profile',
        JSON.stringify({
          ms: Math.round(performance.now() - started),
          samples: traces.length,
          self: top(self),
          total: top(total),
        }),
      );
    });
  });
}

// Diagnostics: deliveries held for long behind a transaction or a block.
{
  const since = new Map<number, number>();
  setInterval(() => {
    for (const slot of slots.values()) {
      const snapshot = slot.gate.snapshot();
      const held =
        snapshot.queued.length > 0 &&
        (snapshot.holder !== undefined || snapshot.blocker !== undefined);
      if (!held) {
        since.delete(slot.id);
        continue;
      }
      const from = since.get(slot.id) ?? Date.now();
      since.set(slot.id, from);
      if (Date.now() - from >= 5_000)
        console.error(
          `input gate (slot ${slot.id}): ${snapshot.queued.length} deliveries held ${Date.now() - from} ms`,
          JSON.stringify(snapshot),
        );
    }
  }, 5_000).unref();
}
// Diagnostics (spike 13): an invocation running past two minutes dumps the
// executor's state (what each invocation and the host still owe), at most
// every five minutes. A soak construct's alarm ran until celld's 15-minute
// deadline, twice, its gate free and nothing logged: this says what it awaited.
{
  let lastDump = 0;
  setInterval(() => {
    const now = Date.now();
    const long = [...inFlight.values()].filter(
      (state) => now - state.began >= 120_000,
    );
    if (long.length === 0 || now - lastDump < 300_000) return;
    lastDump = now;
    console.error(
      'long invocations',
      JSON.stringify(
        long.map((state) => ({
          id: state.id,
          slot: state.slot.id,
          method: state.method,
          chain: state.chain.id,
          ms: now - state.began,
          wrote: state.wrote,
        })),
      ),
    );
    onDiagnostics();
  }, 15_000).unref();
}

// Timers resume application code too: their callbacks are deliveries, in the
// context of the invocation that scheduled them.
{
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const realClearTimeout = globalThis.clearTimeout;
  const realClearInterval = globalThis.clearInterval;
  const cancelled = new WeakSet<object>();
  const gated = (
    callback: (...args: unknown[]) => void,
    args: unknown[],
    handle: () => unknown,
  ) => {
    const store = invocation.getStore();
    const slot = currentSlot();
    return () =>
      deliverFor(
        store?.id ?? null,
        () => {
          pendingTimers.delete(handle());
          const h = handle();
          if (typeof h === 'object' && h !== null && cancelled.has(h)) return;
          inCell(slot, () => {
            if (store === undefined) callback(...args);
            else invocation.run(store, () => callback(...args));
          });
        },
        slot,
      );
  };
  const timeout = (
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    let handle: unknown;
    handle = realSetTimeout(
      gated(callback, args, () => handle),
      ms,
    );
    pendingTimers.add(handle);
    return handle;
  };
  const interval = (
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    let handle: unknown;
    handle = realSetInterval(
      gated(callback, args, () => handle),
      ms,
    );
    return handle;
  };
  const clear = (real: (h: never) => void) => (handle: unknown) => {
    pendingTimers.delete(handle);
    if (typeof handle === 'object' && handle !== null) cancelled.add(handle);
    real(handle as never);
  };
  globalThis.setTimeout = Object.assign(
    timeout,
    realSetTimeout,
  ) as unknown as typeof setTimeout;
  globalThis.setInterval = Object.assign(
    interval,
    realSetInterval,
  ) as unknown as typeof setInterval;
  globalThis.clearTimeout = clear(realClearTimeout) as typeof clearTimeout;
  globalThis.clearInterval = clear(realClearInterval) as typeof clearInterval;
  try {
    Bun.sleep = ((ms: number | Date) =>
      new Promise<void>((resolve) => {
        timeout(
          () => resolve(),
          typeof ms === 'number' ? ms : ms.getTime() - Date.now(),
        );
      })) as typeof Bun.sleep;
  } catch {
    // Bun.sleep is read-only in this Bun: it bypasses the gate.
  }
}

// Spike 8: how runtime bindings (a Worker Loader's replies, socket data)
// resume application code: through the gate, in the context of the
// invocation that was waiting, as a fetch reply or a timer does.
{
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  /** An I/O context: the invocation it resumes (as before) and its cell. */
  type Context = IoContext & { slot?: Slot; state?: InvocationState };
  const here = (): Context => {
    const state = invocation.getStore();
    return { invocation: state?.id ?? null, slot: currentSlot(), state };
  };
  const resumeIn =
    <A extends unknown[]>(context: Context, callback: (...args: A) => void) =>
    (...args: A) =>
      deliverFor(
        context.invocation,
        () => {
          // The invocation may have answered already (its background waitUntil
          // work may still hold a transaction); preserve its AsyncLocalStorage
          // state so SQL and nested continuations keep its gate identity while
          // activeInvocation() still drops its expired RPC chain.
          const store =
            context.state ??
            (context.invocation === null
              ? undefined
              : inFlight.get(context.invocation));
          inCell(context.slot, () => {
            if (store === undefined) callback(...args);
            else invocation.run(store, () => callback(...args));
          });
        },
        context.slot,
      );
  installIo({
    resume: (callback) => resumeIn(here(), callback),
    current: here,
    resumeFor: (context, callback) => resumeIn(context, callback),
    setTimeout: (callback, ms) => realSetTimeout(callback, ms),
    clearTimeout: (handle) =>
      realClearTimeout(handle as ReturnType<typeof setTimeout>),
  });
}

// Workers' global APIs a bundle written for Durable Objects may use.
{
  class FixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
    constructor(expected: number | bigint) {
      const length = Number(expected);
      let seen = 0;
      super({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > length)
            controller.error(
              new TypeError(`FixedLengthStream: more than ${length} bytes`),
            );
          else controller.enqueue(chunk);
        },
        flush(controller) {
          if (seen !== length)
            controller.error(
              new TypeError(`FixedLengthStream: ${seen} of ${length} bytes`),
            );
        },
      });
    }
  }
  const workers = globalThis as { FixedLengthStream?: unknown };
  workers.FixedLengthStream ??= FixedLengthStream;
}

/**
 * The write position an output depends on (throws while a write cursor is
 * unfinished), the position its invocation started at, and whether the
 * invocation itself wrote: the owner (celld) gates a writer's output on its
 * write and a reader's on what it observed.
 */
const ticket = (slot: Slot | undefined = currentSlot()): Ticket => {
  if (slot?.sqlite === undefined) return { fingerprint: null, start: null };
  const store = activeInvocation();
  const own = store?.slot === slot ? store : undefined;
  return {
    ...slot.sqlite.outputTicket(),
    start: own?.start ?? null,
    chain: own?.chain.id ?? null,
    wrote: own === undefined ? null : own.wrote,
  };
};
/** The slot field of a message about the running code's cell. */
const slotField = (slot: Slot | undefined = currentSlot()) =>
  slot === undefined ? {} : { slot: slot.id };

/** Spike 11: the host's database socket for this process (beside its host channel). */
const DB_SOCKET = `${(process.env.CELL_HOST_SOCKET ?? '/run/cell/host.sock').replace(/\/[^/]*$/, '')}/db.sock`;

/** Bun's own `fetch`, before this process's replaces it. */
const bunFetch = globalThis.fetch;
/**
 * A cell's `fetch`: Bun's own, through this process's proxy
 * (cell/ws-carry.ts). The request and its answer stream, and the TLS is
 * this process's.
 *
 * The host is asked first, as for a request it would send itself: it
 * checks where the request goes, holds it until the cell's storage writes
 * before it are durable, records it, and answers with the headers it is
 * to carry (which output of the cell it is, from which executor and node)
 * and, where the node's operator routes the URL elsewhere, where. Then the
 * cell sends it, on a connection the host carries and gates as it does
 * any of the cell's sockets.
 *
 * `INKIBRA_CELL_FETCH=whole` on a node has the host send each request
 * itself, whole, as it did before.
 */
const STREAMED = process.env.CELL_FETCH !== 'whole';
/** The ids a request names, for the host's record (what the harness's stand-ins are sent): only a provider's `responses` call has one in its body. */
async function notedBody(request: Request): Promise<string | null> {
  if (!request.url.endsWith('/v1/responses') || request.body === null)
    return null;
  return toBase64(new Uint8Array(await request.clone().arrayBuffer()));
}
async function streamedFetch(
  request: Request,
  slot: Slot,
  init?: RequestInit,
): Promise<Response> {
  const proxy = cellProxy();
  if (proxy === undefined) throw new Error('this process has no proxy');
  const id = channel.id();
  const leave = await channel.request(
    id,
    {
      t: 'fetch',
      id,
      ...slotField(slot),
      ticket: ticket(slot),
      open: true,
      request: {
        url: request.url,
        method: request.method,
        headers: [],
        body: await notedBody(request),
      },
      t0: Date.now(),
    },
    current(),
  );
  if (leave.t !== 'fetch-result')
    throw new Error(`unexpected host reply ${leave.t}`);
  if (!leave.ok) throw fromWire(leave.error);
  let to = request.url;
  const carried = new Headers(request.headers);
  for (const [name, value] of leave.response.headers)
    if (name === 'x-cell-rewritten') to = value;
    else carried.set(name, value);
  const sending = new Request(to === request.url ? request : to, {
    ...(to === request.url
      ? {}
      : {
          method: request.method,
          body: request.body,
          redirect: request.redirect,
          signal: request.signal,
          duplex: 'half',
        }),
    headers: carried,
  } as RequestInit);
  const asked = proxy.for(slot);
  // What arrives resumes the cell through its input gate, as any event does.
  const context = io().current();
  const later = <A extends unknown[]>(callback: (...args: A) => void) =>
    io().resumeFor(context, callback);
  const response = await new Promise<Response>((resolve, reject) => {
    // (What the caller asked of the TLS, `tls: { ca }`, is Bun's to hear.)
    const tls = (init as { tls?: unknown } | undefined)?.tls;
    bunFetch(sending, {
      proxy: asked.proxy,
      ...(tls === undefined ? {} : { tls }),
    } as RequestInit).then(
      later(resolve),
      later((error: unknown) => reject(asked.why() ?? error)),
    );
  });
  // (A plain request the proxy would not send is answered by it, not failed.)
  if (response.headers.has(REFUSED))
    throw asked.why() ?? new Error(`fetch ${to}: not sent`);
  if (response.body === null) return response;
  const reader = response.body.getReader();
  // A read is delivered later, through the gate: by then the reader of
  // `body` may have cancelled it (a model's stream left once its answer
  // was whole), and a closed controller throws, which would end the process.
  let ended = false;
  const body = new ReadableStream<Uint8Array>({
    pull: (controller) =>
      new Promise<void>((resolve, reject) => {
        reader.read().then(
          later((read: Awaited<ReturnType<typeof reader.read>>) => {
            if (ended) return resolve();
            if (read.done) {
              ended = true;
              controller.close();
            } else controller.enqueue(read.value);
            resolve();
          }),
          later((error: unknown) => {
            if (ended) return resolve();
            ended = true;
            reject(error);
          }),
        );
      }),
    cancel: (reason) => {
      ended = true;
      return reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

// Mediated fetch. The executor has no network of its own: the host performs
// the request once every write before it is durable.
async function mediatedFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  // A request is used as it is: wrapping one whose body is form data in
  // another drops its content type.
  const request =
    input instanceof Request && init === undefined
      ? input
      : new Request(input, init);
  if (STREAMED && /^https?:/i.test(request.url)) {
    const slot = currentSlot();
    if (slot !== undefined) return streamedFetch(request, slot, init);
  }
  // The headers are listed before the body is read: Bun fills in a form's
  // content type (its boundary) only when the headers are looked at first.
  const sent = [...request.headers];
  const body =
    request.body === null
      ? null
      : toBase64(new Uint8Array(await request.arrayBuffer()));
  const id = channel.id();
  const reply = await channel.request(
    id,
    {
      t: 'fetch',
      id,
      ...slotField(),
      ticket: ticket(),
      request: {
        url: request.url,
        method: request.method,
        headers: sent,
        body,
      },
      t0: Date.now(),
    },
    current(),
  );
  if (reply.t !== 'fetch-result')
    throw new Error(`unexpected host reply ${reply.t}`);
  if (!reply.ok) throw fromWire(reply.error);
  const { status, headers, body: payload } = reply.response;
  const empty = status === 204 || status === 304 || request.method === 'HEAD';
  return new Response(empty ? null : fromBase64(payload), { status, headers });
}
globalThis.fetch = Object.assign(mediatedFetch, {
  preconnect: () => {},
}) as typeof fetch;

/** A call to a cell (`service` names another deployment's, spike 11). */
async function hostCall(
  target: { cell: string; key: string },
  method: string,
  args: unknown[],
  service?: string,
  deadlineMs?: number,
) {
  const id = channel.id();
  const reply = await channel.request(
    id,
    {
      t: 'call',
      id,
      ...slotField(),
      target,
      method,
      args,
      chain: activeInvocation()?.chain ?? null,
      ticket: ticket(),
      ...(service === undefined ? {} : { service }),
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
    },
    current(),
  );
  if (reply.t !== 'call-result')
    throw new Error(`unexpected host reply ${reply.t}`);
  if (!reply.ok) throw fromWire(reply.error);
  return reply.value;
}

/** The running cell's slot, or a capability error outside one. */
const cellSlot = (what: string): Slot => {
  const slot = currentSlot();
  if (slot === undefined)
    throw new CapabilityError(`${what}: only a cell can use this`);
  return slot;
};

/** A request the host carries: to another deployment's app (`service`), or to something the node provides (`node`). */
async function hostFetch(
  to: { service: string } | { node: string },
  request: Request,
): Promise<Response> {
  // The headers are listed before the body is read: Bun fills in a form's
  // content type (its boundary) only when the headers are looked at first.
  const sent = [...request.headers];
  const body =
    request.body === null
      ? null
      : toBase64(new Uint8Array(await request.arrayBuffer()));
  const id = channel.id();
  const reply = await channel.request(
    id,
    {
      t: 'fetch',
      id,
      ...slotField(),
      ticket: ticket(),
      request: {
        url: request.url,
        method: request.method,
        headers: sent,
        body,
      },
      t0: Date.now(),
      ...to,
      chain: activeInvocation()?.chain ?? null,
    },
    current(),
  );
  if (reply.t !== 'fetch-result')
    throw new Error(`unexpected host reply ${reply.t}`);
  if (!reply.ok) throw fromWire(reply.error);
  const { status, headers, body: payload } = reply.response;
  const empty = status === 204 || status === 304 || request.method === 'HEAD';
  return new Response(empty ? null : fromBase64(payload), { status, headers });
}

installRuntime({
  call: (target, method, args, options) =>
    hostCall(target, method, args, undefined, options?.deadlineMs),
  // Spike 11: another deployment's cells and app process, through the host
  // (routing, the namespace's policy, the output gate, the chain).
  serviceCall: (service, target, method, args, options) =>
    hostCall(target, method, args, service, options?.deadlineMs),
  serviceFetch: (service, request) => hostFetch({ service }, request),
  nodeFetch: (node, request) => hostFetch({ node }, request),
  // A frame for a client's WebSocket: an output of the cell, in order.
  socketSend(socket, frame) {
    const slot = cellSlot('a WebSocket');
    channel.send({
      t: 'ws-send',
      ...slotField(slot),
      socket,
      frame,
      ticket: ticket(slot),
    });
  },
  // Spike 11: a host-pooled database: the host's local socket for this
  // process, and the cell's own identity on it (the host authenticates to
  // the database itself and gates every byte the cell sends).
  databaseOptions(name) {
    const slot = cellSlot(`database ${name}`);
    const grant = slot.databases?.[name];
    if (grant === undefined)
      throw new CapabilityError(
        `database ${name}: this cell's namespace does not grant it`,
      );
    return { adapter: 'postgres', path: DB_SOCKET, prepare: false, ...grant };
  },
  objectStoreSettings(name) {
    const slot = cellSlot(`object store ${name}`);
    const settings = slot.objectStores?.[name];
    if (settings === undefined)
      throw new CapabilityError(
        `object store ${name}: this cell's namespace does not grant it`,
      );
    return settings;
  },
});

// Spike 8: `connect()` through the host (sockets.ts).
// Each socket belongs to the cell that opened it (spike 9).
const socketSlots = new Map<number, Slot>();
const sockets = new SocketHub({
  // (A forked child's channel is in its slot; it has one once it has forked.)
  get socketDir() {
    return forked === undefined
      ? (process.env.CELL_HOST_SOCKET ?? '/run/cell/host.sock').replace(
          /\/[^/]*$/,
          '',
        )
      : `${forked.slotDir}/sock`;
  },
  async request(message) {
    const id = channel.id();
    const slot =
      typeof message.sid === 'number'
        ? socketSlots.get(message.sid)
        : currentSlot();
    const reply = await channel.request(
      id,
      { ...message, id, ...slotField(slot), ticket: ticket(slot) } as never,
      current(),
    );
    if (reply.t !== 'socket-result')
      throw new Error(`unexpected host reply ${reply.t}`);
    if (
      message.t === 'socket-open' &&
      reply.ok &&
      typeof reply.sid === 'number' &&
      slot !== undefined
    )
      socketSlots.set(reply.sid, slot);
    return reply;
  },
  send(message) {
    const slot =
      typeof message.sid === 'number'
        ? socketSlots.get(message.sid)
        : undefined;
    if (message.t === 'socket-close' && typeof message.sid === 'number')
      socketSlots.delete(message.sid);
    channel.send({ ...message, ...slotField(slot) } as never);
  },
});
installSockets(sockets);

const bundle = process.env.CELL_BUNDLE;
if (bundle === undefined) throw new Error('CELL_BUNDLE is not set');
let forked: Forked | undefined;
let importMs: number;
if (template) {
  // `require` loads the bundle without starting Bun's work pool, whose
  // threads a forked child would not have (template.ts).
  routeWsImports(bundle);
  require(bundle);
  importMs = performance.now() - started;
  console.error(
    `template: bundle imported in ${importMs.toFixed(0)} ms; threads ${threadNames().join(',')}`,
  );
  forked = serveForks(SANDBOX_LAYOUT, { importMs });
  // From here on this is a child, on its own slot.
  channel = await Channel.open(`${forked.slotDir}/sock/host.sock`);
} else {
  routeWsImports(bundle);
  await import(bundle);
  importMs = performance.now() - started;
}
// Every reply resumes the invocation that sent the request, through the
// gate of the cell the request named.
channel.onReply((id, run, slot) => {
  if (slot === undefined) deliverFor(id, run);
  else {
    const owner = slots.get(slot);
    // A reply for a dropped cell resumes nothing.
    if (owner !== undefined) deliverFor(id, run, owner);
  }
});
process.on('SIGUSR1', onDiagnostics);
// Spike 10: every second, what each cell's deliveries cost (the host's
// sharing policy decides from it), and a watchdog thread that names the
// cell whose delivery has held the JavaScript thread too long (a cell
// spinning synchronously stops this thread, and with it these reports).
let reportStats: (gc?: boolean) => void = () => {};
{
  const report = (gc = false) => {
    const cells = [...slots.values()].map((slot) => {
      const row = {
        slot: slot.id,
        cpuMs: Math.round(slot.cost.cpuMs * 10) / 10,
        allocated: slot.cost.allocated,
        deliveries: slot.cost.deliveries,
        queued: slot.gate.snapshot().queued.length,
        throttled: slot.gate.throttled ?? null,
      };
      slot.cost.cpuMs = 0;
      slot.cost.allocated = 0;
      slot.cost.deliveries = 0;
      return row;
    });
    channel.send({
      t: 'stats',
      at: Date.now(),
      heap: heapSize(),
      cells,
      ...(gc ? { gc: true } : {}),
    });
  };
  reportStats = report;
  const timer = realSetIntervalTop(() => report(), 1000);
  (timer as { unref?: () => void }).unref?.();
  const stallFile = `${(process.env.CELL_HOST_SOCKET ?? `${forked?.slotDir ?? '/run/cell'}/sock/host.sock`).replace(/\/[^/]*$/, '')}/stall.json`;
  const limitMs = Number(process.env.CELL_STALL_MS ?? 3000);
  const watchdog = new Worker(
    URL.createObjectURL(
      new Blob(
        [
          `let reported = 0;
onmessage = (event) => {
  const { sab, path, limitMs } = event.data;
  const running = new Int32Array(sab);
  setInterval(() => {
    const slot = Atomics.load(running, 0);
    if (slot < 0) return;
    const serial = Atomics.load(running, 3);
    const start = Atomics.load(running, 1) * 1000 + Atomics.load(running, 2);
    const ms = Date.now() - start;
    if (ms < limitMs || serial === reported) return;
    reported = serial;
    Bun.write(path, JSON.stringify({ slot, ms, serial, at: Date.now() }));
  }, 100);
};`,
        ],
        { type: 'application/javascript' },
      ),
    ),
  );
  watchdog.postMessage({ sab: running.buffer, path: stallFile, limitMs });
  (watchdog as unknown as { unref?: () => void }).unref?.();
}
// Spike 9: an error no cell caught ends a process of one cell, as before
// (the host activates the cell again). A process holding several logs it
// and keeps running: ending it would end every other cell in it, as an
// error in one Durable Object does not end its isolate on workerd.
//
// Spike 13: a rejection nobody handled never ends the process, whatever it
// holds: workerd logs one and the object carries on. Ending a process of one
// cell for it killed the cell mid-call (a socket's `opened` rejecting on a
// refused connection, in the GCP soak's first message).
process.on('unhandledRejection', (error: unknown) => {
  console.error('unhandledRejection:', error);
});
process.on('uncaughtException', (error: unknown) => {
  console.error('uncaughtException:', error);
  if (slots.size <= 1) process.exit(1);
});
channel.send({
  t: 'ready',
  protocol: PROTOCOL_VERSION,
  pid: process.pid,
  bun: `${Bun.version}+${Bun.revision.slice(0, 9)}`,
  // A forked child's import is the template's.
  importMs,
  ...(forked === undefined
    ? {}
    : {
        forked: {
          slot: forked.slot,
          forkedMs: forked.forkedMs,
          epolls: forked.epolls,
          isolation: forked.isolation,
        },
      }),
});

channel.onMessage((message) => {
  switch (message.t) {
    case 'assign': {
      const slot = slotFor(message.slot);
      // An activation that throws says so: the host fails the start with
      // the reason instead of waiting out its deadline.
      activate(slot, message).catch((error: unknown) => {
        console.error('activate:', error);
        channel.send({
          t: 'failed',
          ...slotField(slot),
          error:
            error instanceof Error
              ? `${error.name}: ${error.message}`
              : String(error),
        });
      });
      return;
    }
    case 'revoked':
      slotFor(message.slot).revoked?.();
      return;
    case 'invoke': {
      const slot = slotFor(message.slot);
      if (slot.dropped) return;
      invocationSlots.set(message.id, slot);
      slot.gate.deliver(message.id, () => void invoke(slot, message), true);
      return;
    }
    case 'drop':
      drop(message.slot);
      return;
    case 'attribute':
      channel.send(attributeHeap());
      return;
    case 'gc':
      // Spike 10: after the host fenced a cell for memory, the heap as it
      // stands once the fenced cell's objects are collected.
      Bun.gc(true);
      reportStats(true);
      return;
    case 'throttle': {
      // Spike 10: the host's sharing policy limits one cell's share of the thread.
      const slot = slots.get(message.slot ?? 0);
      slot?.gate.throttle(message.cap ?? undefined);
      return;
    }
    case 'socket-data':
    case 'socket-end':
      sockets.receive(message);
      return;
    // A container port's response body, as it arrives.
    case 'fetch-chunk':
    case 'fetch-end':
      receiveStreamed(message);
      return;
    case 'live':
      // Spike 11: every cell reads the new values on its next call.
      installLiveValues(message.live);
      return;
    case 'ticket': {
      // Spike 11: a database session's bytes arrived at the host: the
      // cell's write position now covers every write made before them. A
      // call in flight lends its chain (celld gates on its request).
      const slot = slots.get(message.slot ?? 0);
      const running = [...inFlight.values()].filter(
        (state) => state.slot === slot,
      );
      const base = safeTicket(slot);
      // Whether the cell's running invocations wrote: if none did, the bytes
      // wait only for what they could have read (a reader's output), not
      // for a fresh proof of the position on every statement. With nothing
      // running (work after a call returned) it is not known: a writer's.
      const wrote =
        running.length === 0 ? null : running.some((state) => state.wrote);
      channel.send({
        t: 'ticket-result',
        id: message.id,
        ...slotField(slot),
        ticket: { ...base, chain: running[0]?.chain.id ?? null, wrote },
      });
      return;
    }
    default:
      return;
  }
});

/**
 * Spike 10: what each cell alone keeps alive, from a heap snapshot: the
 * objects reachable from its slot and from nothing else (the slot carries a
 * `cellRoot<slot>` edge to find it). JavaScriptCore's snapshots leave array
 * storage out of sizes, so the count of objects ranks cells, and the memory
 * rule confirms its suspect by dropping it and measuring what that frees.
 */
function attributeHeap(): Extract<ProcessMessage, { t: 'attribution' }> {
  const started = performance.now();
  // The inspector format: nodes [id, size, class, flags], edges [from, to, type, data].
  const snapshot = Bun.generateHeapSnapshot();
  const NODE = 4;
  const EDGE = 4;
  const count = snapshot.nodes.length / NODE;
  const index = new Map<number, number>();
  const size = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    index.set(Number(snapshot.nodes[i * NODE]), i);
    size[i] = Number(snapshot.nodes[i * NODE + 1]);
  }
  const out: number[][] = Array.from({ length: count }, () => []);
  const property = snapshot.edgeTypes.indexOf('Property');
  const rootName = new Map<number, number>();
  snapshot.edgeNames.forEach((name, k) => {
    const match = /^cellRoot(\d+)$/.exec(name);
    if (match !== null) rootName.set(k, Number(match[1]));
  });
  const rootOf = new Map<number, number>();
  for (let e = 0; e < snapshot.edges.length; e += EDGE) {
    const from = index.get(snapshot.edges[e] ?? -1);
    const to = index.get(snapshot.edges[e + 1] ?? -1);
    if (from === undefined || to === undefined) continue;
    out[from]?.push(to);
    const slot = rootName.get(snapshot.edges[e + 3] ?? -1);
    if (snapshot.edges[e + 2] === property && slot !== undefined)
      rootOf.set(from, slot);
  }
  // Everything reachable without passing through a cell's slot is shared.
  const seen = new Uint8Array(count);
  const start = index.get(0);
  const stack = start === undefined ? [] : [start];
  for (const i of stack) seen[i] = 1;
  while (stack.length > 0) {
    const i = stack.pop() ?? 0;
    for (const j of out[i] ?? [])
      if (seen[j] === 0 && !rootOf.has(j)) {
        seen[j] = 1;
        stack.push(j);
      }
  }
  const cells: { slot: number; objects: number; bytes: number }[] = [];
  for (const [root, slot] of rootOf) {
    let objects = 0;
    let bytes = 0;
    const work = [root];
    seen[root] = 2;
    while (work.length > 0) {
      const i = work.pop() ?? 0;
      objects += 1;
      bytes += size[i] ?? 0;
      for (const j of out[i] ?? [])
        if (seen[j] === 0 && !rootOf.has(j)) {
          seen[j] = 2;
          work.push(j);
        }
    }
    cells.push({ slot, objects, bytes });
  }
  cells.sort((a, b) => b.objects - a.objects);
  return {
    t: 'attribution',
    at: Date.now(),
    ms: performance.now() - started,
    nodes: count,
    cells: cells.slice(0, 20),
  };
}

/** Spike 9: the host fenced the cell: close its connection and forget it. */
function drop(id: number | undefined) {
  let closed = true;
  const slot = slots.get(id ?? 0);
  if (slot !== undefined) {
    slot.dropped = true;
    slots.delete(slot.id);
    for (const [invocationId, owner] of invocationSlots)
      if (owner === slot) invocationSlots.delete(invocationId);
    // Its sockets close on the host too (spike 13: they stayed open there).
    for (const [sid, owner] of socketSlots)
      if (owner === slot) {
        socketSlots.delete(sid);
        sockets.abandon(sid);
      }
    // Its invocations still awaiting (an alarm past its deadline, whose
    // cell celld reset) end with it: kept, they held the dropped instance.
    for (const [invocationId, state] of inFlight)
      if (state.slot === slot) inFlight.delete(invocationId);
    // Work of the fenced cell may hold a transaction (awaiting a fetch): it
    // rolls back, so the cell's next activation finds the database unlocked.
    try {
      if (slot.sqlite?.inTransaction() === true) slot.db?.run('ROLLBACK');
    } catch (error) {
      console.error('drop: rolling back the open transaction failed', error);
    }
    // Spike 10: the connection must really close before the host lets
    // celld stop the cell: an open one (bun:sqlite's `close()` only marks
    // it closed while statements remain) keeps readers on the WAL, so
    // celld's last checkpoint misses frames and the local snapshot it keeps
    // for the next activation goes stale. `close(true)` finalizes every
    // statement first, and throws if the connection still cannot close.
    try {
      slot.db?.close(true);
      if (slot.paged !== undefined) unregisterPaged(slot.paged);
    } catch (error) {
      closed = false;
      console.error('drop: closing the cell connection failed', error);
    }
    slot.loader?.disposeAll();
    slot.sqlite = undefined;
    slot.instance = undefined;
    slot.alarms = undefined;
    slot.loader = undefined;
  }
  channel.send({
    t: 'dropped',
    closed,
    ...(id === undefined ? {} : { slot: id }),
  });
}

async function activate(
  slot: Slot,
  message: Extract<HostMessage, { t: 'assign' }>,
) {
  const { gate } = slot;
  const definition = registry().get(message.cell);
  // The runtime's claim on the connection (spike 8): only this closure can
  // lift cellguard's `_cf_` reservation for the runtime's own tables.
  const runtimeToken = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString('hex');
  // A forked environment's never-stored cell: its tables as the checkpoint
  // has them, read while the cell's directory is still mounted.
  const seed =
    message.seed === undefined
      ? undefined
      : (JSON.parse(readFileSync(message.seed, 'utf8')) as SeedPayload);
  // celld's Queue policy, beside the guard (cloudflare/queues.ts loads it).
  process.env.CELL_POLICY_LIB ??= join(
    dirname(message.guardPath),
    'libcellpolicy.so',
  );
  const { db, state } = openCellDatabase(message.dbPath, {
    ...(typeof message.storageMiB === 'number'
      ? { maxMiB: message.storageMiB }
      : {}),
    busyTimeoutMs: 5000,
    synchronous: 'NORMAL',
    guardPath: message.guardPath,
    ...(message.vecPath === undefined ? {} : { vecPath: message.vecPath }),
    runtimeToken,
    ...(message.pages === undefined ? {} : { pages: message.pages }),
  });
  if (message.pages !== undefined) slot.paged = message.dbPath;
  // Open the WAL and -shm now: after the host unmounts the directory the
  // connection keeps these handles, and nothing can open the files again.
  db.query('SELECT count(*) FROM sqlite_master').get();
  const restricted = new RestrictedSqlite(db);
  slot.db = db;
  // Every statement application code runs: refused while another
  // invocation holds a transaction (the gate should make that impossible),
  // attributed to its invocation when it writes, and opening or closing
  // the gate's transaction hold.
  restricted.observe({
    before() {
      const holder = gate.holder();
      if (holder !== undefined && holder !== current()) {
        gate.stats.refusedStatements += 1;
        throw new Error(
          `storage used by invocation ${current()} while invocation ${holder} holds a transaction`,
        );
      }
    },
    after({ wrote, transitions }) {
      if (wrote) {
        const store = activeInvocation();
        if (store !== undefined) store.wrote = true;
        // A write outside any invocation (the start hook, an unattributed
        // timer): every invocation of the cell in flight may reveal it.
        else
          for (const state of inFlight.values())
            if (state.slot === slot) state.wrote = true;
      }
      for (const transition of transitions)
        if (transition === 'opened') gate.transactionOpened(current());
        else {
          gate.transactionClosed();
          // An alarm set inside the transaction is reported once it commits.
          slot.alarms?.transactionClosed();
        }
    },
  });
  const unmounted = new Promise<void>((resolve) => {
    slot.revoked = resolve;
  });
  channel.send({
    t: 'opened',
    ...slotField(slot),
    cell: message.cell,
    key: message.key,
    journalMode: state.journalMode,
    sqlite: state.sqliteVersion,
  });
  await unmounted;
  slot.sqlite = restricted;
  const factoryStarted = performance.now();
  if (definition === undefined)
    throw new Error(`no cell ${message.cell} in the bundle`);
  // The cell's alarms live where celld keeps a V8 cell's (alarms.ts). Their
  // writer identity is installed before the factory runs; every committed
  // change goes to celld's core, which fires them through the input gate.
  const runtime = restricted.runtime(runtimeToken);
  slot.runtimeSql = runtime;
  // The seed becomes the cell's database (its storage ledger included, so
  // the cell is at the checkpoint's storage version), in one transaction
  // through the cell's own connection: the replica captures it like any
  // write. Nothing of the application has run.
  if (seed !== undefined) importSeed(slot, seed);
  // The cell's storage (docs/cell-migrations.md), before anything of the
  // application runs.
  if (message.storage !== undefined) {
    const storageDb = runnerDb(restricted, runtime);
    const answer = (storage: StorageOutcome) =>
      channel.send({
        t: 'active',
        ...slotField(slot),
        factoryMs: performance.now() - factoryStarted,
        baseline: restricted.fingerprint(),
        storage,
      });
    if (message.storage.mode === 'catch-up') {
      // Move the cell to the head and answer; its factory runs in the
      // activation after this one.
      answer(await catchUpCell(storageDb, runtime, message.storage));
      return;
    }
    const own = definition.options.storage;
    const at = position(runtime);
    const refusal =
      own === undefined || own.version !== message.storage.head
        ? `the bundle's storage for ${message.cell} is ${own?.version ?? 'none'}; the environment's head is ${message.storage.head}`
        : at.version !== null &&
            (at.version !== own.version || at.migration !== null)
          ? `the cell is at ${at.version}${at.migration === null ? '' : ` (partway to ${at.migration.to})`}; the head is ${own.version}`
          : null;
    if (refusal !== null || own === undefined) {
      answer({
        ok: false,
        code: 'MIGRATION_REQUIRED',
        message: refusal ?? 'the cell has no storage',
      });
      return;
    }
    // A never-stored cell: its database and its version, in one transaction.
    if (at.version === null) create(storageDb, own, limitsOf(message.storage));
    slot.storage = {
      db: storageDb,
      definition: own,
      limits: limitsOf(message.storage),
      retryAt: new Map(),
    };
  }
  let alarms: CellAlarms | undefined;
  if (message.scope !== undefined && message.epoch !== undefined) {
    alarms = new CellAlarms(restricted, runtime, message.scope, (alarm) => {
      if (!slot.dropped)
        channel.send({ t: 'alarm', ...slotField(slot), alarm });
    });
    alarms.initialize(message.epoch);
    slot.alarms = alarms;
  }
  // Spike 11: the native context. Configuration only in `env` (the
  // deployment's values for this environment); the Cloudflare adapter
  // builds its bindings from them (cloudflare/bindings.ts).
  const loader = createLoader({
    fetch: mediatedFetch as typeof fetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  });
  slot.loader = loader;
  slot.databases = message.databases;
  slot.objectStores = message.objectStores;
  const release: Release = message.release ?? {
    id: 'unversioned',
    deployment: 'default',
    environment: 'development',
  };
  slot.release = release;
  // The cell's container, when its type declares one: each operation is a
  // request to the host, which holds what changes or reaches it at the gate.
  let container: CellContainer | undefined;
  if (definition.options.container !== undefined) {
    const request = async (op: string, args: Record<string, unknown> = {}) => {
      const id = channel.id();
      const reply = await channel.request(
        id,
        {
          t: 'container',
          id,
          ...slotField(slot),
          op,
          args,
          ticket: ticket(slot),
        },
        current(),
      );
      if (reply.t !== 'container-result')
        throw new Error(`unexpected host reply ${reply.t}`);
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.value;
    };
    // A container an earlier activation on this node left running is the cell's still.
    const status = (await request('status').catch((error) => {
      console.error(
        `container: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { running: false };
    })) as { running?: boolean; image?: string };
    // A request to one of its ports: the response's body streams back.
    const fetchPort = async (args: Record<string, unknown>) => {
      const id = channel.id();
      // Ready before the request leaves: its parts may follow its head at once.
      const body = streamedBody(id);
      const reply = await channel.request(
        id,
        {
          t: 'container',
          id,
          ...slotField(slot),
          op: 'fetch',
          args: { ...args, stream: true },
          ticket: ticket(slot),
        },
        current(),
      );
      if (reply.t !== 'container-result')
        throw new Error(`unexpected host reply ${reply.t}`);
      if (!reply.ok) {
        forgetStreamed(id);
        throw new Error(reply.error.message);
      }
      const response = reply.value as WireResponse & { stream?: boolean };
      if (response.stream === true) return { response, body };
      // Answered whole (a host that cannot stream it).
      forgetStreamed(id);
      return { response, body: null };
    };
    container = createContainer(
      request,
      fetchPort,
      status.running === true,
      // Cloudflare's `images` is empty under the `default` scheduling
      // policy, which is the one Cell's classes have.
      {},
    );
    slot.container = container;
  }
  const ctx = createContext({
    cell: message.cell,
    key: message.key,
    sqlite: restricted,
    alarms,
    loader,
    env: Object.freeze({ ...(message.env ?? {}) }),
    release,
    ...(container === undefined ? {} : { container }),
    block: () => gate.block(current()),
    unblock: () => gate.unblock(),
    // Spike 13: an open transaction nests a new one when it is the running
    // code's own (the input gate's holder); another holder's is waited for.
    mayNest: () => {
      const holder = gate.holder();
      return holder === undefined || holder === current();
    },
  });
  // The start hook: the host delivers no invocation before `active`.
  // The start hook runs in its cell's context: work it leaves running is the cell's.
  slot.instance = await inCell(slot, () => definition.factory(ctx));
  channel.send({
    t: 'active',
    ...slotField(slot),
    factoryMs: performance.now() - factoryStarted,
    baseline: restricted.fingerprint(),
  });
}

type StorageOutcome =
  | {
      ok: true;
      from: string;
      to: string;
      path: string[];
      migrationSteps: number;
      housekeepingSteps: number;
      ms: number;
    }
  | { ok: false; code: string; message: string };

/** The cell's connection as the storage runner uses it: the application's handle for the work, the runtime's for its ledger and transactions. */
function runnerDb(
  restricted: RestrictedSqlite,
  runtime: ReturnType<RestrictedSqlite['runtime']>,
): RunnerDb {
  const app: StorageDb = {
    exec: (sql) => void restricted.run(sql),
    query: <R>(sql: string) => {
      const statement = restricted.query<R>(sql);
      return {
        all: (...bindings) => statement.all(...bindings),
        get: (...bindings) => statement.get(...bindings) ?? null,
        run: (...bindings) => ({ changes: statement.run(...bindings).changes }),
      };
    },
  };
  return { app, ledger: runtime };
}

type StoragePlan = NonNullable<
  Extract<HostMessage, { t: 'assign' }>['storage']
>;

/** How much one housekeeping or migration step may do: the node's setting, or the runner's default. */
const limitsOf = (plan: StoragePlan): Limits =>
  plan.stepRows === undefined
    ? DEFAULT_LIMITS
    : {
        ...DEFAULT_LIMITS,
        budget: { ...DEFAULT_LIMITS.budget, rows: plan.stepRows },
      };

/**
 * Moves a cell that is behind to the head: each old version's housekeeping
 * settled and each migration run, from the storage artifacts the graph
 * names. The process's thread is yielded between steps.
 */
async function catchUpCell(
  db: RunnerDb,
  runtime: ReturnType<RestrictedSqlite['runtime']>,
  plan: StoragePlan,
): Promise<StorageOutcome> {
  const started = performance.now();
  const loaded = new Map<string, Map<string, Storage>>();
  const graph: StorageGraph = Object.fromEntries(
    Object.entries(plan.graph).map(([version, ref]) => [
      version,
      {
        from: ref.from,
        artifact: ref.hash,
        ...(ref.fingerprint === undefined || ref.fingerprint === ''
          ? {}
          : { fingerprint: ref.fingerprint }),
      },
    ]),
  );
  try {
    const moved = await catchUp(db, {
      head: plan.head,
      graph,
      limits: limitsOf(plan),
      async load(version) {
        const ref = plan.graph[version];
        if (ref === undefined || ref.artifact === '')
          throw new StorageError(
            'UNKNOWN_VERSION',
            `no storage artifact for ${version}`,
          );
        let definitions = loaded.get(ref.artifact);
        if (definitions === undefined) {
          definitions = storageDefinitions(
            (await import(ref.artifact)) as Record<string, unknown>,
          );
          loaded.set(ref.artifact, definitions);
        }
        const definition = definitions.get(version);
        if (definition === undefined)
          throw new StorageError(
            'UNKNOWN_VERSION',
            `the storage artifact for ${version} does not define it`,
          );
        return definition;
      },
      pragma: (sql) => runtime.run(sql),
      fingerprint: () =>
        schemaFingerprint((sql) => runtime.query(sql).all() as never[]),
      pause: () => new Promise((resolve) => setImmediate(resolve)),
    });
    return { ok: true, ...moved, ms: performance.now() - started };
  } catch (error) {
    return {
      ok: false,
      code: error instanceof StorageError ? error.code : 'MIGRATION_FAILED',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

// The head's housekeeping, between calls: one step of one due task per cell
// per tick, only while nothing of the cell holds a transaction. A step is one
// short transaction of the runtime's, so no call sees it half done.
setInterval(() => {
  const now = Date.now();
  for (const slot of slots.values()) {
    const storage = slot.storage;
    if (storage === undefined || slot.dropped || slot.sqlite === undefined)
      continue;
    const gate = slot.gate.snapshot();
    if (
      gate.holder !== undefined ||
      gate.blocker !== undefined ||
      slot.sqlite.inTransaction()
    )
      continue;
    const task = dueTasks(storage.db, storage.definition, now).find(
      (due) => (storage.retryAt.get(due.name) ?? 0) <= now,
    );
    if (task === undefined) continue;
    try {
      housekeepingStep(storage.db, task, storage.limits);
    } catch (error) {
      // It does not stop the cell serving; it will stop its next migration,
      // so it is recorded where the node and the census can see it.
      const text = (
        error instanceof Error ? error.message : String(error)
      ).slice(0, 500);
      storage.retryAt.set(task.name, now + 60_000);
      try {
        slot.runtimeSql
          ?.query(
            'INSERT INTO _cf_cell_tasks (name, failure) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET failure = ?2',
          )
          .run(task.name, text);
      } catch {}
      console.error(
        `housekeeping ${task.name} (${storage.definition.version}): ${text}`,
      );
    }
  }
}, 250);

const safeTicket = (slot?: Slot): Ticket => {
  try {
    return ticket(slot);
  } catch {
    return { fingerprint: null, start: null };
  }
};

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === 'object' && value !== null && Symbol.asyncIterator in value;

/** The runtime's own method: the input gate's counters (it reads and writes nothing). */
const GATE_METHOD = '__gate';
/** The runtime's alarm firing: celld's core invokes it when the cell's alarm is due. */
const ALARM_METHOD = '__alarm';
/** Spike 11: a release landed; the host invokes it on each `onDeploy` key. */
const DEPLOY_METHOD = '__deploy';
/** From the app process that holds a client's WebSocket: a frame, and its close. */
const SOCKET_MESSAGE_METHOD = '__ws_message';
const SOCKET_CLOSE_METHOD = '__ws_close';

/** Runs the cell's handler for a WebSocket event; `{ known: false }` when the cell has none (the holder closes the socket). */
async function socketEvent(
  instance: Record<string, unknown> | undefined,
  handler: 'webSocketMessage' | 'webSocketClose',
  args: unknown[],
): Promise<{ known: boolean }> {
  const handle = instance?.[handler];
  if (typeof handle !== 'function') return { known: false };
  const answer: unknown = await handle.apply(instance, args);
  return { known: answer !== false };
}
/** The runtime's: where the cell's storage is (`cell migrations run` wakes a cell with it; waking brought it to the head). */
const STORAGE_METHOD = '__storage';
/** `cell retire`: the cell drops its alarms before its retirement is recorded. */
const RETIRE_METHOD = '__retire';
/** The node's egress proxy: a request the cell's container made that one of its intercepts took. */
const CONTAINER_OUTBOUND_METHOD = '__container_outbound';
/** A frame the container sent on a WebSocket an intercept bridged. */
const CONTAINER_OUTBOUND_WS_METHOD = '__container_outbound_ws';

/** Whether `error` is SQLite's I/O error from a cell that is read through the pager. */
function pageNotFetched(slot: { paged?: string }, error: unknown): boolean {
  return (
    slot.paged !== undefined &&
    error instanceof Error &&
    'code' in error &&
    String(error.code).startsWith('SQLITE_IOERR')
  );
}

/** One checkpointed table, as the node read it (a blob is `{ $blob: base64 }`). */
type ImportTable = {
  name: string;
  sql: string;
  columns: string[];
  rows: unknown[][];
  virtual?: boolean;
};
type ImportValue = string | number | null | Uint8Array;

const importValue = (value: unknown): ImportValue => {
  if (value === null || typeof value === 'string' || typeof value === 'number')
    return value;
  if (
    typeof value === 'object' &&
    '$blob' in value &&
    typeof value.$blob === 'string'
  )
    return new Uint8Array(Buffer.from(value.$blob, 'base64'));
  throw new Error(
    `import: a value that is not a SQLite value: ${JSON.stringify(value).slice(0, 80)}`,
  );
};

/**
 * Fills a never-stored cell from its seed, in one transaction through the
 * cell's own connection, so the replica captures it like any write: each
 * table created from the copy's DDL and filled from the copy, and the
 * copy's indexes and triggers made.
 */
type SeedPayload = {
  tables: ImportTable[];
  indexes: string[];
  triggers?: string[];
  /** `cell restore`: everything the cell holds gives way to the copy. */
  replace?: boolean;
};

function importSeed(slot: Slot, payload: SeedPayload) {
  const sql = slot.runtimeSql;
  if (sql === undefined) throw new Error('import: the cell has no database');
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  let rows = 0;
  sql.run('BEGIN IMMEDIATE');
  try {
    if (payload.replace === true) {
      // The cell's own tables go, the application's and its storage ledger
      // with them (celld's alarm and wake rows are the cell's identity
      // here, and stay). A virtual table takes its shadow tables with it,
      // so those are dropped first. Foreign keys are checked at the commit.
      sql.run('PRAGMA defer_foreign_keys = ON');
      const existing = sql
        .query<{ name: string; sql: string | null }>(
          "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('_cf_ALARM', '_cf_WAKE') AND name NOT LIKE '\\_litestream\\_%' ESCAPE '\\'",
        )
        .all();
      const virtual = (table: { sql: string | null }) =>
        /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(table.sql ?? '');
      for (const table of [
        ...existing.filter(virtual),
        ...existing.filter((t) => !virtual(t)),
      ])
        sql.run(`DROP TABLE IF EXISTS ${quote(table.name)}`);
    }
    // A virtual table (FTS5) is filled through itself (rowid included),
    // which rebuilds its index; the node leaves its shadow tables out.
    for (const table of payload.tables) {
      const exists =
        sql
          .query<{ n: number }>(
            "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name = ?1",
          )
          .get(table.name)?.n ?? 0;
      if (exists > 0) sql.run(`DELETE FROM ${quote(table.name)}`);
      else sql.run(table.sql);
      const insert = sql.query(
        `INSERT INTO ${quote(table.name)} (${table.columns.map(quote).join(', ')}) VALUES (${table.columns.map((_, i) => `?${i + 1}`).join(', ')})`,
      );
      for (const row of table.rows) {
        insert.run(...row.map(importValue));
        rows += 1;
      }
    }
    for (const index of payload.indexes)
      sql.run(
        index.replace(
          /^CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/i,
          (m) => `${m}IF NOT EXISTS `,
        ),
      );
    for (const trigger of payload.triggers ?? [])
      sql.run(
        trigger.replace(
          /^CREATE (TEMP |TEMPORARY )?TRIGGER (?!IF NOT EXISTS)/i,
          (m) => `${m}IF NOT EXISTS `,
        ),
      );
    sql.run('COMMIT');
  } catch (error) {
    sql.run('ROLLBACK');
    throw error;
  }
  return { tables: payload.tables.length, rows };
}

/** `__deploy`: runs `onDeploy` once per release (recorded in the cell's own database). */
async function deploy(
  slot: Slot,
  release: Release,
): Promise<{ ran: boolean; previous: string | null }> {
  const { alarms, instance } = slot;
  if (alarms === undefined)
    throw new Error('this cell runs without alarms (no ownership epoch)');
  // The release's own `onDeploy` is what runs for it. A cell still on
  // another release's code (it moves to the head a moment after the head
  // changes) says so, and the node asks again once it has moved.
  if (
    slot.release !== undefined &&
    slot.release.id !== 'unversioned' &&
    slot.release.id !== release.id
  )
    throw new Error(
      `RELEASE_NOT_HERE: the cell runs release ${slot.release.id}, not ${release.id}`,
    );
  const previous = alarms.deployedRelease();
  if (previous === release.id) return { ran: false, previous };
  const handler = instance?.onDeploy as
    ((info: unknown) => unknown) | undefined;
  if (handler !== undefined)
    await handler.call(instance, { release, previous });
  alarms.recordDeploy(release.id);
  return { ran: true, previous };
}

async function invoke(
  slot: Slot,
  message: Extract<HostMessage, { t: 'invoke' }>,
) {
  const { gate, sqlite, instance, alarms } = slot;
  const state: InvocationState = {
    id: message.id,
    slot,
    chain: message.chain,
    start: sqlite === undefined ? null : sqlite.fingerprint(),
    wrote: false,
    began: Date.now(),
    method: message.method,
  };
  inFlight.set(message.id, state);
  gate.started(message.id);
  await inCell(slot, () =>
    invocation.run(state, async () => {
      try {
        const handler = instance?.alarm as
          ((...args: unknown[]) => unknown) | undefined;
        // Lifecycle handlers are the runtime's to call, never RPC methods.
        if ((LIFECYCLE_METHODS as readonly string[]).includes(message.method))
          throw new CapabilityError(
            `${message.method} is a lifecycle handler, not a method`,
          );
        const method =
          message.method === GATE_METHOD
            ? () => ({ ...gate.stats, interleave: gate.interleave })
            : message.method === ALARM_METHOD
              ? () => {
                  if (alarms === undefined)
                    throw new Error('this cell runs without alarms');
                  return alarms.fire(
                    Number(message.args[0]),
                    handler?.bind(instance),
                  );
                }
              : message.method === DEPLOY_METHOD
                ? () => deploy(slot, message.args[0] as Release)
                : message.method === RETIRE_METHOD
                  ? () => {
                      const dropped = alarms?.list().length ?? 0;
                      alarms?.clear();
                      return { alarmsDropped: dropped };
                    }
                  : message.method === STORAGE_METHOD
                    ? () =>
                        slot.runtimeSql === undefined
                          ? { version: null }
                          : position(slot.runtimeSql)
                    : message.method === SOCKET_MESSAGE_METHOD
                      ? () =>
                          socketEvent(
                            instance,
                            'webSocketMessage',
                            message.args,
                          )
                      : message.method === SOCKET_CLOSE_METHOD
                        ? () =>
                            socketEvent(
                              instance,
                              'webSocketClose',
                              message.args,
                            )
                        : message.method === CONTAINER_OUTBOUND_METHOD
                          ? () =>
                              outbound(
                                slot.container,
                                message.args[0] as OutboundTarget,
                                message.args[1] as WireRequest,
                                message.args[2] as string | null | undefined,
                              )
                          : message.method === CONTAINER_OUTBOUND_WS_METHOD
                            ? () =>
                                outboundFrame(
                                  message.args[0] as string,
                                  message.args[1] as {
                                    kind: string;
                                    data?: string;
                                    code?: number;
                                    reason?: string;
                                  },
                                )
                            : instance?.[message.method];
        if (method === undefined)
          throw new Error(`no method ${message.method}`);
        const value: unknown = await (
          method as (...args: unknown[]) => unknown
        )(...message.args);
        if (isAsyncIterable(value)) {
          let seq = 0;
          for await (const data of value)
            channel.send({
              t: 'frame',
              id: message.id,
              ...slotField(slot),
              seq: seq++,
              data,
              ticket: ticket(slot),
            });
          channel.send({
            t: 'result',
            id: message.id,
            ...slotField(slot),
            ok: true,
            value: null,
            ticket: ticket(slot),
          });
        } else {
          channel.send({
            t: 'result',
            id: message.id,
            ...slotField(slot),
            ok: true,
            value,
            ticket: ticket(slot),
          });
        }
      } catch (error) {
        channel.send({
          t: 'result',
          id: message.id,
          ...slotField(slot),
          ok: false,
          // A read that failed for a page the node could not fetch (a cell
          // being paged in, docs/paging.md) is no fault of the cell's code:
          // the caller is told to try again.
          error: pageNotFetched(slot, error)
            ? {
                code: 'UNAVAILABLE',
                message:
                  'a page of the cell could not be fetched from the bucket; try again',
              }
            : toWire(error),
          ticket: safeTicket(slot),
        });
      } finally {
        // Work the invocation started may still hold its transaction after it
        // answered (a Durable Object's waitUntil work: ConstructCell settles
        // an admission after its ingest answered). It keeps the gate until it
        // commits or rolls back, as it would on a Durable Object. Spike 6
        // rolled such a transaction back here, under the work that owned it.
        // (A dropped cell's connection is closed: nothing to count.)
        if (
          !slot.dropped &&
          gate.holder() === message.id &&
          sqlite?.inTransaction() === true
        )
          gate.stats.transactionsOutlivingInvocation += 1;
      }
    }),
  );
  inFlight.delete(message.id);
  gate.finished(message.id);
}
