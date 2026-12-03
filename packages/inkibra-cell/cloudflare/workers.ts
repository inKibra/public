// Durable Objects as an adapter over the native Cell API (spike 11; spike 8
// built them into the runtime). A Workers Durable Object class runs
// unchanged as a native cell:
//
// - `durableObjectCell(id, create)` is a native `cell()`. Its factory builds
//   the class's `env` from the cell's configuration (bindings.ts) and its
//   `DurableObjectState` over the native context, and constructs the class.
//   Its `fetch` method carries a Request in and a Response out (as wire
//   values: the Cell protocol is JSON). Its native `alarm` handler hands the
//   `durable-object` alarm's firings to the class's `alarm()`.
// - `DurableObjectState`: `id`, `storage` (storage.ts: `ctx.sqlite`,
//   `ctx.transaction`, the named alarm, a key-value table),
//   `blockConcurrencyWhile`, `waitUntil`, `abort`. WebSocket hibernation is
//   not provided.
// - `durableObjectNamespace(cell, prefix)`: a `DurableObjectNamespace`
//   binding whose objects are cells. A Durable Object name maps to a cell
//   key by a prefix (`construct/<id>` is `constructcell:<id>`), so the ids a
//   class compares (`env.NS.idFromName(name).equals(state.id)`) agree with
//   the cell it runs in. `get(id).fetch(request)` is a native cell handle's
//   call: routed, forwarded and redispatched by celld like any other.

import {
  type AlarmInfo,
  cell,
  type CellContext,
  type CellDefinition,
  type CellOptions,
  type Release,
  type SocketFrame,
  CapabilityError,
  handleOver,
  registry,
  resources,
  runtimeCall,
} from '../cell/cell';
import {
  fromBase64,
  toBase64,
  type WireRequest,
  type WireResponse,
} from '../executor/protocol';
import {
  DESCRIBE_FETCHER,
  type OutboundTarget,
  RESOLVE_FETCHER,
} from '../executor/container';
import { createBindings } from './bindings';
import { workersContainer } from './containers';
import { ObjectAborted, RpcTarget, rpcStub } from './rpc';
import { localCall, remoteCall, RpcReceiver } from './rpc-carriers';
import {
  BODY_HANDLE_HEADER,
  pulledHeaders,
  BODY_STREAM_REQUEST_HEADER,
  IncomingBodies,
  outgoingBody,
  pulledBody,
  REQUEST_BODY_HEADER,
  StreamedBodies,
} from './streamed-body';
import {
  ACCEPTED_HEADER,
  ACCEPTED_LISTENING,
  acceptedResponse,
  CellSockets,
  type CellWebSocket,
  expectSocket,
  installWorkersGlobals,
  localSockets,
  newSocketHandle,
  SOCKET_HEADER,
  type WebSocketRequestResponsePair,
} from './websockets';

// A Workers bundle's globals (`WebSocketPair`, a Response that keeps its `webSocket`).
installWorkersGlobals();
const socketHandlers = (object: {
  webSocketMessage?(ws: CellWebSocket, message: string | ArrayBuffer): unknown;
  webSocketClose?(
    ws: CellWebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): unknown;
}) => object;
import {
  DURABLE_OBJECT_ALARM,
  durableObjectStorage,
  type DurableObjectStorageLike,
} from './storage';

/**
 * A Durable Object id, as on Workers: 64 hex digits. Its first 16 name its
 * namespace (so `idFromString` refuses another namespace's id, as Workers
 * does); the rest are the hash of its name, or random for `newUniqueId`
 * (the top bit of the first of them says which).
 */
