// The Worker Loader's side in the process that runs one loaded Worker
// (docs/environments.md, "Worker Loader"). Its caller, a Cell process, asks
// through the node, one request at a time; the loaded code reaches the
// caller only as the caller's requests allow:
//
//   POST /load      {code}                      -> {}
//   POST /call      {entrypoint, method, args}  -> {call}
//   POST /send      {messages}                  -> {}
//   POST /receive   {waitMs}                    -> {events}
//
// A value crosses as JSON with tagged objects (cloudflare/bun-loader.ts
// encodes it the same way). An object with methods in the load's env or a
// call's arguments is a *capability*: the loaded code gets an object whose
// `fetch` and methods come back to the caller as `cap` events, and wait for
// its `answer`. A Response with a WebSocket, and a stream, cross as frames.
//
// The loaded code shares this process, so nothing here is a boundary: it
// can say anything to its caller that this file can. The caller holds it to
// the capabilities it passed this load, and the sandbox to the rest.

import { setWorkerEnv, workerExports } from '../../cloudflare/workers';
import {
  installWorkersGlobals,
  WebSocketPair,
} from '../../cloudflare/websockets';
import { materialize, type LoadedModules } from './modules';

const TAG = '\u0000';
type Encoded = unknown;
type Tagged = Record<string, unknown>;
type Message = Record<string, unknown> & { kind: string };
type Socket = {
  accept(): void;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: never) => void): void;
};

const toB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const fromB64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
const toError = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));

/** A loaded Worker serves no client itself: both ends of every pair it makes are its own. */
class LocalPair extends WebSocketPair {
  constructor() {
    super();
    this[0].makeLocal();
    this[1].makeLocal();
  }
}

/** Workers' globals, in the template: every fork has them. */
export function installGlobals(): void {
  installWorkersGlobals();
  (globalThis as { WebSocketPair?: unknown }).WebSocketPair = LocalPair;
}

/** Cloudflare's words for a Worker loaded with `globalOutbound: null`. */
const NO_OUTBOUND =
  "This worker is not permitted to access the internet via global functions like fetch(). It must use capabilities (such as bindings in 'env') to talk to the outside world.";

/** How long `waitUntil` keeps the caller listening, as on Cloudflare. */
const BACKGROUND_MS = 30_000;

type Code = {
  mainModule: string;
  modules: Record<string, unknown>;
  compatibilityFlags?: string[];
  compatibilityDate?: string;
  env?: Record<string, Encoded>;
  globalOutbound?: Encoded;
};

/** One loaded Worker, and what crosses between it and its caller. */
export class Bridge {
  readonly #scratch: string;
  #modules: LoadedModules | undefined;
  #main: Promise<Record<string, unknown>> | undefined;
  #env: Record<string, unknown> = {};
  #events: Message[] = [];
  #wake: (() => void) | undefined;
  #next = 1;
  readonly #answers = new Map<
    number,
    { resolve(value: Encoded): void; reject(error: unknown): void }
  >();
  readonly #streams = new Map<
    string,
    ReadableStreamDefaultController<Uint8Array>
  >();
  readonly #reading = new Map<
    string,
    ReadableStreamDefaultReader<Uint8Array>
  >();
  /** Each stream being read, until it has ended. */
  readonly #sending = new Set<Promise<void>>();
  /** Messages for a stream or a socket that came before it was made here. */
  readonly #early = new Map<string, Message[]>();
  /** Streams cancelled here whose end has not come yet: what still comes of them is dropped. */
  readonly #cancelled = new Set<string>();
  readonly #sockets = new Map<string, Socket>();
  /** How many of `waitUntil`'s promises are pending. */
  #background = 0;

  constructor(scratch: string) {
    this.#scratch = scratch;
  }

