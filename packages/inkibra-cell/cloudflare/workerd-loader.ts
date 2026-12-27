// The Worker Loader on workerd (docs/environments.md, "Worker Loader"):
// `env.LOADER.load(code)` and `.get(id, getCode)` run the loaded Worker in
// Cloudflare's own runtime, in the node's loader sandbox
// (loader/workerd/bridge.js), so it has what it has on Cloudflare: its
// compatibility date and flags, nodejs_compat, WebSockets, `limits`.
//
// This process is one client of the environment's bridge. What it passes a
// loaded Worker crosses as data (JSON, tagged: bytes, dates, maps, sets,
// errors, Requests, Responses, streams), except what has methods (an
// `RpcTarget`, a service binding, `ctx.exports.Name({ props })`): that
// stays here as a *capability*, and the loaded Worker gets a Fetcher whose
// `fetch` and methods come back here (`cap` events) and run as this
// process. A capability's `fetch` that answers 101 with a WebSocket gives
// the loaded Worker a live socket: its frames cross both ways.
//
// What loaded code sends back crosses the same way; a function or an
// `RpcTarget` it returns does not (Cell has no stub of loaded code).

import { CapabilityError } from '../cell/cell';
import { loopbackMethods } from './workers';

const TAG = '\u0000';
/** The longest one receive waits for events. */
const RECEIVE_MS = 20_000;
/**
 * The Hub drops a client it has not heard from for five minutes
 * (loader/workerd/bridge.js, IDLE_CLIENT_MS). A call that can be sent only
 * once asks first when this client has been silent for this long.
 */
const CONFIRM_AFTER_MS = 60_000;
/** How the node names a failure to reach the environment's workerd (celld's bun_engine.rs, `workerd`). */
const UNREACHABLE = "the node's Worker Loader (workerd): ";

type Reach = (request: Request) => Promise<Response>;

/**
 * The bridge refused a call before running it: its client was unknown to the
 * Hub (`/call` answered 410) or held no Worker by that name. It never ran, so
 * it may always go again on a fresh client.
 */
class LoaderNotDispatched extends CapabilityError {
  override name = 'LoaderNotDispatched';
}

/**
 * The Hub is gone, or has lost this client: workerd exited, or a request
 * answered 410 (`refused`). A call it had accepted may have run in part. It
 * may go again only when nothing it did can have left workerd, that is, when
 * no capability of this client ran since it was sent: loaded code has no
 * other way out of its isolate (no network, no storage), and what it held in
 * memory went with the Hub's client (workerd-loader-lifecycle.qnt,
 * `atMostOnceSideEffect`).
 */
class LoaderLost extends CapabilityError {
  override name = 'LoaderLost';
  constructor(
    message: string,
    readonly refused: boolean,
  ) {
    super(message);
  }
}

/**
 * Whether a call's arguments can be sent again: a stream, or a Request or
 * Response with a body, is read once (its reader is taken when the call is
 * encoded), so a call that carries one is not retried.
 */
function replayable(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value !== 'object') return true;
  if (seen.has(value)) return true;
  seen.add(value);
  if (value instanceof ReadableStream) return false;
  if (value instanceof Request || value instanceof Response)
    return value.body === null;
  // What `encode` sends as data; anything else stays here, as a capability.
  if (Array.isArray(value) || value instanceof Set)
    return [...value].every((v) => replayable(v, seen));
  if (value instanceof Map)
    return [...value].flat().every((v) => replayable(v, seen));
  if (plain(value))
    return Object.values(value).every((v) => replayable(v, seen));
  return true;
}
type Encoded = unknown;
type Event =
  | { kind: 'cap'; id: number; cap: number; method: string; args: Encoded }
  | {
      kind: 'result';
      call: number;
      value?: Encoded;
      error?: Encoded;
      /** The bridge held no Worker by that name: the call never ran. */
      notLoaded?: true;
    }
  | { kind: 'chunk'; stream: string; data: string }
  | { kind: 'end'; stream: string; error?: string }
  | { kind: 'cancel'; stream: string }
  | { kind: 'ws'; ws: string; text?: string; bytes?: string }
  | { kind: 'ws-close'; ws: string; code: number; reason: string };

/** A WebSocket as Workers code holds one (Cell's, or Bun's). */
type Socket = {
  accept?(): void;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: string,
    listener: (event: Event & never) => void,
  ): void;
};

