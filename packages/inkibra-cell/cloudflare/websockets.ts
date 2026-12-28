// WebSockets for Durable Objects on Cell (docs/environments.md,
// "WebSockets"): `WebSocketPair`, `state.acceptWebSocket`, `getWebSockets`
// and the hibernation handlers, over the native pieces.
//
// The client's connection is held by the app process of the node the client
// reached, never by the cell. A cell that accepts a socket keeps only its
// handle, in its own database (`cloudflare_sockets`), with its tags and
// attachment. So the cell can stop between frames (a frame starts it again,
// and `getWebSockets()` finds the socket in the table), and it can move to
// another node while the client stays connected.
//
// - **The app process** (a Worker): a request with `Upgrade: websocket`
//   that it sends to a Durable Object carries a handle. If the object
//   accepts, the Worker's response upgrades the client's connection, and
//   from then on each client frame is a call to the cell
//   (`webSocketMessage`), in order.
// - **The cell**: `ws.send()` is an output like any other: the gate releases
//   it once the cell's writes before it are durable, in the order sent, and
//   the node that holds the socket writes it.

import { CellCacheStorage } from './cache';
import { connect } from '../cell/sockets';
import { installOutboundWebSockets, netConnect } from './outbound-websocket';
import { AsyncLocalStorage } from 'node:async_hooks';
import { deserialize, serialize } from 'bun:jsc';
import {
  CapabilityError,
  type CellContext,
  type SocketFrame,
  appSockets,
  socketSend,
} from '../cell/cell';

/** On a request to a cell: the handle its sender holds the client's connection under. */
export const SOCKET_HEADER = 'x-cell-socket';
/** On a cell's answer: it accepted the socket. */
export const ACCEPTED_HEADER = 'x-cell-socket-accepted';

const TABLE = 'cloudflare_sockets';
const TABLE_DDL = `CREATE TABLE IF NOT EXISTS ${TABLE} (socket TEXT PRIMARY KEY, tags TEXT NOT NULL, attachment TEXT, hibernatable INTEGER NOT NULL) WITHOUT ROWID`;

type Row = {
  socket: string;
  tags: string;
  attachment: string | null;
  hibernatable: number;
};

/** The request a cell is answering: its socket handle, and whether the cell accepted it. */
const requests = new AsyncLocalStorage<{
  handle: string | undefined;
  accepted: boolean;
  /** Accepted with `accept()`: the cell has it in memory only. */
  listening: boolean;
  sockets: CellSockets;
}>();

/** On a cell's acceptance: how it took the socket (`ACCEPTED_HEADER`'s value). */
export const ACCEPTED_LISTENING = 'listening';
/** A holder's question, as a frame: does the cell still have this socket? Nothing is delivered. */
const STILL_THERE = 'still-there';

const toFrame = (data: string | ArrayBuffer | ArrayBufferView): SocketFrame =>
  typeof data === 'string'
    ? { kind: 'text', data }
    : {
        kind: 'binary',
        data: Buffer.from(
          data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        ).toString('base64'),
      };
const fromFrame = (frame: SocketFrame): string | ArrayBuffer => {
  if (frame.kind === 'text') return frame.data;
  const bytes = Buffer.from(frame.data, 'base64');
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
};

/** Workers' limit on a socket's serialized attachment. */
export const ATTACHMENT_LIMIT = 16_384;
const encodeAttachment = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const bytes = new Uint8Array(serialize(value) as ArrayBufferLike);
  if (bytes.byteLength > ATTACHMENT_LIMIT)
    throw new Error(
      `A WebSocket 'attachment' cannot be larger than ${ATTACHMENT_LIMIT} bytes.'attachment' was ${bytes.byteLength} bytes.`,
    );
  return `jsc:${Buffer.from(bytes).toString('base64')}`;
};
/** A stored attachment: structured clone (`jsc:`), or JSON as releases before kept it. */
const decodeAttachment = (stored: string | null): unknown =>
  stored === null
    ? null
    : stored.startsWith('jsc:')
      ? deserialize(Buffer.from(stored.slice(4), 'base64'))
      : JSON.parse(stored);