  async handle(path: string, body: Record<string, unknown>): Promise<unknown> {
    switch (path) {
      case '/load':
        this.#load(body.code as Code);
        return {};
      case '/call': {
        const call = this.#next++;
        void this.#run(call, body);
        return { call };
      }
      case '/send':
        for (const message of body.messages as Message[])
          this.#message(message);
        return {};
      case '/receive': {
        if (this.#events.length === 0)
          await new Promise<void>((done) => {
            const timer = setTimeout(
              done,
              Math.min((body.waitMs as number | undefined) ?? 20_000, 25_000),
            );
            this.#wake = () => {
              clearTimeout(timer);
              done();
            };
          });
        this.#wake = undefined;
        return { events: this.#events.splice(0) };
      }
      default:
        throw new Error(`no such route ${path}`);
    }
  }

  // ---- the Worker ---------------------------------------------------------------------

  #load(code: Code): void {
    if (this.#modules !== undefined)
      throw new Error('this process already holds a loaded Worker');
    this.#modules = materialize(this.#scratch, code, (value) =>
      this.#decode(value),
    );
    for (const [name, value] of Object.entries(code.env ?? {}))
      this.#env[name] = this.#decode(value);
    setWorkerEnv(this.#env);
    const outbound =
      code.globalOutbound === null
        ? undefined
        : (this.#decode(code.globalOutbound) as {
            fetch(request: Request): Promise<Response>;
          });
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (outbound === undefined) throw new Error(NO_OUTBOUND);
        return outbound.fetch(new Request(input, init));
      },
      { preconnect: () => {} },
    );
  }

  /** The main module, evaluated at the first call; one that throws is not evaluated again. */
  #imported(): Promise<Record<string, unknown>> {
    if (this.#modules === undefined) throw new Error('nothing is loaded');
    this.#main ??= this.#modules.main();
    return this.#main;
  }

  /** `ctx.waitUntil`: the caller listens on until `work` ends, or `BACKGROUND_MS` after its call was `answered` (when that was). */
  #inBackground(work: Promise<unknown>, answered: Promise<number>): void {
    if (this.#background++ === 0)
      this.#push({ kind: 'background', running: true });
    const ended = Promise.resolve(work).catch((error) => console.error(error));
    let timer: Timer | undefined;
    let over = false;
    const late = answered.then(
      (at) =>
        new Promise<void>((done) => {
          if (!over)
            timer = setTimeout(done, at + BACKGROUND_MS - performance.now());
        }),
    );
    void Promise.race([ended, late]).then(() => {
      over = true;
      clearTimeout(timer);
      if (--this.#background === 0)
        this.#push({ kind: 'background', running: false });
    });
  }

  async #run(call: number, body: Record<string, unknown>): Promise<void> {
    const answered = Promise.withResolvers<number>();
    try {
      const main = await this.#imported();
      const name = (body.entrypoint as string | null) ?? 'default';
      const method = body.method as string;
      const exported = main[name];
      if (exported === undefined)
        throw new TypeError(`Worker has no such entrypoint: ${name}`);
      const ctx = {
        props: {},
        exports: workerExports,
        waitUntil: (work: Promise<unknown>) =>
          this.#inBackground(work, answered.promise),
        passThroughOnException() {},
      };
      const args = this.#decode(body.args ?? []) as unknown[];
      const isClass = typeof exported === 'function';
      const target = (
        isClass
          ? new (exported as new (ctx: unknown, env: unknown) => object)(
              ctx,
              this.#env,
            )
          : exported
      ) as Record<string, (...args: unknown[]) => unknown>;
      const member = method === '$fetch' ? 'fetch' : method;
      if (typeof target[member] !== 'function')
        throw new TypeError(
          method === '$fetch'
            ? 'Handler does not export a fetch() function.'
            : `The RPC receiver does not implement the method "${method}".`,
        );
      const value = await target[member](
        ...(method === '$fetch' && !isClass ? [args[0], this.#env, ctx] : args),
      );
      const before = new Set(this.#sending);
      this.#push({ kind: 'result', call, value: this.#encode(value) });
      // (Whole once the streams in it have ended too.)
      void Promise.all(
        [...this.#sending].filter((stream) => !before.has(stream)),
      ).then(() => answered.resolve(performance.now()));
    } catch (error) {
      answered.resolve(performance.now());
      this.#push({
        kind: 'result',
        call,
        error: this.#encode(toError(error)),
      });
    }
  }

  #push(event: Message): void {
    this.#events.push(event);
    this.#wake?.();
  }

  // ---- values -------------------------------------------------------------------------

  #decode(value: Encoded): unknown {
    if (Array.isArray(value)) return value.map((v) => this.#decode(v));
    if (value === null || typeof value !== 'object') return value;
    const tagged = value as Tagged;
    switch (tagged[TAG]) {
      case undefined:
        return Object.fromEntries(
          Object.entries(tagged).map(([k, v]) => [k, this.#decode(v)]),
        );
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
            this.#decode(k),
            this.#decode(v),
          ]),
        );
      case 's':
        return new Set((tagged.v as Encoded[]).map((v) => this.#decode(v)));
      case 'r':
        return new RegExp(tagged.source as string, tagged.flags as string);
      case 'e':
        return Object.assign(new Error(tagged.message as string), {
          name: tagged.name,
          stack: tagged.stack,
        });
      case 'c':
        return this.#capability(
          tagged.id as number,
          (tagged.methods as string[] | undefined) ?? [],
        );
      case 'S':
        return this.#inbound(tagged.id as string);
      case 'q':
        return new Request(tagged.url as string, {
          method: tagged.method as string,
          headers: tagged.headers as [string, string][],
          body: this.#body(tagged.body),
          ...({ duplex: 'half' } as object),
        });
      case 'p':
        return new Response(this.#body(tagged.body), {
          status: tagged.status as number,
          statusText: tagged.statusText as string,
          headers: tagged.headers as [string, string][],
        });
      default:
        throw new TypeError(`unknown value kind ${String(tagged[TAG])}`);
    }
  }

  #body(value: Encoded): BodyInit | null {
    return value === null ? null : (this.#decode(value) as BodyInit);
  }

  #encode(value: unknown): Encoded {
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
    if (typeof value === 'function')
      throw new TypeError('a function from loaded code cannot cross to Cell');
    if (typeof value === 'symbol')
      throw new TypeError('a symbol from loaded code cannot cross to Cell');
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
        v: [...value].map(([k, v]) => [this.#encode(k), this.#encode(v)]),
      };
    if (value instanceof Set)
      return { [TAG]: 's', v: [...value].map((v) => this.#encode(v)) };
    if (value instanceof ReadableStream)
      return { [TAG]: 'S', id: this.#outbound(value) };
    if (value instanceof Request)
      return {
        [TAG]: 'q',
        url: value.url,
        method: value.method,
        headers: [...value.headers],
        body: this.#sentBody(value.body),
      };
    if (value instanceof Response) {
      // (Refused, not lost: without its socket the caller would hold a dead connection.)
      if ((value as { webSocket?: unknown }).webSocket)
        throw new TypeError(
          'a loaded Worker cannot answer with a WebSocket on Cell: accept it in the Worker that loads this one',
        );
      return {
        [TAG]: 'p',
        status: value.status,
        statusText: value.statusText,
        headers: [...value.headers],
        body: this.#sentBody(value.body),
      };
    }
    if (Array.isArray(value)) return value.map((v) => this.#encode(v));
    return Object.fromEntries(
      Object.entries(value as object).map(([k, v]) => [k, this.#encode(v)]),
    );
  }

  #sentBody(body: ReadableStream<Uint8Array> | null): Encoded {
    return body === null ? null : { [TAG]: 'S', id: this.#outbound(body) };
  }

  /** A stream the caller sends: filled by its `chunk` messages. */
  #inbound(id: string): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#streams.set(id, controller);
        this.#catchUp(id);
      },
      cancel: () => {
        this.#streams.delete(id);
        this.#cancelled.add(id);
        this.#push({ kind: 'cancel', stream: id });
      },
    });
  }

  /** A stream the caller receives: read here, sent as `chunk` events. */
  #outbound(stream: ReadableStream<Uint8Array>): string {
    const id = `h${this.#next++}`;
    const reader = stream.getReader();
    this.#reading.set(id, reader);
    const sending = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const bytes =
            typeof value === 'string'
              ? new TextEncoder().encode(value)
              : new Uint8Array(value);
          this.#push({ kind: 'chunk', stream: id, data: toB64(bytes) });
        }
        this.#push({ kind: 'end', stream: id });
      } catch (error) {
        this.#push({ kind: 'end', stream: id, error: toError(error).message });
      } finally {
        this.#reading.delete(id);
      }
    })();
    this.#sending.add(sending);
    void sending.then(() => this.#sending.delete(sending));
    return id;
  }

  // ---- what the caller sends ------------------------------------------------------------

  #hold(id: string, message: Message): void {
    const early = this.#early.get(id) ?? [];
    early.push(message);
    this.#early.set(id, early);
  }

  #catchUp(id: string): void {
    const early = this.#early.get(id) ?? [];
    this.#early.delete(id);
    for (const message of early) this.#message(message);
  }

  #message(message: Message): void {
    switch (message.kind) {
      case 'answer': {
        const waiting = this.#answers.get(message.id as number);
        this.#answers.delete(message.id as number);
        if ('error' in message) waiting?.reject(this.#decode(message.error));
        else waiting?.resolve(message.value);
        return;
      }
      case 'chunk':
      case 'end': {
        const id = message.stream as string;
        if (this.#cancelled.has(id)) {
          if (message.kind === 'end') this.#cancelled.delete(id);
          return;
        }
        const controller = this.#streams.get(id);
        if (controller === undefined) return this.#hold(id, message);
        if (message.kind === 'chunk') {
          controller.enqueue(fromB64(message.data as string));
          return;
        }
        this.#streams.delete(id);
        if (message.error === undefined) controller.close();
        else controller.error(new Error(message.error as string));
        return;
      }
      case 'cancel':
        void this.#reading
          .get(message.stream as string)
          ?.cancel()
          .catch(() => {});
        return;
      case 'ws':
      case 'ws-close': {
        const id = message.ws as string;
        const socket = this.#sockets.get(id);
        if (socket === undefined) return this.#hold(id, message);
        if (message.kind === 'ws') {
          socket.send(
            typeof message.text === 'string'
              ? message.text
              : fromB64(message.bytes as string),
          );
          return;
        }
        this.#sockets.delete(id);
        const code = message.code as number;
        socket.close(
          code === 1005 || code === 1006 ? 1000 : code,
          (message.reason as string | undefined) ?? '',
        );
      }
    }
  }

  // ---- capabilities -----------------------------------------------------------------------

  /** An object of the caller's: `fetch` and its methods, each answered by the caller. */
  #capability(cap: number, methods: string[]): object {
    const ask = (method: string, args: unknown[]) => {
      const id = this.#next++;
      const answered = new Promise<Encoded>((resolve, reject) =>
        this.#answers.set(id, { resolve, reject }),
      );
      this.#push({ kind: 'cap', id, cap, method, args: this.#encode(args) });
      return answered;
    };
    const made: Record<string, unknown> = {};
    for (const name of methods)
      made[name] = async (...args: unknown[]) =>
        this.#decode(await ask(name, args));
    made.fetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<unknown> => {
      const answered = await ask('$fetch', [new Request(input, init)]);
      const ws = (answered as { ws?: string } | null)?.ws;
      return ws === undefined ? this.#decode(answered) : this.#upgraded(ws);
    };
    return made;
  }

  /** A WebSocket the caller holds the other end of: its frames cross as messages. */
  #upgraded(ws: string): Response {
    const pair = new LocalPair();
    const mine = pair[1] as unknown as Socket;
    mine.accept();
    this.#sockets.set(ws, mine);
    mine.addEventListener('message', ((event: MessageEvent) =>
      this.#push(
        typeof event.data === 'string'
          ? { kind: 'ws', ws, text: event.data }
          : {
              kind: 'ws',
              ws,
              bytes: toB64(new Uint8Array(event.data as ArrayBuffer)),
            },
      )) as never);
    mine.addEventListener('close', ((event: CloseEvent) => {
      if (!this.#sockets.delete(ws)) return;
      this.#push({
        kind: 'ws-close',
        ws,
        code: event.code,
        reason: event.reason,
      });
    }) as never);
    this.#catchUp(ws);
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
    } as unknown as ResponseInit);
  }
}