const toB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const fromB64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));

/** Every method name an object answers: its own and its prototypes', up to Object's. */
function methodsOf(value: object): string[] {
  const loopback = loopbackMethods(value);
  if (loopback !== undefined) return loopback;
  const names = new Set<string>();
  for (
    let level: object | null = value;
    level !== null &&
    level !== Object.prototype &&
    level !== Function.prototype;
    level = Object.getPrototypeOf(level)
  )
    for (const name of Object.getOwnPropertyNames(level)) {
      if (name === 'constructor') continue;
      const descriptor = Object.getOwnPropertyDescriptor(level, name);
      if (typeof descriptor?.value === 'function') names.add(name);
    }
  return [...names];
}

const plain = (value: object) => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** This process's client of the environment's workerd bridge. */
class BridgeClient {
  readonly id = crypto.randomUUID();
  readonly #reach: Reach;
  readonly #caps = new Map<number, object>();
  #nextCap = 1;
  #nextStream = 1;
  readonly #calls = new Map<
    number,
    { resolve(v: unknown): void; reject(e: unknown): void }
  >();
  readonly #streams = new Map<
    string,
    ReadableStreamDefaultController<Uint8Array>
  >();
  readonly #sending = new Map<
    string,
    ReadableStreamDefaultReader<Uint8Array>
  >();
  readonly #sockets = new Map<string, Socket>();
  readonly #early = new Map<string, Event[]>();
  readonly #earlyResults = new Map<
    number,
    Extract<Event, { kind: 'result' }>
  >();
  #outbox: unknown[] = [];
  #flushQueued = false;
  #flushing: Promise<void> = Promise.resolve();
  #pumping = false;
  #dead = false;
  #deadError: unknown = undefined;
  /** The Hub has made this client (its first `/load`): after that a `/load` never makes it again. */
  #opened = false;
  #sideEffects = 0;
  /** When the Hub last answered this client. */
  #heard = performance.now();

  get dead(): boolean {
    return this.#dead;
  }

  /** How many capabilities loaded code has called on this client: a dead client runs no more of them. */
  get sideEffects(): number {
    return this.#sideEffects;
  }

  /** Whether `error` is this client's loss, not a Worker's exception or a refusal of the node's. */
  lostWith(error: unknown): boolean {
    return error instanceof LoaderLost && error === this.#deadError;
  }