/** `WebSocketRequestResponsePair`: a request message and the reply the runtime sends without waking the object. */
export class WebSocketRequestResponsePair {
  constructor(
    readonly request: string,
    readonly response: string,
  ) {}
}

/**
 * Pairs made while this is set are *local*: both ends stay in this process
 * (an object answering a fetch from its own cell, as a Worker Loader's
 * capability does), and what one end sends the other hears, as a pair's
 * ends do on Workers.
 */
export const localSockets = new AsyncLocalStorage<true>();

/** One end of a `WebSocketPair`. The server end, once accepted, is a client's connection. */
export class CellWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = 0;
  /** The socket's handle and the cell that accepted it. */
  #bound: { handle: string; sockets: CellSockets } | undefined;
  /** The other end of its `WebSocketPair`. */
  peer: CellWebSocket | undefined;
  /**
   * Accepted by a Worker's own handler, in the app process (a media
   * Worker's dictation socket): the client's connection is this process's,
   * and the socket is this object. What is sent before the client's
   * upgrade is done waits for it.
   */
  #own:
    { client: ClientSocket | undefined; waiting: SocketFrame[] } | undefined;
  /** Accepted with `accept()`: its events are this object's, while the cell runs. */
  listening = false;
  tags: string[] = [];
  #attachment: unknown = null;
  /** A local pair's end: what arrives before `accept()` waits for it. */
  #local: { accepted: boolean; waiting: Event[] } | undefined;

  /** Makes this end one of a local pair (WebSocketPair does, under `localSockets`). */
  makeLocal(): void {
    this.#local = { accepted: false, waiting: [] };
    this.readyState = 1;
  }

  /** A local pair's end hears its peer. */
  #hear(event: Event): void {
    if (this.#local === undefined) return;
    if (event.type === 'close') this.readyState = 3;
    if (!this.#local.accepted) this.#local.waiting.push(event);
    else this.dispatchEvent(event);
  }

  bind(
    handle: string,
    sockets: CellSockets,
    tags: string[],
    attachment: unknown,
  ): void {
    this.#bound = { handle, sockets };
    this.tags = tags;
    this.#attachment = attachment;
    this.readyState = 1;
  }

  get handle(): string | undefined {
    return this.#bound?.handle;
  }

  /** The Workers API without hibernation: this cell handles the socket's events itself, while it runs. */
  accept(): void {
    if (this.#local !== undefined) {
      if (this.#local.accepted) return;
      this.#local.accepted = true;
      this.listening = true;
      for (const event of this.#local.waiting.splice(0))
        this.dispatchEvent(event);
      return;
    }
    const request = requests.getStore();
    if (request === undefined) {
      // Not a cell answering a request: a Worker's handler, in the app
      // process, keeping the socket itself.
      if (appSockets() === undefined)
        throw new CapabilityError('WebSocket.accept(): outside a request');
      if (this.#own === undefined) {
        this.#own = { client: undefined, waiting: [] };
        this.readyState = 1;
        this.listening = true;
      }
      return;
    }
    request.sockets.accept(this, [], false);
    this.listening = true;
  }

  /** Whether a Worker's own handler accepted it (the app process holds it as this object). */
  get own(): boolean {
    return this.#own !== undefined;
  }

  /** The client's upgrade is done: what the Worker sent meanwhile goes out. */
  attach(client: ClientSocket): void {
    if (this.#own === undefined) return;
    this.#own.client = client;
    for (const frame of this.#own.waiting.splice(0)) write(client, frame);
  }

  /** The client's frame, or its leaving. */
  deliver(event: Event): void {
    if (event.type === 'close') this.readyState = 3;
    this.dispatchEvent(event);
  }

  #out(frame: SocketFrame): void {
    if (this.#own === undefined) return;
    if (this.#own.client === undefined) this.#own.waiting.push(frame);
    else write(this.#own.client, frame);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.#local !== undefined) {
      if (this.readyState !== 1) throw new TypeError('the WebSocket is closed');
      // (A copy, as a frame is.)
      const copied =
        typeof data === 'string'
          ? data
          : (data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            ).slice().buffer;
      const peer = this.peer;
      queueMicrotask(() => {
        if (peer !== undefined)
          peer.#hear(new MessageEvent('message', { data: copied }));
      });
      return;
    }
    if (this.#own !== undefined) {
      if (this.readyState !== 1) throw new TypeError('the WebSocket is closed');
      this.#out(toFrame(data));
      return;
    }
    if (this.#bound === undefined)
      throw new TypeError('the WebSocket is not accepted');
    if (this.readyState !== 1) throw new TypeError('the WebSocket is closed');
    socketSend(this.#bound.handle, toFrame(data));
  }

  close(code = 1000, reason = ''): void {
    if (this.#local !== undefined) {
      if (this.readyState !== 1) return;
      this.readyState = 3;
      const peer = this.peer;
      queueMicrotask(() => {
        if (peer !== undefined)
          peer.#hear(new CloseEvent('close', { code, reason, wasClean: true }));
        this.dispatchEvent(
          new CloseEvent('close', { code, reason, wasClean: true }),
        );
      });
      return;
    }
    if (this.#own !== undefined) {
      if (this.readyState !== 1) return;
      this.readyState = 3;
      this.#out({ kind: 'close', code, data: reason });
      return;
    }
    if (this.#bound === undefined || this.readyState !== 1) return;
    this.readyState = 3;
    socketSend(this.#bound.handle, { kind: 'close', code, data: reason });
    this.#bound.sockets.forget(this.#bound.handle);
  }

  /**
   * Kept with the socket in the cell's database, as on Workers: a
   * structured clone, at most ATTACHMENT_LIMIT bytes serialized.
   */
  serializeAttachment(value: unknown): void {
    const stored = encodeAttachment(value);
    this.#attachment = stored;
    this.#bound?.sockets.attach(this.#bound.handle, stored);
  }

  /** The attachment as stored (`serializeAttachment`), or null. */
  get storedAttachment(): string | null {
    return (this.#attachment as string | null) ?? null;
  }

  /** A fresh copy each time, as on Workers. */
  deserializeAttachment(): unknown {
    return decodeAttachment(this.#attachment as string | null);
  }

  /** When the object's auto-response last answered this socket (`getWebSocketAutoResponseTimestamp`). */
  autoResponded: Date | null = null;
}

export class WebSocketPair {
  readonly 0: CellWebSocket = new CellWebSocket();
  readonly 1: CellWebSocket = new CellWebSocket();
  constructor() {
    this[0].peer = this[1];
    this[1].peer = this[0];
    if (localSockets.getStore() === true) {
      this[0].makeLocal();
      this[1].makeLocal();
    }
  }
}

/** A Durable Object's hibernation handlers. */
type SocketHandlers = {
  webSocketMessage?(ws: CellWebSocket, message: string | ArrayBuffer): unknown;
  webSocketClose?(
    ws: CellWebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): unknown;
};

/** The client sockets one cell has accepted. */
export class CellSockets {
  readonly #live = new Map<string, CellWebSocket>();
  #ready = false;

  constructor(
    private readonly ctx: Pick<CellContext, 'sqlite'>,
    private readonly handlers: () => SocketHandlers,
  ) {}

  /** Runs a request to the cell with its socket handle in scope; `accepted` after says whether the cell took it. */
  run<T>(
    handle: string | undefined,
    work: () => Promise<T>,
  ): Promise<{ value: T; accepted: boolean; listening: boolean }> {
    const store = { handle, accepted: false, listening: false, sockets: this };
    return requests.run(store, async () => ({
      value: await work(),
      accepted: store.accepted,
      listening: store.listening,
    }));
  }

  #table(create: boolean): boolean {
    if (this.#ready) return true;
    const { sqlite } = this.ctx;
    if (
      !create &&
      sqlite
        .query<{ n: number }>(
          "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name = ?1",
        )
        .get(TABLE)?.n === 0
    )
      return false;
    sqlite.run(TABLE_DDL);
    this.#ready = true;
    return true;
  }

  accept(ws: CellWebSocket, tags: string[], hibernatable: boolean): void {
    const request = requests.getStore();
    if (request?.handle === undefined)
      throw new CapabilityError(
        'acceptWebSocket: this request is not a WebSocket upgrade from a client',
      );
    if (ws.handle !== undefined)
      throw new TypeError('the WebSocket is already accepted');
    this.#table(true);
    // An attachment serialized before the socket was accepted is kept (GitSpace's relay does that).
    const attachment = ws.storedAttachment;
    this.ctx.sqlite
      .query(
        `INSERT INTO ${TABLE} (socket, tags, attachment, hibernatable) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (socket) DO UPDATE SET tags = excluded.tags, attachment = excluded.attachment, hibernatable = excluded.hibernatable`,
      )
      .run(
        request.handle,
        JSON.stringify(tags),
        attachment,
        hibernatable ? 1 : 0,
      );
    ws.bind(request.handle, this, tags, attachment);
    this.#live.set(request.handle, ws);
    request.accepted = true;
    request.listening = !hibernatable;
  }

  #of(row: Row): CellWebSocket {
    let ws = this.#live.get(row.socket);
    if (ws === undefined) {
      ws = new CellWebSocket();
      ws.bind(
        row.socket,
        this,
        JSON.parse(row.tags) as string[],
        row.attachment,
      );
      this.#live.set(row.socket, ws);
    }
    return ws;
  }

  /** `state.getWebSockets(tag)`: the hibernatable sockets the cell holds, from its database. */
  list(tag?: string): CellWebSocket[] {
    if (!this.#table(false)) return [];
    return this.ctx.sqlite
      .query<Row>(
        `SELECT socket, tags, attachment, hibernatable FROM ${TABLE} WHERE hibernatable = 1 ORDER BY socket`,
      )
      .all()
      .map((row) => this.#of(row))
      .filter((ws) => tag === undefined || ws.tags.includes(tag));
  }

  attach(handle: string, stored: string | null): void {
    if (this.#table(false))
      this.ctx.sqlite
        .query(`UPDATE ${TABLE} SET attachment = ?2 WHERE socket = ?1`)
        .run(handle, stored);
  }

  /** `state.setWebSocketAutoResponse(pair)`: requests answered without the object's handler. */
  autoResponse: WebSocketRequestResponsePair | undefined;

  forget(handle: string): void {
    this.#live.delete(handle);
    if (this.#table(false))
      this.ctx.sqlite
        .query(`DELETE FROM ${TABLE} WHERE socket = ?1`)
        .run(handle);
  }

  #find(handle: string): CellWebSocket | undefined {
    const live = this.#live.get(handle);
    if (live !== undefined) return live;
    if (!this.#table(false)) return undefined;
    const row = this.ctx.sqlite
      .query<Row>(
        `SELECT socket, tags, attachment, hibernatable FROM ${TABLE} WHERE socket = ?1`,
      )
      .get(handle);
    // A socket accepted with `accept()` lived in the cell's memory: after a restart nothing answers for it.
    if (row === null || row.hibernatable === 0) {
      if (row !== null) this.forget(handle);
      return undefined;
    }
    return this.#of(row);
  }

  /** A frame from the client. `false`: the cell does not know the socket (its holder closes it). */
  async message(handle: string, frame: SocketFrame): Promise<boolean> {
    const ws = this.#find(handle);
    if (ws === undefined) return false;
    // (The holder's question: answered by the socket being here.)
    if ((frame.kind as string) === STILL_THERE) return true;
    const data = fromFrame(frame);
    // The auto-response: answered for the object, its handler not run (hibernatable sockets only, as on Workers).
    if (
      !ws.listening &&
      this.autoResponse !== undefined &&
      data === this.autoResponse.request
    ) {
      ws.send(this.autoResponse.response);
      ws.autoResponded = new Date();
      return true;
    }
    if (ws.listening) ws.dispatchEvent(new MessageEvent('message', { data }));
    else await this.handlers().webSocketMessage?.(ws, data);
    return true;
  }

  async closed(
    handle: string,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<boolean> {
    const ws = this.#find(handle);
    if (ws === undefined) return false;
    ws.readyState = 3;
    this.forget(handle);
    if (ws.listening)
      ws.dispatchEvent(new CloseEvent('close', { code, reason, wasClean }));
    else await this.handlers().webSocketClose?.(ws, code, reason, wasClean);
    return true;
  }
}

// ---- the app process: holding the client's connection --------------------------

/** On a Worker's 101 response: the socket a cell accepted, and how to reach that cell. */
export type HeldSocket = {
  handle: string;
  call(method: string, args: unknown[]): Promise<unknown>;
  /**
   * The cell took it with `accept()`: it is in the cell's memory, and gone
   * when the cell's process, or its node, is. The holder asks after it.
   */
  listening?: boolean;
};

/**
 * How often the holder asks a cell whether it still has a socket it took
 * with `accept()`. On Cloudflare such a socket closes with its object. Here
 * the client's connection is held by the node the client reached, which may
 * not be the cell's: when the cell's node died the client heard nothing
 * until it next sent a frame (a call's control socket, with the app only
 * listening, stayed open on a call that was gone). A hibernatable socket is
 * not asked after: its cell may sleep, and knows the socket when it wakes.
 */
const STILL_THERE_MS = 10_000;

const HELD = Symbol.for('inkibra-cell.cloudflare.held-socket');

/** A handle for a client's upgrade this process is about to forward to a cell; `undefined` where sockets cannot be held. */
export function newSocketHandle(): string | undefined {
  const sockets = appSockets();
  return sockets === undefined
    ? undefined
    : `${sockets.holder}|${crypto.randomUUID()}`;
}

/** The 101 a namespace stub answers when the cell accepted the socket. */
export function acceptedResponse(
  held: HeldSocket,
  headers: [string, string][] = [],
): Response {
  return new Response(null, {
    status: 101,
    headers,
    webSocket: { [HELD]: held },
  } as unknown as ResponseInit);
}

/** The headers of a Worker's 101 that the client's handshake carries (the subprotocol it chose, cookies). */
export function upgradeHeaders(response: Response): Headers {
  const headers = new Headers();
  for (const [name, value] of response.headers) {
    const lower = name.toLowerCase();
    if (
      ![
        'upgrade',
        'connection',
        'sec-websocket-accept',
        'content-length',
        'transfer-encoding',
      ].includes(lower)
    )
      headers.append(name, value);
  }
  return headers;
}

/**
 * The server end of a pair a Worker's own handler accepted, when its
 * response carries the pair's other end: the app process then holds the
 * client's connection as that object (no cell is behind it).
 */
export function ownSocket(response: Response): CellWebSocket | undefined {
  const socket = (response as { webSocket?: unknown }).webSocket;
  if (!(socket instanceof CellWebSocket)) return undefined;
  return socket.peer?.own === true ? socket.peer : undefined;
}

/** The socket a Worker's response carries, if a cell accepted one. */
export function heldSocket(response: Response): HeldSocket | undefined {
  const socket = (response as { webSocket?: { [HELD]?: HeldSocket } | null })
    .webSocket;
  return socket?.[HELD];
}

type ClientSocket = {
  send(data: string | Uint8Array): unknown;
  close(code?: number, reason?: string): unknown;
  data: {
    held: HeldSocket;
    queue: Promise<unknown>;
    asking?: ReturnType<typeof setInterval>;
    /** A Worker's own socket (`ownSocket`): its frames are events on this object. */
    own?: CellWebSocket;
  };
};

/** The client connections this app process holds, and what cells sent them before they were open. */
const clients = new Map<string, ClientSocket>();
const early = new Map<string, SocketFrame[]>();
let listening = false;

const write = (client: ClientSocket, frame: SocketFrame) => {
  if (frame.kind === 'close') client.close(frame.code ?? 1000, frame.data);
  else
    client.send(
      frame.kind === 'text' ? frame.data : Buffer.from(frame.data, 'base64'),
    );
};

/** `Bun.serve`'s `websocket` handlers: each client frame is a call to the cell that accepted the socket, in order. */
export const socketRelay = {
  open(client: ClientSocket) {
    const sockets = appSockets();
    const { handle } = client.data.held;
    if (client.data.own !== undefined) {
      clients.set(handle, client);
      sockets?.count(clients.size);
      client.data.own.attach(client);
      return;
    }
    for (const frame of early.get(handle) ?? []) write(client, frame);
    early.delete(handle);
    clients.set(handle, client);
    sockets?.count(clients.size);
    const { held } = client.data;
    if (held.listening === true)
      client.data.asking = setInterval(() => {
        client.data.queue = client.data.queue
          .then(() =>
            held.call('__ws_message', [
              held.handle,
              { kind: STILL_THERE, data: '' },
            ]),
          )
          .then((answer) => {
            if ((answer as { known?: boolean } | null)?.known === false)
              client.close(1011, 'the object no longer holds this socket');
          })
          // (Not reached just now, a node being replaced: asked again.)
          .catch(() => {});
      }, STILL_THERE_MS);
  },
  message(client: ClientSocket, message: string | Buffer) {
    const { held } = client.data;
    if (client.data.own !== undefined) {
      const data =
        typeof message === 'string'
          ? message
          : (message.buffer.slice(
              message.byteOffset,
              message.byteOffset + message.byteLength,
            ) as ArrayBuffer);
      client.data.own.deliver(new MessageEvent('message', { data }));
      return;
    }
    const frame = toFrame(
      typeof message === 'string' ? message : new Uint8Array(message),
    );
    client.data.queue = client.data.queue
      .then(() => held.call('__ws_message', [held.handle, frame]))
      .then((answer) => {
        if ((answer as { known?: boolean } | null)?.known === false)
          client.close(1011, 'the object no longer holds this socket');
      })
      .catch((error) => {
        console.error('websocket message:', error);
        client.close(1011, 'the object did not take the message');
      });
  },
  close(client: ClientSocket, code: number, reason: string) {
    const { held } = client.data;
    clearInterval(client.data.asking);
    clients.delete(held.handle);
    appSockets()?.count(clients.size);
    if (client.data.own !== undefined) {
      client.data.own.deliver(
        new CloseEvent('close', { code, reason, wasClean: code !== 1006 }),
      );
      return;
    }
    client.data.queue = client.data.queue
      // A connection that dropped without a close frame (1006) did not close cleanly.
      .then(() =>
        held.call('__ws_close', [held.handle, code, reason, code !== 1006]),
      )
      .catch(() => {});
  },
};

/** Between a cell's acceptance and the client's upgrade here: frames the cell sends are kept for the open. */
export function expectSocket(handle: string): void {
  const sockets = appSockets();
  if (!listening && sockets !== undefined) {
    listening = true;
    sockets.onFrame((socket, frame) => {
      const open = clients.get(socket);
      if (open !== undefined) write(open, frame);
      // Sent as the cell accepted, before the upgrade finished here.
      else early.get(socket)?.push(frame);
    });
  }
  early.set(handle, []);
  setTimeout(() => early.delete(handle), 30_000).unref();
}

// ---- Workers globals -------------------------------------------------------------

const INSTALLED = Symbol.for('inkibra-cell.cloudflare.globals');

/** Workers' `IdentityTransformStream`: what is written is what is read. */
class IdentityTransformStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor() {
    super();
  }
}

/** Workers' `FixedLengthStream`: an identity stream that must carry exactly `length` bytes. */
class FixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(length: number | bigint) {
    const expected = Number(length);
    let seen = 0;
    super({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > expected)
          controller.error(
            new TypeError(
              'Attempt to write too many bytes through a FixedLengthStream.',
            ),
          );
        else controller.enqueue(chunk);
      },
      flush(controller) {
        if (seen !== expected)
          controller.error(
            new TypeError(
              'FixedLengthStream did not see all expected bytes before close().',
            ),
          );
      },
    });
  }
}

/**
 * What a Workers bundle expects of its platform and Bun does not have:
 * `WebSocketPair`, `IdentityTransformStream`, `FixedLengthStream`, `caches`, and a
 * `Response` that keeps the `webSocket` it was constructed with (as on
 * Workers, `response.webSocket`).
 */
/**
 * Workers' `scheduler.wait(delay, { signal })`: resolves after `delay` ms using
 * `globalThis.setTimeout` (so inside a cell executor it inherits `executor/shim.ts`'s
 * invocation-gate timer tracking) and rejects if `options.signal` aborts.
 */
function schedulerWait(
  delay: number,
  options?: { signal?: AbortSignal },
): Promise<void> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'),
    );
  }
  const ms = Math.max(0, Number(delay) || 0);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(
        signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'),
      );
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function installWorkersGlobals(): void {
  const scope = globalThis as {
    [INSTALLED]?: boolean;
    WebSocketPair?: unknown;
    WebSocketRequestResponsePair?: unknown;
    IdentityTransformStream?: unknown;
    FixedLengthStream?: unknown;
    caches?: unknown;
    scheduler?: unknown;
    Response: typeof Response;
  };
  if (scope[INSTALLED] === true) return;
  scope[INSTALLED] = true;
  scope.WebSocketPair = WebSocketPair;
  scope.WebSocketRequestResponsePair = WebSocketRequestResponsePair;
  scope.IdentityTransformStream ??= IdentityTransformStream;
  scope.FixedLengthStream ??= FixedLengthStream;
  // Workers' Cache API, kept in this process (cache.ts).
  scope.caches ??= new CellCacheStorage();
  // Workers' Scheduler API (`scheduler.wait(ms, { signal })`).
  scope.scheduler ??= { wait: schedulerWait };
  const Native = scope.Response;
  class WorkersResponse extends Native {
    constructor(body?: BodyInit | null, init?: ResponseInit) {
      super(body, init);
      // Bun sets a FormData or Blob body's content type when the headers are
      // first read, and loses it if `.body` is read first (Workers keeps it
      // either way: `{ body: r.body, contentType: r.headers.get(...) }`).
      void this.headers;
      Object.defineProperty(this, 'webSocket', {
        value: (init as { webSocket?: unknown } | undefined)?.webSocket ?? null,
        enumerable: true,
      });
    }
    // Responses Bun makes itself (a fetch's, `Response.json`) are responses too.
    static override [Symbol.hasInstance](value: unknown): boolean {
      return Function.prototype[Symbol.hasInstance].call(Native, value);
    }
  }
  scope.Response = WorkersResponse as unknown as typeof Response;
  // Outbound WebSockets (outbound-websocket.ts). A cell has no network:
  // its `WebSocket` and upgraded `fetch` go through the node, by
  // `connect()`.
  // (A process on a node, a cell's or a Worker's app, has `connect()`: its
  // sockets are streams the node carries. Without one, a test's, the
  // process connects itself.)
  const inCell =
    (globalThis as Record<symbol, unknown>)[
      Symbol.for('inkibra-cell.sockets')
    ] !== undefined;
  installOutboundWebSockets(inCell ? connect : netConnect, inCell);
}