export class DurableObjectId {
  readonly #hex: string;
  /** The name it was made from; undefined for `newUniqueId` and `idFromString` ids. */
  readonly name: string | undefined;
  constructor(
    readonly namespace: string,
    name: string | undefined,
    hex?: string,
  ) {
    this.name = name;
    if (hex !== undefined) {
      this.#hex = hex;
      return;
    }
    const body =
      name === undefined
        ? crypto.getRandomValues(new Uint8Array(24))
        : new Uint8Array(
            new Bun.CryptoHasher('sha256')
              .update(`${namespace}\u0000${name}`)
              .digest()
              .subarray(0, 24),
          );
    body[0] = name === undefined ? body[0]! | 0x80 : body[0]! & 0x7f;
    this.#hex = `${namespaceTag(namespace)}${Buffer.from(body).toString('hex')}`;
  }
  /** Made by `newUniqueId`: its cell is keyed by the id itself. */
  get unique(): boolean {
    return Number.parseInt(this.#hex.slice(16, 18), 16) >= 0x80;
  }
  toString(): string {
    return this.#hex;
  }
  equals(other: { toString(): string }): boolean {
    return other.toString() === this.#hex;
  }
}

const namespaceTag = (namespace: string): string =>
  new Bun.CryptoHasher('sha256')
    .update(`namespace\u0000${namespace}`)
    .digest('hex')
    .slice(0, 16);

/** The cell key of an object made by `newUniqueId` (no name can have it: such names are encoded). */
const UNIQUE = 'u.';
const uniqueKey = (id: DurableObjectId): string =>
  `${UNIQUE}${id.toString().slice(16)}`;

// A Durable Object's name is any string (`workflow/account-sweep`); a
// cell's key is letters, digits, `_`, `-` and `.`. A name that is already
// a key is its own key; any other is carried in base64url after `b.`, and
// comes back as it was (`state.id.name`, `idFromName(name).equals(state.id)`).
// A unique id's object is keyed `u.` and its id's digits.
const PLAIN = /^[A-Za-z0-9_.-]+$/;
const ENCODED = 'b.';
const MAX_KEY = 160;
/** The cell key of the object named `name`. */
export function objectKey(name: string): string {
  const key =
    PLAIN.test(name) && !name.startsWith(ENCODED) && !name.startsWith(UNIQUE)
      ? name
      : `${ENCODED}${Buffer.from(name).toString('base64url')}`;
  if (key.length > MAX_KEY)
    throw new CapabilityError(
      `a Durable Object name this long (${name.length} characters) has no cell key: at most ${MAX_KEY} characters, or about ${Math.floor(((MAX_KEY - 2) * 3) / 4)} bytes of a name with other characters than letters, digits, _ - .`,
    );
  return key;
}
/** The object's name, from its cell's key. */
export function objectName(key: string): string {
  return key.startsWith(ENCODED)
    ? Buffer.from(key.slice(ENCODED.length), 'base64url').toString()
    : key;
}

/**
 * `service`: the objects are another deployment's cells, reached through
 * that `service()`. `deadlineMs`: how long a call through this binding may
 * take (the platform's default is 10 s; a Durable Object on Workers has no
 * such limit, so a binding whose objects work for longer says so).
 */
export type DurableObjectNamespaceSpec = {
  cell: string;
  prefix: string;
  service?: string;
  deadlineMs?: number;
};

export const toWireRequest = async (
  request: Request,
): Promise<WireRequest> => ({
  url: request.url,
  method: request.method,
  headers: [...request.headers],
  body:
    request.body === null ||
    request.method === 'GET' ||
    request.method === 'HEAD'
      ? null
      : toBase64(new Uint8Array(await request.arrayBuffer())),
});

export const fromWireRequest = (wire: WireRequest): Request =>
  new Request(wire.url, {
    method: wire.method,
    headers: wire.headers,
    body: wire.body === null ? null : fromBase64(wire.body),
  });

export const toWireResponse = async (
  response: Response,
): Promise<WireResponse> => ({
  status: response.status,
  headers: [...response.headers],
  body: toBase64(new Uint8Array(await response.arrayBuffer())),
});

export const fromWireResponse = (wire: WireResponse): Response => {
  const empty =
    wire.status === 101 ||
    wire.status === 204 ||
    wire.status === 205 ||
    wire.status === 304;
  return new Response(empty ? null : fromBase64(wire.body), {
    status: wire.status,
    headers: wire.headers,
  });
};

/** `DurableObjectNamespace` over cells: names map to keys by `prefix`. */
const LOCAL_OBJECTS = Symbol.for('inkibra-cell.local-objects');
/** The Durable Objects this process is, by cell and key: their own fetch. */
const localObjects = (): Map<
  string,
  (request: Request) => Promise<Response>
> => {
  const scope = globalThis as {
    [LOCAL_OBJECTS]?: Map<string, (request: Request) => Promise<Response>>;
  };
  scope[LOCAL_OBJECTS] ??= new Map();
  return scope[LOCAL_OBJECTS];
};
const localKey = (cell: string, key: string) => `${cell}\u0000${key}`;

export function durableObjectNamespace(spec: DurableObjectNamespaceSpec) {
  const call = (
    target: { cell: string; key: string },
    method: string,
    args: unknown[],
  ): Promise<unknown> => {
    const options =
      spec.deadlineMs === undefined
        ? undefined
        : { deadlineMs: spec.deadlineMs };
    if (spec.service === undefined)
      return runtimeCall(target, method, args, options);
    // A class another Worker hosts (`script_name` on Workers): that deployment's cell.
    const other = resources().services.get(spec.service);
    if (other === undefined)
      throw new CapabilityError(
        `${spec.cell}: no service(${JSON.stringify(spec.service)}) is declared`,
      );
    return other.call(target, method, args, options);
  };
  const keyOf = async (id: DurableObjectId): Promise<string> => {
    if (!(id instanceof DurableObjectId) || id.namespace !== spec.cell)
      throw new TypeError(`not an id of the ${spec.cell} namespace`);
    if (id.unique) return uniqueKey(id);
    // An id from `idFromString`: its name is the namespace's directory's.
    const name =
      id.name ??
      ((await call({ cell: DURABLE_OBJECT_IDS, key: spec.cell }, 'lookup', [
        id.toString(),
      ])) as string | null);
    if (name === null)
      throw new Error(
        `${spec.cell}: no object of this namespace has the id ${id.toString()} (Cell knows a named object's id once the object has run)`,
      );
    if (!name.startsWith(spec.prefix))
      throw new CapabilityError(
        `${spec.cell}: object names must start with ${JSON.stringify(spec.prefix)}`,
      );
    return objectKey(name.slice(spec.prefix.length));
  };
  const stub = (id: DurableObjectId) => {
    // A native cell handle (the object's cell), carrying `fetch`.
    const send = async (method: string, args: unknown[]): Promise<unknown> =>
      call({ cell: spec.cell, key: await keyOf(id) }, method, args);
    const handle = handleOver<{
      fetch(request: WireRequest): Promise<WireResponse>;
    }>(send);
    const fetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const request = new Request(input, init);
      // The object this cell is: answered here (see durableObjectCell).
      if (spec.service === undefined) {
        const local = localObjects().get(localKey(spec.cell, await keyOf(id)));
        if (local !== undefined) return local(request);
      }
      // A client's WebSocket upgrade, forwarded to the object: this
      // process holds the client's connection under a handle.
      const socket =
        request.headers.get('upgrade')?.toLowerCase() === 'websocket'
          ? newSocketHandle()
          : undefined;
      // A body still being sent goes to the object as it is read (streamed-body.ts).
      const outgoing =
        request.body === null ||
        request.method === 'GET' ||
        request.method === 'HEAD'
          ? undefined
          : await outgoingBody(request.body);
      const wire: WireRequest = {
        url: request.url,
        method: request.method,
        headers: [...request.headers],
        body:
          outgoing === undefined
            ? null
            : outgoing.type === 'whole'
              ? toBase64(outgoing.bytes)
              : null,
      };
      if (outgoing?.type === 'streaming')
        wire.headers.push([REQUEST_BODY_HEADER, outgoing.handle]);
      if (socket !== undefined) {
        wire.headers.push([SOCKET_HEADER, socket]);
        expectSocket(socket);
      }
      // This caller pulls a body the object is still writing (streamed-body.ts).
      wire.headers.push([BODY_STREAM_REQUEST_HEADER, '1']);
      // Beside the fetch: the object may answer before it has read the
      // whole body, and the rest is still sent as the caller writes it.
      if (outgoing?.type === 'streaming')
        void outgoing.send((method, args) => send(method, args));
      // The request's signal, passed through (`request_signal_passthrough`):
      // its abort fails this fetch and aborts the object's request.signal.
      const signal = request.signal;
      if (signal.aborted) throw signal.reason;
      const signalId = crypto.randomUUID();
      wire.headers.push([REQUEST_SIGNAL_HEADER, signalId]);
      const onAbort = () =>
        void send('abortRequest', [signalId]).catch(() => {});
      signal.addEventListener('abort', onAbort, { once: true });
      let answer: WireResponse;
      try {
        answer = await Promise.race([
          handle.fetch(wire),
          new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          }),
        ]);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
      const accepted = answer.headers.find(
        ([name]) => name.toLowerCase() === ACCEPTED_HEADER,
      );
      if (socket !== undefined && accepted !== undefined)
        return acceptedResponse(
          {
            handle: socket,
            call: send,
            listening: accepted[1] === ACCEPTED_LISTENING,
          },
          answer.headers.filter(
            ([name]) => name.toLowerCase() !== ACCEPTED_HEADER,
          ),
        );
      const body = answer.headers.find(
        ([name]) => name.toLowerCase() === BODY_HANDLE_HEADER,
      )?.[1];
      if (body === undefined) return fromWireResponse(answer);
      // The object is still writing the body: it is pulled as it is read.
      return new Response(
        pulledBody(fromBase64(answer.body), body, (method, args) =>
          send(method, args),
        ),
        {
          status: answer.status,
          headers: pulledHeaders(answer.headers),
        },
      );
    };
    // Every other member is an RPC method of the object's class (rpc.ts).
    // (A Durable Object stub has no disposer on Workers.)
    const state: { broken?: unknown } = {};
    return rpcStub(
      (name, args) => remoteCall(send, 'rpc', [], name, args, state),
      { id, name: id.name, fetch },
      undefined,
    );
  };
  return {
    [NAMESPACE_SPEC]: spec,
    idFromName: (name: string) => new DurableObjectId(spec.cell, name),
    idFromString: (hex: string): DurableObjectId => {
      if (!/^[0-9a-f]{64}$/.test(hex))
        throw new TypeError(
          'Invalid Durable Object ID. Durable Object IDs must be 64 hex digits.',
        );
      if (hex.slice(0, 16) !== namespaceTag(spec.cell))
        throw new TypeError(
          'Invalid Durable Object ID. The ID does not match this Durable Object class.',
        );
      return new DurableObjectId(spec.cell, undefined, hex);
    },
    newUniqueId: (_options?: { jurisdiction?: string }): DurableObjectId =>
      new DurableObjectId(spec.cell, undefined),
    get: (id: DurableObjectId) => stub(id),
    getByName: (name: string) => stub(new DurableObjectId(spec.cell, name)),
    jurisdiction() {
      return this;
    },
  };
}