  /** Asks the Hub whether it still has this client, when it may have dropped it for its silence. */
  async confirm(): Promise<void> {
    if (
      this.#dead ||
      this.#active() ||
      performance.now() - this.#heard < CONFIRM_AFTER_MS
    )
      return;
    await this.#post('/send', { messages: [] }).catch((error: unknown) => {
      if (error instanceof LoaderLost) this.#fail(error);
    });
  }

  /** A lost client's state, freed in a Hub that still runs. (One that is not lost may have calls running: the Hub's sweep takes it.) */
  drop(): void {
    if (this.#dead) void this.#post('/drop', {}).catch(() => {});
  }

  constructor(reach: Reach) {
    this.#reach = reach;
  }

  async #post(path: string, body: unknown): Promise<unknown> {
    const response = await this.#reach(
      new Request(`http://workerd.internal${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client: this.id, ...(body as object) }),
      }),
    ).catch((error: unknown) => {
      // The node could not reach workerd, or its connection ended before an answer.
      if (error instanceof Error && error.message.includes(UNREACHABLE))
        throw new LoaderLost(error.message, false);
      throw error;
    });
    this.#heard = performance.now();
    if (response.ok) return response.json();
    const message = `${UNREACHABLE}${response.status} ${await response.text()}`;
    throw response.status === 410
      ? new LoaderLost(message, true)
      : new CapabilityError(message);
  }

  // ---- values ---------------------------------------------------------------------------

  encode(value: unknown): Encoded {
    if (value === undefined) return { [TAG]: 'u' };
    if (
      value === null ||
      typeof value === 'boolean' ||
      typeof value === 'string'
    )
      return value;
    if (typeof value === 'number')
      return Number.isFinite(value) ? value : { [TAG]: 'f', v: String(value) };
    if (typeof value === 'bigint') return { [TAG]: 'n', v: value.toString() };
    if (typeof value === 'symbol')
      throw new DOMException(
        'a symbol cannot be sent to a loaded Worker',
        'DataCloneError',
      );
    if (typeof value === 'function' && loopbackMethods(value) === undefined)
      throw new DOMException(
        'a function cannot be sent to a loaded Worker on Cell: pass an RpcTarget or a service binding',
        'DataCloneError',
      );
    if (value instanceof Uint8Array) return { [TAG]: 'b', v: toB64(value) };
    if (value instanceof ArrayBuffer)
      return { [TAG]: 'b', a: true, v: toB64(new Uint8Array(value)) };
    if (ArrayBuffer.isView(value))
      return {
        [TAG]: 'b',
        v: toB64(
          new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
        ),
      };
    if (value instanceof Date) return { [TAG]: 'd', v: value.getTime() };
    if (value instanceof RegExp)
      return { [TAG]: 'r', source: value.source, flags: value.flags };
    if (value instanceof Error)
      return {
        [TAG]: 'e',
        name: value.name,
        message: value.message,
        stack: value.stack,
      };
    if (value instanceof Map)
      return {
        [TAG]: 'm',
        v: [...value].map(([k, v]) => [this.encode(k), this.encode(v)]),
      };
    if (value instanceof Set)
      return { [TAG]: 's', v: [...value].map((v) => this.encode(v)) };
    if (value instanceof ReadableStream)
      return { [TAG]: 'S', id: this.#send(value) };
    if (value instanceof Request)
      return {
        [TAG]: 'q',
        url: value.url,
        method: value.method,
        headers: [...value.headers],
        body:
          value.body === null
            ? null
            : { [TAG]: 'S', id: this.#send(value.body) },
      };
    if (value instanceof Response)
      return {
        [TAG]: 'p',
        status: value.status,
        statusText: value.statusText,
        headers: [...value.headers],
        body:
          value.body === null
            ? null
            : { [TAG]: 'S', id: this.#send(value.body) },
      };
    if (Array.isArray(value)) return value.map((v) => this.encode(v));
    // (A plain object with methods is a capability, as an RpcTarget is.)
    if (
      typeof value === 'object' &&
      plain(value) &&
      !Object.values(value).some(
        (v) => typeof v === 'function' && loopbackMethods(v) === undefined,
      )
    ) {
      const out: Record<string, Encoded> = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.encode(v);
      return out;
    }
    // Anything with methods stays here: the loaded Worker gets a capability.
    const id = this.#nextCap++;
    this.#caps.set(id, value as object);
    return { [TAG]: 'c', id, methods: methodsOf(value as object) };
  }

  decode(value: Encoded): unknown {
    if (Array.isArray(value)) return value.map((v) => this.decode(v));
    if (value === null || typeof value !== 'object') return value;
    const tagged = value as Record<string, unknown>;
    const kind = tagged[TAG];
    if (kind === undefined) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(tagged)) out[k] = this.decode(v);
      return out;
    }
    switch (kind) {
      case 'u':
        return undefined;
      case 'f':
        return Number(tagged.v);
      case 'b': {
        const bytes = fromB64(tagged.v as string);
        return tagged.a === true ? bytes.buffer : bytes;
      }
      case 'd':
        return new Date(tagged.v as number);
      case 'n':
        return BigInt(tagged.v as string);
      case 'm':
        return new Map(
          (tagged.v as [Encoded, Encoded][]).map(([k, v]) => [
            this.decode(k),
            this.decode(v),
          ]),
        );
      case 's':
        return new Set((tagged.v as Encoded[]).map((v) => this.decode(v)));
      case 'r':
        return new RegExp(tagged.source as string, tagged.flags as string);
      case 'e':
        return Object.assign(new Error(tagged.message as string), {
          name: tagged.name,
          stack: tagged.stack,
        });
      case 'S':
        return this.#receive(tagged.id as string);
      case 'q':
        return new Request(tagged.url as string, {
          method: tagged.method as string,
          headers: tagged.headers as [string, string][],
          body:
            tagged.body === null
              ? null
              : (this.decode(tagged.body) as BodyInit),
          ...({ duplex: 'half' } as object),
        });
      case 'p':
        return new Response(
          tagged.body === null ? null : (this.decode(tagged.body) as BodyInit),
          {
            status: tagged.status as number,
            statusText: tagged.statusText as string,
            headers: tagged.headers as [string, string][],
          },
        );
      default:
        throw new TypeError(
          `Worker Loader: unknown value kind ${String(kind)}`,
        );
    }
  }

  /** A stream this process sends: its chunks go out as messages. */
  #send(stream: ReadableStream<Uint8Array>): string {
    const id = `c${this.#nextStream++}`;
    const reader = stream.getReader();
    this.#sending.set(id, reader);
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const bytes =
            typeof value === 'string'
              ? new TextEncoder().encode(value)
              : new Uint8Array(value);
          this.#queue({ kind: 'chunk', stream: id, data: toB64(bytes) });
        }
        this.#queue({ kind: 'end', stream: id });
      } catch (error) {
        this.#queue({
          kind: 'end',
          stream: id,
          error: String((error as Error)?.message ?? error),
        });
      } finally {
        this.#sending.delete(id);
      }
    })();
    return id;
  }

  /** A stream the bridge sends: filled by its `chunk` events (those that came first wait for it). */
  #receive(id: string): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#streams.set(id, controller);
        for (const event of this.#early.get(id) ?? []) this.#event(event);
        this.#early.delete(id);
        // Start the pump AFTER registering the stream (so #active() sees it if the
        // result event just emptied #calls), if not already closed by early events.
        if (this.#streams.has(id)) this.#start();
      },
      cancel: () => void this.#streams.delete(id),
    });
  }

  #queue(message: unknown): void {
    if (this.#dead) return;
    this.#outbox.push(message);
    if (this.#flushQueued) return;
    this.#flushQueued = true;
    queueMicrotask(() => {
      this.#flushQueued = false;
      if (this.#dead) {
        this.#outbox.length = 0;
        return;
      }
      const messages = this.#outbox.splice(0);
      if (messages.length === 0) return;
      this.#flushing = this.#flushing.then(() =>
        this.#dead
          ? undefined
          : this.#post('/send', { messages }).then(
              () => undefined,
              (error) => {
                console.error(
                  'Worker Loader: a message to workerd was lost:',
                  error,
                );
                this.#fail(error);
              },
            ),
      );
    });
  }

  // ---- loads and calls --------------------------------------------------------------------

  async load(name: string, code: Record<string, unknown>): Promise<void> {
    const { env, modules, globalOutbound, ...rest } = code;
    // Only a client's first load makes it in the Hub: one the Hub has lost
    // (a restart, an eviction) is refused (410) instead of made again under
    // the same id, where its call ids would start over and a poll still
    // waiting for the old calls could take the new ones' results.
    const open = !this.#opened;
    await this.#post('/load', {
      name,
      open,
      code: {
        ...rest,
        // `null`: no network. A binding: its fetch. Left out, as on
        // Cloudflare, the network: here this process's own fetch, under
        // the Worker's outbound policy.
        globalOutbound:
          globalOutbound === null
            ? null
            : this.encode(
                globalOutbound ?? {
                  fetch: (request: Request) => fetch(request),
                },
              ),
        modules: this.#modules(modules as Record<string, unknown>),
        // (Each binding by itself: env is a record of them, never one capability.)
        env: Object.fromEntries(
          Object.entries((env as Record<string, unknown>) ?? {}).map(
            ([name, value]) => [name, this.encode(value)],
          ),
        ),
      },
    });
    this.#opened = true;
  }

  /** Modules as workerd's loader takes them (bytes as arrays it can read back). */
  #modules(modules: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [name, module] of Object.entries(modules)) {
      if (
        typeof module === 'string' ||
        module === null ||
        typeof module !== 'object'
      ) {
        out[name] = module;
        continue;
      }
      const kinds: Record<string, unknown> = {};
      for (const [kind, value] of Object.entries(module))
        kinds[kind] =
          value instanceof ArrayBuffer || ArrayBuffer.isView(value)
            ? {
                [TAG]: 'b',
                a: true,
                v: toB64(new Uint8Array(value as ArrayBuffer)),
              }
            : value;
      out[name] = kinds;
    }
    return out;
  }

  call(
    name: string,
    entrypoint: string | null,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    // Not sent: the client is known lost, so nothing ran.
    if (this.#dead)
      return Promise.reject(
        new LoaderNotDispatched(
          `the Worker Loader lost this client before the call: ${String(this.#deadError)}`,
        ),
      );
    const encoded = this.encode(args);
    return new Promise((resolve, reject) => {
      this.#post('/call', { name, entrypoint, method, args: encoded }).then(
        (answer) => {
          // Accepted, then the client was lost: it may have run.
          if (this.#dead) {
            reject(this.#deadError);
            return;
          }
          const id = (answer as { call: number }).call;
          const early = this.#earlyResults.get(id);
          if (early !== undefined) {
            this.#earlyResults.delete(id);
            this.#settle(early, { resolve, reject });
            return;
          }
          this.#calls.set(id, {
            resolve,
            reject,
          });
          this.#start();
        },
        (error: unknown) => {
          // Lost with the client: every other call on it is too, and what the
          // Hub might still run of this one finds no capability.
          if (error instanceof LoaderLost) this.#fail(error);
          reject(
            // The Hub did not know the client: the call was never taken.
            error instanceof LoaderLost && error.refused
              ? new LoaderNotDispatched(error.message)
              : error,
          );
        },
      );
    });
  }

  // ---- events ---------------------------------------------------------------------------------

  #active(): boolean {
    return (
      this.#calls.size > 0 || this.#sockets.size > 0 || this.#streams.size > 0
    );
  }

  #start(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    void (async () => {
      try {
        while (this.#active()) {
          let events: Event[];
          try {
            ({ events } = (await this.#post('/receive', {
              waitMs: RECEIVE_MS,
            })) as {
              events: Event[];
            });
          } catch (error) {
            this.#fail(error);
            return;
          }
          // (Failed while this poll was out: what it brought belongs to nobody now.)
          if (this.#dead) return;
          for (const event of events) this.#event(event);
        }
      } finally {
        this.#pumping = false;
      }
    })();
  }

  /** A stream's event that came before the value naming the stream was read. */
  #hold(event: Extract<Event, { stream: string }>): void {
    const early = this.#early.get(event.stream) ?? [];
    early.push(event);
    this.#early.set(event.stream, early);
  }

  /** The bridge is unreachable: everything waiting on it fails. */
  #fail(error: unknown): void {
    if (this.#dead) return;
    this.#dead = true;
    this.#deadError = error;
    this.#outbox.length = 0;
    for (const { reject } of this.#calls.values()) reject(error);
    this.#calls.clear();
    this.#earlyResults.clear();
    for (const controller of this.#streams.values()) controller.error(error);
    this.#streams.clear();
    for (const socket of this.#sockets.values())
      socket.close(1011, 'the Worker Loader went away');
    this.#sockets.clear();
    // What this process was sending the Hub goes nowhere now.
    for (const reader of this.#sending.values())
      void reader.cancel(error).catch(() => {});
    this.#sending.clear();
  }

  /** A call's result: its value, its error, or the refusal of a call the bridge never ran. */
  #settle(
    event: Extract<Event, { kind: 'result' }>,
    call: { resolve(v: unknown): void; reject(e: unknown): void },
  ): void {
    try {
      if (event.notLoaded === true)
        call.reject(
          new LoaderNotDispatched(
            String(this.decode(event.error) ?? 'nothing is loaded'),
          ),
        );
      else if (event.error !== undefined) call.reject(this.decode(event.error));
      else call.resolve(this.decode(event.value));
    } catch (error) {
      // (A value this process cannot make, Response.error()'s status 0: the call fails with why.)
      call.reject(error);
    }
  }

  #event(event: Event): void {
    switch (event.kind) {
      case 'result': {
        const call = this.#calls.get(event.call);
        if (call === undefined) {
          // A concurrent /receive poll can deliver this call's result before
          // POST /call's HTTP response registers #calls.set(id, ...); hold it.
          this.#earlyResults.set(event.call, event);
          return;
        }
        this.#calls.delete(event.call);
        this.#settle(event, call);
        return;
      }
      case 'cap':
        void this.#capability(event);
        return;
      case 'chunk':
        if (!this.#streams.has(event.stream)) {
          this.#hold(event);
          return;
        }
        this.#streams.get(event.stream)?.enqueue(fromB64(event.data));
        return;
      case 'end': {
        if (!this.#streams.has(event.stream)) {
          this.#hold(event);
          return;
        }
        const controller = this.#streams.get(event.stream);
        this.#streams.delete(event.stream);
        if (event.error !== undefined)
          controller?.error(new Error(event.error));
        else controller?.close();
        return;
      }
      case 'cancel':
        this.#sideEffects++;
        void this.#sending.get(event.stream)?.cancel();
        return;
      case 'ws': {
        // (Sent, it is out of the sandbox, as a capability's call is.)
        this.#sideEffects++;
        const socket = this.#sockets.get(event.ws);
        if (event.text !== undefined) socket?.send(event.text);
        else if (event.bytes !== undefined) socket?.send(fromB64(event.bytes));
        return;
      }
      case 'ws-close': {
        this.#sideEffects++;
        const socket = this.#sockets.get(event.ws);
        this.#sockets.delete(event.ws);
        socket?.close(
          event.code === 1005 || event.code === 1006 ? 1000 : event.code,
          event.reason,
        );
        return;
      }
    }
  }

  /** Loaded code calls something this process passed it. */
  async #capability(event: Extract<Event, { kind: 'cap' }>): Promise<void> {
    this.#sideEffects++;
    try {
      const target = this.#caps.get(event.cap) as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      if (target === undefined) throw new Error('the capability was released');
      const args = this.decode(event.args) as unknown[];
      if (event.method === '$fetch') {
        const response = (await target.fetch?.(
          args[0] as Request,
        )) as Response & {
          webSocket?: Socket | null;
        };
        if (response.webSocket) {
          // A live socket: its frames cross as messages.
          const ws = `w${this.#nextStream++}`;
          const socket = response.webSocket;
          this.#sockets.set(ws, socket);
          socket.addEventListener('message', ((message: MessageEvent) => {
            const data = message.data as unknown;
            this.#queue(
              typeof data === 'string'
                ? { kind: 'ws', ws, text: data }
                : {
                    kind: 'ws',
                    ws,
                    bytes: toB64(
                      data instanceof ArrayBuffer
                        ? new Uint8Array(data)
                        : new Uint8Array(data as Uint8Array),
                    ),
                  },
            );
          }) as never);
          socket.addEventListener('close', ((closed: CloseEvent) => {
            if (!this.#sockets.has(ws)) return;
            this.#sockets.delete(ws);
            this.#queue({
              kind: 'ws-close',
              ws,
              code: closed.code,
              reason: closed.reason,
            });
          }) as never);
          socket.accept?.();
          this.#queue({ kind: 'answer', id: event.id, value: { ws } });
          this.#start();
          return;
        }
        this.#queue({
          kind: 'answer',
          id: event.id,
          value: this.encode(response),
        });
        return;
      }
      const method = target[event.method];
      if (typeof method !== 'function')
        throw new TypeError(
          `The RPC receiver does not implement the method "${event.method}".`,
        );
      // (Called on its receiver: a stub's members are not functions' own.)
      const value = await target[event.method]!(...args);
      this.#queue({ kind: 'answer', id: event.id, value: this.encode(value) });
    } catch (error) {
      this.#queue({
        kind: 'answer',
        id: event.id,
        error: this.encode(
          error instanceof Error ? error : new Error(String(error)),
        ),
      });
    }
  }
}

