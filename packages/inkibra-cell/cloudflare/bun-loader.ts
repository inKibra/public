// The Worker Loader for code nobody has vouched for (docs/environments.md,
// "Worker Loader"): `env.LOADER.load(code)` and `.get(id, getCode)` run each
// loaded Worker in a Bun process of its own, which the node forks inside
// its loader sandbox (loader/bun, executor/src/loader.rs).
//
// What this process passes a loaded Worker crosses as data (JSON, tagged:
// bytes, dates, maps, sets, errors, Requests, Responses, streams), except
// what has methods (an `RpcTarget`, a service binding,
// `ctx.exports.Name({ props })`): that stays here as a *capability*, and the
// loaded Worker gets an object whose `fetch` and methods come back here
// (`cap` events) and run as this process. A capability's `fetch` that
// answers 101 with a WebSocket gives the loaded Worker a live socket: its
// frames cross both ways. The loaded code can say anything to this process
// that its bridge can, so each load has a client of its own here, which
// answers for the capabilities passed to that load, by the methods they
// have, and for nothing else.
//
// What loaded code sends back crosses the same way; a function or an
// `RpcTarget` it returns does not (Cell has no stub of loaded code).

import { CapabilityError } from '../cell/cell';
import { loopbackMethods } from './workers';

const TAG = '\u0000';
/** The longest one receive waits for events. */
const RECEIVE_MS = 20_000;
/**
 * The node ends a loaded Worker's process once nobody has asked anything of
 * it for five minutes (executor/src/loader.rs, IDLE). A call that can be
 * sent only once asks first when this client has been silent for this long.
 */
const CONFIRM_AFTER_MS = 60_000;
/** How the node names a failure to reach a loaded Worker's process (celld's bun_engine.rs). */
const UNREACHABLE = "the node's Worker Loader: ";
/** Which load a request is for: the node finds its process by it. */
export const LOAD_HEADER = 'x-cell-load';

type Reach = (request: Request) => Promise<Response>;

/** The call was refused before it ran (its process was already gone): it may always go again. */
class LoaderNotDispatched extends CapabilityError {
  override name = 'LoaderNotDispatched';
}

/**
 * The loaded Worker's process is gone: it exited, or the node had ended it
 * (`refused`: 410). A call it had accepted may have run in part. It may go
 * again only when nothing it did can have left the process, that is, when no
 * capability of this load ran since it was sent: loaded code has no other
 * way out of its sandbox, and what it held in memory went with the process.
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

/** The loaded Worker used more processor time or memory than it may: Cloudflare's words. */
class LoadExceeded extends Error {}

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
  /** Whether work it gave `waitUntil` still runs. */
  | { kind: 'background'; running: boolean }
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

/** This process's side of one loaded Worker. */
class BridgeClient {
  readonly id = crypto.randomUUID();
  readonly #reach: Reach;
  readonly #caps = new Map<
    number,
    { target: object; methods: ReadonlySet<string> }
  >();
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
  /** Streams cancelled here whose end has not come yet: what still comes of them is dropped. */
  readonly #cancelled = new Set<string>();
  readonly #earlyResults = new Map<
    number,
    Extract<Event, { kind: 'result' }>
  >();
  #outbox: unknown[] = [];
  #flushQueued = false;
  #flushing: Promise<void> = Promise.resolve();
  #pumping = false;
  #dead = false;
  #retired = false;
  #deadError: unknown = undefined;
  #sideEffects = 0;
  /** Loaded code still runs what it gave `waitUntil`: it may yet call here. */
  #background = false;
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

  /** Nobody holds this loaded Worker any more: its process ends once no call, stream or socket of it is open. */
  retire(): void {
    if (this.#retired) return;
    this.#retired = true;
    if (!this.#active()) this.#end();
  }

  #end(): void {
    if (!this.#dead) {
      this.#dead = true;
      this.#deadError = new CapabilityError(
        'the loaded Worker was disposed of',
      );
    }
    void this.#post('/drop', {}).catch(() => {});
  }

  constructor(reach: Reach) {
    this.#reach = reach;
  }