export type DurableObjectNamespaceBinding = ReturnType<
  typeof durableObjectNamespace
>;

/**
 * The directory of a deployment's Durable Object ids (one cell per
 * namespace): each named object records its id when it runs, so
 * `idFromString(id.toString())` reaches it again, as on Workers.
 */
export const DURABLE_OBJECT_IDS = 'durable-object-ids';
export function durableObjectIdsCell(options: Omit<CellOptions, 'id'> = {}) {
  return cell<{
    register(hex: string, name: string): void;
    lookup(hex: string): string | null;
  }>(
    (ctx) => {
      ctx.sqlite.run(
        'CREATE TABLE IF NOT EXISTS durable_object_ids (id TEXT PRIMARY KEY, name TEXT NOT NULL) WITHOUT ROWID',
      );
      return {
        register(hex, name) {
          ctx.sqlite
            .query(
              'INSERT INTO durable_object_ids (id, name) VALUES (?1, ?2) ON CONFLICT (id) DO NOTHING',
            )
            .run(hex, name);
        },
        lookup: (hex) =>
          ctx.sqlite
            .query<{ name: string }>(
              'SELECT name FROM durable_object_ids WHERE id = ?1',
            )
            .get(hex)?.name ?? null,
      };
    },
    { ...options, id: DURABLE_OBJECT_IDS },
  );
}