/** Cloudflare's `WorkerCode`, as a Worker passes it to `load`/`get`. */
export type WorkerdCode = {
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, unknown>;
  env?: Record<string, unknown>;
  globalOutbound?: unknown;
  limits?: { cpuMs?: number; subRequests?: number };
};

/** A loaded Worker's entrypoint: `fetch`, and its methods by name. */
function entrypoint(
  loaded: () => Promise<{ client: BridgeClient; workerName: string }>,
  reload: (
    failed: Promise<{ client: BridgeClient; workerName: string }>,
    failedClient: BridgeClient,
  ) => Promise<{ client: BridgeClient; workerName: string }>,
  name: string | null,
): Record<string, (...args: unknown[]) => Promise<unknown>> & {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
} {
  const callWithReload = async (
    method: string,
    args: unknown[],
  ): Promise<unknown> => {
    let pending = loaded();
    let { client, workerName } = await pending;
    const again = replayable(args);
    if (!again) await client.confirm();
    if (client.dead) {
      pending = reload(pending, client);
      ({ client, workerName } = await pending);
    }
    const effectsBefore = client.sideEffects;
    try {
      return await client.call(workerName, name, method, args);
    } catch (error) {
      // Once more, on a fresh client: a call that never ran, or one lost
      // with workerd before any capability ran. (The count is the client's:
      // another call's capability also stops this one's retry.)
      const effectless =
        error instanceof LoaderNotDispatched ||
        (client.lostWith(error) && client.sideEffects === effectsBefore);
      if (!effectless || !again) throw error;
      const fresh = await reload(pending, client);
      return await fresh.client.call(fresh.workerName, name, method, args);
    }
  };
  return new Proxy(
    {} as Record<string, (...args: unknown[]) => Promise<unknown>> & {
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
    },
    {
      get: (_target, method) => {
        if (typeof method !== 'string' || method === 'then') return undefined;
        if (method === 'fetch')
          // (A request with a body is sent once: it is not kept, or teed, for a retry.)
          return async (input: RequestInfo | URL, init?: RequestInit) =>
            (await callWithReload('$fetch', [
              new Request(input, init),
            ])) as Response;
        return async (...args: unknown[]) => callWithReload(method, args);
      },
    },
  );
}