  async #post(path: string, body: unknown): Promise<unknown> {
    const response = await this.#reach(
      new Request(`http://workerd.internal${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [LOAD_HEADER]: this.id,
        },
        body: JSON.stringify(body),
      }),
    ).catch((error: unknown) => {
      // The node could not reach workerd, or its connection ended before an answer.
      if (error instanceof Error && error.message.includes(UNREACHABLE))
        throw new LoaderLost(error.message, false);
      throw error;
    });
    this.#heard = performance.now();
    if (response.ok) return response.json();
    const said = await response.text();
    // The node ended it for using too much: the Worker's own failure.
    if (response.status === 507) throw new LoadExceeded(said);
    const message = `${UNREACHABLE}${response.status} ${said}`;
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
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, this.encode(v)]),
      );
    }
    // Anything with methods stays here: the loaded Worker gets a capability.
    const id = this.#nextCap++;
    const methods = methodsOf(value as object);
    this.#caps.set(id, { target: value as object, methods: new Set(methods) });
    return { [TAG]: 'c', id, methods };
  }

  decode(value: Encoded): unknown {
    if (Array.isArray(value)) return value.map((v) => this.decode(v));
    if (value === null || typeof value !== 'object') return value;
    const tagged = value as Record<string, unknown>;
    const kind = tagged[TAG];
    if (kind === undefined) {
      // (Properties are defined, never assigned: loaded code may name one `__proto__`.)
      return Object.fromEntries(
        Object.entries(tagged).map(([k, v]) => [k, this.decode(v)]),
      );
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
      cancel: () => {
        this.#streams.delete(id);
        this.#cancelled.add(id);
        this.#queue({ kind: 'cancel', stream: id });
      },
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
                if (!(error instanceof LoadExceeded))
                  console.error(
                    'Worker Loader: a message to loaded code was lost:',
                    error,
                  );
                this.#fail(error);
              },
            ),
      );
    });
  }

  // ---- loads and calls --------------------------------------------------------------------

  async load(code: Record<string, unknown>): Promise<void> {
    const { env, modules, globalOutbound, ...rest } = code;
    await this.#post('/load', {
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
      this.#post('/call', { entrypoint, method, args: encoded }).then(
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
      this.#calls.size > 0 ||
      this.#sockets.size > 0 ||
      this.#streams.size > 0 ||
      this.#background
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
        if (this.#retired && !this.#dead) this.#end();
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
    // What this process was sending the loaded Worker goes nowhere now.
    for (const reader of this.#sending.values())
      void reader.cancel(error).catch(() => {});
    this.#sending.clear();
    this.#background = false;
    // Disposed of while it was busy: its process may be there still.
    if (this.#retired) this.#end();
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
        if (this.#cancelled.has(event.stream)) return;
        if (!this.#streams.has(event.stream)) {
          this.#hold(event);
          return;
        }
        this.#streams.get(event.stream)?.enqueue(fromB64(event.data));
        return;
      case 'end': {
        if (this.#cancelled.delete(event.stream)) return;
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
      case 'background':
        this.#background = event.running;
        return;
      case 'cancel':
        this.#sideEffects++;
        void this.#sending
          .get(event.stream)
          ?.cancel()
          .catch(() => {});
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
      const passed = this.#caps.get(event.cap);
      if (passed === undefined)
        throw new CapabilityError('the loaded Worker has no such capability');
      const target = passed.target as Record<
        string,
        (...args: unknown[]) => unknown
      >;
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
      // (By the methods it was passed with: never `constructor` or what a prototype adds.)
      if (!passed.methods.has(event.method))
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
export type LoadedWorkerCode = {
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, unknown>;
  env?: Record<string, unknown>;
  globalOutbound?: unknown;
  limits?: { cpuMs?: number; subRequests?: number };
};
type GetCode = () => LoadedWorkerCode | Promise<LoadedWorkerCode>;

/** The process a loaded Worker is in now: another when that one was lost. */
type Held = { client: Promise<BridgeClient> | undefined };

// A loaded Worker nobody holds any more has its process ended.
const forgotten = new FinalizationRegistry<Held>((held) => retire(held));
const retire = (held: Held) =>
  void held.client?.then((client) => client.retire()).catch(() => {});

/** One loaded Worker: its code, and the process it runs in. */
class LoadedWorker {
  /** Those with a call running: held here, since the call itself does not keep one from being collected. */
  static readonly #calling = new Map<LoadedWorker, number>();
  readonly #held: Held = { client: undefined };
  readonly #reach: Reach;
  readonly #code: GetCode;

  constructor(reach: Reach, code: GetCode) {
    this.#reach = reach;
    this.#code = code;
    forgotten.register(this, this.#held, this);
  }

  #loaded(): Promise<BridgeClient> {
    if (this.#held.client === undefined) {
      const loading = (async () => {
        const code = await this.#code();
        const client = new BridgeClient(this.#reach);
        try {
          await client.load(code as unknown as Record<string, unknown>);
        } catch (error) {
          // The node may have given it a process already.
          client.retire();
          throw error;
        }
        return client;
      })();
      this.#held.client = loading;
      // One that did not load is tried again by the next call.
      loading.catch(() => {
        if (this.#held.client === loading) this.#held.client = undefined;
      });
    }
    return this.#held.client;
  }

  /** The Worker in another process, unless another call has already replaced the lost one. */
  async #reloaded(lost: BridgeClient): Promise<BridgeClient> {
    const held = this.#held.client;
    const now = await held?.catch(() => undefined);
    // (Two calls may wait here for the same lost one: the first replaces it.)
    if (now === lost && this.#held.client === held) {
      this.#held.client = undefined;
      lost.retire();
    }
    return this.#loaded();
  }

  /** Starts loading; a failure is the first call's to report. */
  start(): this {
    this.#loaded().catch(() => {});
    return this;
  }

  async call(
    entrypoint: string | null,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    const calling = LoadedWorker.#calling;
    calling.set(this, (calling.get(this) ?? 0) + 1);
    try {
      const again = replayable(args);
      let client = await this.#loaded();
      if (!again) await client.confirm();
      if (client.dead) client = await this.#reloaded(client);
      const effectsBefore = client.sideEffects;
      try {
        return await client.call(entrypoint, method, args);
      } catch (error) {
        // Once more, in another process: a call that never ran, or one lost
        // with its process before any capability ran. (The count is the
        // load's: another call's capability also stops this one's retry.)
        const effectless =
          error instanceof LoaderNotDispatched ||
          (client.lostWith(error) && client.sideEffects === effectsBefore);
        if (!effectless || !again) throw error;
        return await (
          await this.#reloaded(client)
        ).call(entrypoint, method, args);
      }
    } finally {
      const left = (calling.get(this) ?? 1) - 1;
      if (left === 0) calling.delete(this);
      else calling.set(this, left);
    }
  }

  dispose(): void {
    forgotten.unregister(this);
    retire(this.#held);
  }
}

/** A loaded Worker's entrypoint: `fetch`, and its methods by name. */
function entrypoint(
  worker: LoadedWorker,
  name: string | null,
): Record<string, (...args: unknown[]) => Promise<unknown>> & {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
} {
  return new Proxy({} as ReturnType<typeof entrypoint>, {
    get: (_target, method) => {
      if (typeof method !== 'string' || method === 'then') return undefined;
      if (method === 'fetch')
        // (A request with a body is sent once: it is not kept, or teed, for a retry.)
        return async (input: RequestInfo | URL, init?: RequestInit) =>
          (await worker.call(name, '$fetch', [
            new Request(input, init),
          ])) as Response;
      return (...args: unknown[]) => worker.call(name, method, args);
    },
  });
}

/** `env.LOADER` over the node's loader sandbox, reached through `reach`. */
export function bunLoaderBinding(reach: Reach) {
  const stub = (worker: LoadedWorker) => ({
    getEntrypoint: (name?: string) => entrypoint(worker, name ?? null),
    dispose: () => worker.dispose(),
    [Symbol.dispose]: () => worker.dispose(),
  });
  // Kept by id, as Cloudflare's `get` does; the node ends the process of one long unused.
  const kept = new Map<string, LoadedWorker>();
  return {
    load: (code: LoadedWorkerCode) =>
      stub(new LoadedWorker(reach, () => code).start()),
    get(id: string, getCode: GetCode) {
      let worker = kept.get(id);
      if (worker === undefined) {
        worker = new LoadedWorker(reach, getCode).start();
        kept.set(id, worker);
      }
      return {
        ...stub(worker),
        // (Others may hold the same id.)
        dispose(): void {},
        [Symbol.dispose](): void {},
      };
    },
  };
}