/** On a fetch to an object: the id its caller aborts the request's signal by (`abortRequest`). */
export const REQUEST_SIGNAL_HEADER = 'x-inkibra-cell-request-signal';

/** An object's side of its callers' signals: the abort may arrive before its request. */
class RequestSignals {
  readonly #live = new Map<string, AbortController>();
  signal(id: string): AbortSignal {
    let controller = this.#live.get(id);
    if (controller === undefined) {
      controller = new AbortController();
      this.#live.set(id, controller);
    }
    return controller.signal;
  }
  abort(id: string): void {
    const controller = this.#live.get(id) ?? new AbortController();
    controller.abort(
      new DOMException('The operation was aborted.', 'AbortError'),
    );
    this.#live.set(id, controller);
    // (An abort whose request never arrives is forgotten.)
    setTimeout(() => this.#live.delete(id), 60_000).unref();
  }
  done(id: string): void {
    this.#live.delete(id);
  }
}

/** Marks a namespace binding with its spec, so a cell can find its own name prefix. */
export const NAMESPACE_SPEC = Symbol.for('inkibra-cell.namespace-spec');

const namespaceSpec = (
  value: unknown,
): DurableObjectNamespaceSpec | undefined =>
  typeof value === 'object' && value !== null && NAMESPACE_SPEC in value
    ? (value as { [NAMESPACE_SPEC]: DurableObjectNamespaceSpec })[
        NAMESPACE_SPEC
      ]
    : undefined;

/** The `DurableObjectState` a Durable Object class receives, over a native cell's context. */
export function durableObjectState(
  ctx: CellContext,
  env: Readonly<Record<string, unknown>>,
  sockets?: CellSockets,
) {
  // The cell's own namespace binding names its prefix; without one the
  // object's name is its key.
  let prefix = '';
  for (const value of Object.values(env)) {
    const spec = namespaceSpec(value);
    if (spec?.cell === ctx.cell) prefix = spec.prefix;
  }
  const id = ctx.key.startsWith(UNIQUE)
    ? new DurableObjectId(
        ctx.cell,
        undefined,
        `${namespaceTag(ctx.cell)}${ctx.key.slice(UNIQUE.length)}`,
      )
    : new DurableObjectId(ctx.cell, `${prefix}${objectName(ctx.key)}`);
  const storage: DurableObjectStorageLike = durableObjectStorage(ctx);
  let eventTimeout: number | null = null;
  return {
    id,
    storage,
    props: undefined,
    /** The Worker's own exports: loopback entrypoints and namespaces (`registerWorkerExport`). */
    exports: workerExports,
    blockConcurrencyWhile: <T>(closure: () => Promise<T>) =>
      ctx.blockConcurrencyWhile(closure),
    waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
    /** The object's container, for a class that declares one (`@cloudflare/containers` builds on it). */
    container:
      ctx.container === undefined ? undefined : workersContainer(ctx.container),
    /**
     * Resets the object, as on a Durable Object: the executor exits, the
     * host fails what it had in flight and the next event activates the
     * cell afresh on the same storage.
     */
    abort(reason?: string): never {
      console.error(`Durable Object aborted: ${reason ?? '(no reason)'}`);
      // The call that aborted answers first (its caller sees the reason, as on Workers); then the executor goes.
      setTimeout(() => process.exit(70), 250);
      throw new ObjectAborted(reason ?? 'Durable Object aborted');
    },
    /** The object takes a client's socket: it is kept in the object's storage, so the object may stop between frames. */
    acceptWebSocket(ws: CellWebSocket, tags: string[] = []): void {
      if (sockets === undefined)
        throw new CapabilityError(
          'acceptWebSocket: this object holds no sockets',
        );
      sockets.accept(ws, tags, true);
    },
    getWebSockets: (tag?: string): CellWebSocket[] => sockets?.list(tag) ?? [],
    /** As on Workers: a socket's message equal to `pair.request` is answered `pair.response`, without `webSocketMessage`. (Kept while the object runs: set it in the constructor.) */
    setWebSocketAutoResponse(pair?: WebSocketRequestResponsePair): void {
      if (sockets !== undefined) sockets.autoResponse = pair;
    },
    getWebSocketAutoResponse: (): WebSocketRequestResponsePair | null =>
      sockets?.autoResponse ?? null,
    getWebSocketAutoResponseTimestamp: (ws: CellWebSocket): Date | null =>
      ws.autoResponded,
    /** Workers bounds a hibernation handler's run with this; Cell's call deadline bounds it. */
    setHibernatableWebSocketEventTimeout(timeoutMs?: number): void {
      eventTimeout = timeoutMs ?? null;
    },
    getHibernatableWebSocketEventTimeout: (): number | null => eventTimeout,
    getTags: (ws: CellWebSocket): string[] => ws.tags,
  };
}

export type DurableObjectStateLike = ReturnType<typeof durableObjectState>;

/** What a Durable Object instance answers: requests, and its alarm. */
export type DurableObjectLike = {
  fetch(request: Request): Promise<Response>;
  alarm?(info?: unknown): unknown;
};

/**
 * Hosts a Durable Object class as the native cell `id`: its method
 * `fetch(wireRequest)`, and the class's alarm handler as the native
 * `durable-object` alarm's. `create` constructs the object from the state
 * and the env built from the cell's configuration, as the platform does on
 * a Durable Object's first event. `extra` adds methods that reach the same
 * object (a harness's read-back). `options` are the native cell's
 * (namespace, `onDeploy`).
 */
export function durableObjectCell<
  O extends DurableObjectLike,
  M extends Record<string, (...args: never[]) => unknown>,
>(
  id: string,
  create: (
    state: DurableObjectStateLike,
    env: Readonly<Record<string, unknown>>,
    /** The release the cell runs: its deployment and its environment's name. */
    release: Release,
  ) => O,
  extra?: (object: O) => M,
  options?: Omit<CellOptions, 'id'>,
): CellDefinition<{ fetch(request: WireRequest): Promise<WireResponse> } & M> {
  return cell<{ fetch(request: WireRequest): Promise<WireResponse> } & M>(
    async (ctx) => {
      const env = Object.freeze(createBindings(ctx.env, ctx));
      // The client sockets the object accepts: its hibernation handlers run for their frames.
      const sockets: CellSockets = new CellSockets(
        ctx,
        () =>
          object as DurableObjectLike & Parameters<typeof socketHandlers>[0],
      );
      const state = durableObjectState(ctx, env, sockets);
      setWorkerWaitUntil((promise) => ctx.waitUntil(promise));
      // The namespace's directory learns this object's id, for `idFromString`.
      if (state.id.name !== undefined && registry().has(DURABLE_OBJECT_IDS))
        void runtimeCall(
          { cell: DURABLE_OBJECT_IDS, key: ctx.cell },
          'register',
          [state.id.toString(), state.id.name],
        ).catch((error) =>
          console.error('Durable Object id directory:', error),
        );
      setWorkerEnv(env);
      const object = create(state, env, ctx.release);
      // A fetch to this object from its own cell (a Worker Loader's
      // capability calling back in) is answered here, its WebSocketPair
      // local: the caller holds the client's end in this process.
      localObjects().set(localKey(ctx.cell, ctx.key), (request) =>
        localSockets.run(true, () => object.fetch(request)),
      );
      // Bodies its callers are still pulling (streamed-body.ts).
      const bodies = new StreamedBodies();
      // Request bodies its callers are still sending.
      const incoming = new IncomingBodies();
      // Its RPC methods' callers, and what its results handed them (rpc.ts).
      const receiver = new RpcReceiver(bodies, incoming);
      // Its requests' signals, which their callers abort.
      const signals = new RequestSignals();
      return {
        abortRequest: (id: string) => signals.abort(id),
        rpc: (name: string, args: string | null) =>
          receiver.call(object, name, args),
        rpcTarget: (target: string, name: string, args: string | null) =>
          receiver.callTarget(target, name, args),
        rpcDispose: (target: string) => receiver.dispose(target),
        rpcCallbacks: (session: string, waitMs: number) =>
          receiver.callbacks(session, waitMs),
        rpcAnswer: (session: string, seq: number, encoded: string) =>
          receiver.answer(session, seq, encoded),
        ...(extra?.(object) ?? ({} as M)),
        readBody: (handle: string, waitMs: number) =>
          bodies.read(handle, waitMs),
        cancelBody: (handle: string) => bodies.cancel(handle),
        writeBody: (handle: string, part: string) =>
          incoming.write(handle, part),
        endBody: (handle: string) => incoming.end(handle),
        abortBody: (handle: string, reason: string) =>
          incoming.abort(handle, reason),
        async fetch(request: WireRequest): Promise<WireResponse> {
          // A client's upgrade names the handle its holder keeps the connection under.
          const socket = request.headers.find(
            ([name]) => name.toLowerCase() === SOCKET_HEADER,
          )?.[1];
          const callerPulls = request.headers.some(
            ([name]) => name.toLowerCase() === BODY_STREAM_REQUEST_HEADER,
          );
          const bodyHandle = request.headers.find(
            ([name]) => name.toLowerCase() === REQUEST_BODY_HEADER,
          )?.[1];
          const signalId = request.headers.find(
            ([name]) => name.toLowerCase() === REQUEST_SIGNAL_HEADER,
          )?.[1];
          const forwarded = {
            ...request,
            headers: request.headers.filter(
              ([name]) =>
                name.toLowerCase() !== REQUEST_SIGNAL_HEADER &&
                name.toLowerCase() !== SOCKET_HEADER &&
                name.toLowerCase() !== BODY_STREAM_REQUEST_HEADER &&
                name.toLowerCase() !== REQUEST_BODY_HEADER,
            ),
          };
          // The caller's signal: its abort reaches `request.signal` here.
          const signal =
            signalId === undefined ? undefined : signals.signal(signalId);
          // A body still being sent: it fills as the caller's writes arrive.
          const asRequest = () =>
            new Request(forwarded.url, {
              method: forwarded.method,
              headers: forwarded.headers,
              body:
                bodyHandle !== undefined
                  ? incoming.body(bodyHandle)
                  : forwarded.body === null
                    ? null
                    : fromBase64(forwarded.body),
              duplex: 'half',
              ...(signal === undefined ? {} : { signal }),
            } as RequestInit);
          const {
            value: response,
            accepted,
            listening,
          } = await sockets
            .run(socket, async () => {
              // A class with RPC methods only, as Workers answers its stub's fetch.
              if (typeof object.fetch !== 'function')
                throw new TypeError(
                  'Handler does not export a fetch() function.',
                );
              return await object.fetch(asRequest());
            })
            .finally(() => {
              if (signalId !== undefined) signals.done(signalId);
            });
          if (accepted && response.status === 101)
            return {
              status: 101,
              // The object's own headers on its 101 (the subprotocol it chose) reach the client's handshake.
              headers: [
                ...[...response.headers].filter(
                  ([name]) => name.toLowerCase() !== ACCEPTED_HEADER,
                ),
                [ACCEPTED_HEADER, listening ? ACCEPTED_LISTENING : '1'],
              ],
              body: '',
            };
          return bodies.respond(response, callerPulls);
        },
        webSocketMessage: (socket: string, frame: SocketFrame) =>
          sockets.message(socket, frame),
        webSocketClose: (
          socket: string,
          code: number,
          reason: string,
          wasClean: boolean,
        ) => sockets.closed(socket, code, reason, wasClean),
        async alarm(info: AlarmInfo): Promise<void> {
          // Only the Durable Object's own alarm is the class's.
          if (info.name !== DURABLE_OBJECT_ALARM) return;
          await object.alarm?.({
            retryCount: info.retryCount,
            isRetry: info.isRetry,
            // (Not Cloudflare's: celld's cron cell reads the deadline it armed.)
            scheduledTime: info.scheduledAt,
          });
        },
      };
    },
    { ...options, id },
  );
}

// ---- `cloudflare:workers` --------------------------------------------------

const WORKER_EXPORTS = Symbol.for('inkibra-cell.worker-exports');
const WORKER_ENV = Symbol.for('inkibra-cell.worker-env');
/** What `ctx.exports.Name` is: a loopback to an entrypoint class, or a Durable Object namespace. */
type WorkerExport =
  | {
      kind: 'entrypoint';
      Class: new (ctx: unknown, env: unknown) => object;
    }
  | { kind: 'namespace'; binding: () => unknown };
type WorkerGlobals = {
  [WORKER_EXPORTS]?: Map<string, WorkerExport>;
  [WORKER_ENV]?: Readonly<Record<string, unknown>>;
};
const workerGlobals = globalThis as WorkerGlobals;

const WORKER_WAIT_UNTIL = Symbol.for('inkibra-cell.worker-wait-until');
const waitGlobals = globalThis as {
  [WORKER_WAIT_UNTIL]?: (promise: Promise<unknown>) => void;
};

/** What `waitUntil` from `cloudflare:workers` extends in this process: the app's work, or the object's. */
export function setWorkerWaitUntil(
  waitUntil: (promise: Promise<unknown>) => void,
): void {
  waitGlobals[WORKER_WAIT_UNTIL] = waitUntil;
}

/**
 * `waitUntil` from `cloudflare:workers`: keeps `promise` alive past the
 * response, as `ctx.waitUntil` does, from code that has no `ctx`.
 */
export function waitUntil(promise: Promise<unknown>): void {
  const extend = waitGlobals[WORKER_WAIT_UNTIL];
  if (extend !== undefined) extend(promise);
  else
    void Promise.resolve(promise).catch((error) =>
      console.error('waitUntil:', error),
    );
}

/** The env of the Durable Object this executor runs (a cell executor runs one). */
export function setWorkerEnv(env: Readonly<Record<string, unknown>>): void {
  workerGlobals[WORKER_ENV] = env;
}

export function workerEnv(): Readonly<Record<string, unknown>> {
  return workerGlobals[WORKER_ENV] ?? {};
}

/**
 * Registers an export of the Worker's main module for `ctx.exports`: a
 * `WorkerEntrypoint` class is a loopback service binding to itself, a
 * Durable Object class with a namespace is that namespace (as on Workers,
 * developers.cloudflare.com/workers/runtime-apis/context/#exports).
 */
export function registerWorkerExport(name: string, entry: WorkerExport): void {
  workerGlobals[WORKER_EXPORTS] ??= new Map();
  workerGlobals[WORKER_EXPORTS].set(name, entry);
}

/** Is `value` a class that extends `WorkerEntrypoint`? */
export const isWorkerEntrypoint = (
  value: unknown,
): value is new (ctx: unknown, env: unknown) => object =>
  typeof value === 'function' && value.prototype instanceof WorkerEntrypoint;

/** On a loopback stub: `{ export, props }`, the entrypoint it reaches and with what. */
export const LOOPBACK = Symbol.for('inkibra-cell.loopback');

/**
 * For a loopback stub (`ctx.exports.Name({ props })`): the methods its
 * entrypoint class has (a Worker Loader names them to the code it passes
 * the stub to). Anything else: `undefined`.
 */
export function loopbackMethods(value: unknown): string[] | undefined {
  if (
    (typeof value !== 'object' && typeof value !== 'function') ||
    value === null
  )
    return undefined;
  const loop = (value as Record<symbol, unknown>)[LOOPBACK] as
    { export: string } | undefined;
  if (loop === undefined) return undefined;
  const entry = workerGlobals[WORKER_EXPORTS]?.get(loop.export);
  if (entry?.kind !== 'entrypoint') return [];
  const names = new Set<string>();
  for (
    let level: object | null = entry.Class.prototype;
    level !== null &&
    level !== WorkerEntrypoint.prototype &&
    level !== Object.prototype;
    level = Object.getPrototypeOf(level)
  )
    for (const name of Object.getOwnPropertyNames(level))
      if (
        name !== 'constructor' &&
        typeof Object.getOwnPropertyDescriptor(level, name)?.value ===
          'function'
      )
        names.add(name);
  return [...names];
}

/** The context an entrypoint instance gets: its `props`, `waitUntil`, `exports`. */
const entrypointContext = (props: unknown) => ({
  props,
  exports: workerExports,
  waitUntil: (promise: Promise<unknown>) => {
    void Promise.resolve(promise).catch((error) =>
      console.error('waitUntil:', error),
    );
  },
  passThroughOnException() {},
});

/** A fresh instance of this Worker's entrypoint `name` (`default`: its default export), for a service binding's RPC. */
export function entrypointInstance(name: string): object {
  const entry = workerGlobals[WORKER_EXPORTS]?.get(name);
  if (entry?.kind !== 'entrypoint')
    throw new TypeError(
      name === 'default'
        ? 'The RPC receiver does not implement the method: the Worker has no WorkerEntrypoint default export.'
        : `The Worker has no WorkerEntrypoint named "${name}".`,
    );
  return new entry.Class(entrypointContext(undefined), workerEnv());
}

/**
 * A loopback stub of the entrypoint `name`: each call constructs the class
 * afresh with `ctx.props` and runs one method (`fetch` included), its
 * arguments and result copied as RPC copies them (rpc-carriers.ts).
 * Calling the stub itself (`exports.Name({ props })`) specializes it.
 */
function loopback(
  name: string,
  Class: WorkerExport & { kind: 'entrypoint' },
  props: unknown,
): Record<string, (...args: unknown[]) => Promise<unknown>> {
  return rpcStub(
    (method, args) =>
      localCall(
        () => new Class.Class(entrypointContext(props), workerEnv()),
        method,
        args,
      ),
    {
      [Symbol.toStringTag]: `Fetcher(${name})`,
      // What it is, for the node: a container's outbound intercept names it and survives eviction (executor/container.ts).
      [LOOPBACK]: { export: name, props },
    },
    () => {},
    (options?: unknown): unknown =>
      loopback(
        name,
        Class,
        (options as { props?: unknown } | undefined)?.props,
      ),
  );
}

/** `exports` from `cloudflare:workers`, and `ctx.exports`. */
export const workerExports: Record<string, unknown> = new Proxy(
  {},
  {
    get: (_target, name) => {
      if (typeof name !== 'string') return undefined;
      const entry = workerGlobals[WORKER_EXPORTS]?.get(name);
      if (entry === undefined) return undefined;
      if (entry.kind === 'namespace') return entry.binding();
      return loopback(name, entry, undefined);
    },
    has: (_target, name) =>
      typeof name === 'string' &&
      (workerGlobals[WORKER_EXPORTS]?.has(name) ?? false),
    ownKeys: () => [...(workerGlobals[WORKER_EXPORTS]?.keys() ?? [])],
    getOwnPropertyDescriptor: (_target, name) =>
      typeof name === 'string' && workerGlobals[WORKER_EXPORTS]?.has(name)
        ? { enumerable: true, configurable: true }
        : undefined,
  },
);

// A container's outbound intercept names the `Fetcher` it was given, so the
// node can hand a request to it after this activation (executor/container.ts).
(globalThis as Record<symbol, unknown>)[DESCRIBE_FETCHER] = (
  fetcher: object,
): OutboundTarget | undefined => {
  const loopback = (fetcher as { [LOOPBACK]?: unknown })[LOOPBACK] as
    { export: string; props?: unknown } | undefined;
  if (loopback !== undefined) {
    // The props travel to the node and back: they must survive serialization.
    const props =
      loopback.props === undefined
        ? undefined
        : (JSON.parse(JSON.stringify(loopback.props)) as unknown);
    return { export: loopback.export, props };
  }
  for (const [name, value] of Object.entries(workerEnv()))
    if (value === fetcher) return { binding: name };
  return undefined;
};
(globalThis as Record<symbol, unknown>)[RESOLVE_FETCHER] = (
  target: OutboundTarget,
): unknown => {
  if ('export' in target) {
    const stub = workerExports[target.export] as
      ((options: { props?: unknown }) => unknown) | undefined;
    return stub?.({ props: target.props });
  }
  if ('binding' in target) return workerEnv()[target.binding];
  return undefined;
};

export class WorkerEntrypoint<
  Env = unknown,
  Props = unknown,
> extends RpcTarget {
  constructor(
    readonly ctx: {
      props: Props;
      exports: Record<string, unknown>;
      waitUntil(promise: Promise<unknown>): void;
    },
    readonly env: Env,
  ) {
    super();
  }
}

export class DurableObject<Env = unknown> extends RpcTarget {
  constructor(
    readonly ctx: DurableObjectStateLike,
    readonly env: Env,
  ) {
    super();
  }
}

export { RpcTarget } from './rpc';

/** Workers' tracing API: spans are not recorded on Cell. */
export const tracing = {
  enterSpan<T>(
    _name: string,
    operation: (span: {
      setAttribute(name: string, value: unknown): void;
    }) => T,
  ): T {
    return operation({ setAttribute() {} });
  },
};