/** `env.LOADER` on workerd: one bridge client for this process, reached through `reach`. */
export function workerdLoaderBinding(reach: Reach) {
  let client = new BridgeClient(reach);
  let next = 0;
  type Loaded = { client: BridgeClient; workerName: string };
  const loadAs = async (
    target: BridgeClient,
    workerName: string,
    code: WorkerdCode,
  ): Promise<Loaded> => {
    const source = code as unknown as Record<string, unknown>;
    try {
      await target.load(workerName, source);
      return { client: target, workerName };
    } catch (error) {
      if (!(error instanceof LoaderLost && error.refused)) throw error;
    }
    // The Hub no longer has this client (swept while idle, or workerd
    // restarted), so nothing was loaded: once more, on a fresh one.
    resetClient(target);
    const fresh = client;
    await fresh.load(workerName, source);
    return { client: fresh, workerName };
  };
  const stub = (
    loaded: () => Promise<Loaded>,
    reload: (
      failed: Promise<Loaded>,
      failedClient: BridgeClient,
    ) => Promise<Loaded>,
  ) => ({
    getEntrypoint: (name?: string) => entrypoint(loaded, reload, name ?? null),
    dispose(): void {},
    [Symbol.dispose](): void {},
  });
  const cached = new Map<string, Promise<Loaded>>();
  const resetClient = (failed: BridgeClient) => {
    // Another stub may have replaced a lost client already: the new one is kept.
    if (failed !== client && !client.dead) return;
    // Hub lost our client (idle eviction or workerd restart): a brand-new BridgeClient gives
    // fresh client.id (avoiding stale env.LOADER isolate reuse) and empty #early (avoiding
    // stream-ID collisions when Hub restarts client.next at 1).
    const old = client;
    client = new BridgeClient(reach);
    cached.clear();
    old.drop();
  };
  const getOrLoad = (
    id: string,
    getCode: () => WorkerdCode | Promise<WorkerdCode>,
  ): Promise<Loaded> => {
    let loaded = cached.get(id);
    if (loaded === undefined) {
      const target = client;
      loaded = Promise.resolve(getCode()).then((code) =>
        loadAs(target, `get-${id}`, code),
      );
      loaded.then(
        // (Loaded on a fresh client: replacing the old one emptied the cache.)
        (made) => {
          if (made.client === client && !cached.has(id))
            cached.set(id, loaded!);
        },
        () => {
          if (cached.get(id) === loaded) cached.delete(id);
        },
      );
      cached.set(id, loaded);
    }
    return loaded;
  };
  return {
    load(code: WorkerdCode) {
      const loadName = `load-${next++}`;
      let current = loadAs(client, loadName, code);
      current.catch(() => {});
      return stub(
        () => current,
        (failed, failedClient) => {
          if (current === failed) {
            resetClient(failedClient);
            current = loadAs(client, loadName, code);
            current.catch(() => {});
          }
          return current;
        },
      );
    },
    get(id: string, getCode: () => WorkerdCode | Promise<WorkerdCode>) {
      const pending = getOrLoad(id, getCode);
      return stub(
        () => cached.get(id) ?? pending,
        (failed, failedClient) => {
          resetClient(failedClient);
          if (cached.get(id) === failed) cached.delete(id);
          return getOrLoad(id, getCode);
        },
      );
    },
  };
}
