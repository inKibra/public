// Outbound WebSockets from a cell (docs/environments.md, "Outbound
// WebSockets"): `new WebSocket(url)`, and Cloudflare's other form,
// `fetch(url, { headers: { Upgrade: 'websocket' } })` with the socket on
// `response.webSocket`.
//
// A cell has no network. The node opens the connection for it
// (`connect()`, plain or TLS), and this file speaks the WebSocket protocol
// (RFC 6455) over that stream, in the cell. So a WebSocket has what a
// cell's socket has: the namespace's `outbound` hosts decide where it may
// go; opening it and every frame sent are outputs, held until the cell's
// writes before them are durable, in the order sent; and what the peer
// sends resumes the cell through its input gate.
//
// While it is open the cell's environment does not rest. A release ends it
// (the cell moves to the new release's code, which never had the socket),
// unless the namespace holds releases for its cells' sockets
// (`sockets: { onRelease: 'hold' }`). A node that dies takes it too, as a
// Durable Object's eviction does on Cloudflare: the application connects
// again.

import { createHash, randomBytes } from 'node:crypto';
import { connect as tcpConnect } from 'node:net';
import { addressOf, socketOver } from '../cell/node-sockets';
import { connect as tlsConnect } from 'node:tls';
import type { Duplex } from 'node:stream';
import type { CellSocket, SocketAddress, SocketOptions } from '../cell/sockets';

/** How the connection is made: a cell's `connect()`. */
export type Connect = (
  address: SocketAddress,
  options?: SocketOptions,
) => CellSocket;

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
/** The most one message may be, whole (Cloudflare's limit). */
const MAX_MESSAGE = 32 * 1024 * 1024;
const MAX_HANDSHAKE = 64 * 1024;
const encoder = new TextEncoder();

/**
 * Where the node's operator routes URLs (`INKIBRA_CELL_OUTBOUND_REWRITE`
 * on the node, told to its cell processes: `https://api.example=http://127.0.0.1:1/x`,
 * comma-separated): a harness's stand-in for a provider that the code
 * names by a fixed host. A `fetch` is told its route by the node; a
 * WebSocket is the cell's own connection, so its URL is routed here, by
 * the same prefixes (`wss:` as `https:`, `ws:` as `http:`).
 */
function routed(url: URL): URL {
  const routes = process.env.CELL_OUTBOUND_REWRITE;
  if (routes === undefined || routes === '') return url;
  const tls = url.protocol === 'wss:' || url.protocol === 'https:';
  const asked = `${tls ? 'https:' : 'http:'}${url.href.slice(url.protocol.length)}`;
  for (const pair of routes.split(',')) {
    const at = pair.indexOf('=');
    if (at <= 0) continue;
    const from = pair.slice(0, at);
    if (asked.startsWith(from))
      return new URL(`${pair.slice(at + 1)}${asked.slice(from.length)}`);
  }
  return url;
}

type Target = { address: string; tls: boolean; host: string; path: string };
function targetOf(asked: URL): Target {
  const url = routed(asked);
  const tls = url.protocol === 'wss:' || url.protocol === 'https:';
  if (!tls && url.protocol !== 'ws:' && url.protocol !== 'http:')
    throw new SyntaxError(
      `a WebSocket's URL is ws: or wss:, not ${url.protocol}`,
    );
  const port = url.port === '' ? (tls ? 443 : 80) : Number(url.port);
  return {
    address: `${url.hostname}:${port}`,
    tls,
    host: url.port === '' ? url.hostname : url.host,
    path: `${url.pathname}${url.search}`,
  };
}

/** One frame, masked as a client's must be. */
function frame(opcode: number, payload: Uint8Array): Uint8Array {
  const length = payload.length;
  const header = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const out = new Uint8Array(header + 4 + length);
  out[0] = 0x80 | opcode;
  if (length < 126) out[1] = 0x80 | length;
  else if (length < 65536) {
    out[1] = 0x80 | 126;
    out[2] = length >>> 8;
    out[3] = length & 0xff;
  } else {
    out[1] = 0x80 | 127;
    new DataView(out.buffer).setBigUint64(2, BigInt(length));
  }
  const mask = randomBytes(4);
  out.set(mask, header);
  for (let i = 0; i < length; i++)
    out[header + 4 + i] = (payload[i] as number) ^ (mask[i & 3] as number);
  return out;
}

const closePayload = (code: number | undefined, reason: string): Uint8Array => {
  if (code === undefined) return new Uint8Array(0);
  const text = encoder.encode(reason);
  const out = new Uint8Array(2 + text.length);
  out[0] = code >>> 8;
  out[1] = code & 0xff;
  out.set(text, 2);
  return out;
};

/** What arrived, appended to and read from the front. */
class Inbox {
  #chunks: Uint8Array[] = [];
  #length = 0;
  push(chunk: Uint8Array): void {
    this.#chunks.push(chunk);
    this.#length += chunk.length;
  }
  get length(): number {
    return this.#length;
  }
  /** The first `n` bytes, left in place. */
  peek(n: number): Uint8Array {
    const first = this.#chunks[0];
    if (first !== undefined && first.length >= n) return first.subarray(0, n);
    const out = new Uint8Array(n);
    let at = 0;
    for (const chunk of this.#chunks) {
      const take = Math.min(chunk.length, n - at);
      out.set(chunk.subarray(0, take), at);
      at += take;
      if (at === n) break;
    }
    return out;
  }
  take(n: number): Uint8Array {
    const out = this.peek(n).slice();
    let left = n;
    while (left > 0) {
      const first = this.#chunks[0] as Uint8Array;
      if (first.length <= left) {
        this.#chunks.shift();
        left -= first.length;
      } else {
        this.#chunks[0] = first.subarray(left);
        left = 0;
      }
    }
    this.#length -= n;
    return out;
  }
}

type Answer = { status: number; headers: [string, string][]; rest: Uint8Array };
/** The peer's answer to the upgrade request: its status line and headers, and what followed them. */
function parseAnswer(bytes: Uint8Array): Answer | undefined {
  let end = -1;
  for (let i = 3; i < bytes.length; i++)
    if (
      bytes[i] === 10 &&
      bytes[i - 1] === 13 &&
      bytes[i - 2] === 10 &&
      bytes[i - 3] === 13
    ) {
      end = i + 1;
      break;
    }
  if (end < 0) return undefined;
  const [statusLine = '', ...lines] = new TextDecoder()
    .decode(bytes.subarray(0, end - 4))
    .split('\r\n');
  const status = Number(
    /^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1] ?? Number.NaN,
  );
  if (!Number.isInteger(status))
    throw new Error(
      `the peer did not answer as HTTP: ${JSON.stringify(statusLine.slice(0, 80))}`,
    );
  const headers: [string, string][] = [];
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon > 0)
      headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
  return { status, headers, rest: bytes.subarray(end) };
}

type MessageData = string | ArrayBuffer | Blob;
type Listener = ((event: Event) => void) | null;
const TAKES_HEADERS = Symbol('headers');
const REFUSED = Symbol('refused');
const FAILED = Symbol('failed');
type Upgrade = {
  [TAKES_HEADERS]?: [string, string][];
  [REFUSED]?: (answer: Answer) => void;
  /** Why the upgrade failed, told at once (its error event waits for `accept()`). */
  [FAILED]?: (message: string) => void;
};

/** A `WebSocket` class over `connect`. */
export function outboundWebSocket(connect: Connect) {
  return class OutboundWebSocket extends EventTarget {
    static readonly CONNECTING = CONNECTING;
    static readonly OPEN = OPEN;
    static readonly CLOSING = CLOSING;
    static readonly CLOSED = CLOSED;
    readonly CONNECTING = CONNECTING;
    readonly OPEN = OPEN;
    readonly CLOSING = CLOSING;
    readonly CLOSED = CLOSED;
    readonly url: string;
    protocol = '';
    readonly extensions = '';
    readyState: number = CONNECTING;
    binaryType: 'arraybuffer' | 'blob' = 'arraybuffer';
    bufferedAmount = 0;
    onopen: Listener = null;
    onmessage: Listener = null;
    onclose: Listener = null;
    onerror: Listener = null;
    #writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
    #socket: CellSocket | undefined;
    /** Events kept until the application has a way to hear them (`accept()` on an upgraded fetch's socket). */
    #held: Event[] | undefined;
    #accepted = false;
    #sentClose = false;
    /** Resolves with whether the socket opened (an upgraded fetch waits for it). */
    readonly opened: Promise<boolean>;
    #settleOpened: (opened: boolean) => void = () => {};

    constructor(url: string | URL, protocols?: string | string[] | Upgrade) {
      super();
      const parsed = new URL(url);
      if (parsed.hash !== '')
        throw new SyntaxError("a WebSocket's URL has no fragment");
      const target = targetOf(parsed);
      parsed.protocol = target.tls ? 'wss:' : 'ws:';
      this.url = parsed.href;
      const upgrade =
        typeof protocols === 'object' && !Array.isArray(protocols)
          ? protocols
          : undefined;
      const offered =
        typeof protocols === 'string'
          ? [protocols]
          : Array.isArray(protocols)
            ? protocols
            : [];
      // An upgraded fetch's socket says nothing until `accept()`.
      if (upgrade !== undefined) this.#held = [];
      this.opened = new Promise((resolve) => {
        this.#settleOpened = resolve;
      });
      this.#run(target, offered, upgrade).catch((error: unknown) => {
        upgrade?.[FAILED]?.(
          error instanceof Error ? error.message : String(error),
        );
        this.#fail(error);
      });
    }

    #emit(event: Event): void {
      if (this.#held !== undefined) {
        this.#held.push(event);
        return;
      }
      const handler =
        this[
          `on${event.type}` as 'onopen' | 'onmessage' | 'onclose' | 'onerror'
        ];
      try {
        handler?.call(this, event);
      } catch (error) {
        console.error(`WebSocket on${event.type}:`, error);
      }
      this.dispatchEvent(event);
    }

    /** Cloudflare's: the application is ready for this socket's events. */
    accept(): void {
      if (this.#held === undefined || this.#accepted) return;
      this.#accepted = true;
      // What was kept is given once the code that accepted has finished
      // its turn: a listener it adds after `accept()` hears what came
      // before it, as on Workers (a media Worker accepts its provider's
      // socket, then listens). What arrives meanwhile waits behind it.
      queueMicrotask(() => {
        const held = this.#held ?? [];
        this.#held = undefined;
        for (const event of held) this.#emit(event);
      });
    }

    #ended(code: number, reason: string, wasClean: boolean): void {
      if (this.readyState === CLOSED) return;
      this.readyState = CLOSED;
      this.#settleOpened(false);
      void this.#socket?.close().catch(() => {});
      this.#emit(new CloseEvent('close', { code, reason, wasClean }));
    }

    #fail(error: unknown): void {
      if (this.readyState === CLOSED) return;
      const message = error instanceof Error ? error.message : String(error);
      this.#emit(Object.assign(new Event('error'), { message, error }));
      this.#ended(1006, '', false);
    }

    #write(bytes: Uint8Array): void {
      const writer = this.#writer;
      if (writer === undefined) return;
      this.bufferedAmount += bytes.length;
      // Each frame is one write: one output, released in order. A cell's
      // socket takes it at once, so a frame waits for the storage writes
      // made before it was sent and not for those made after.
      const sent = this.#socket?.send?.(bytes) ?? writer.write(bytes);
      sent.then(
        () => {
          this.bufferedAmount -= bytes.length;
        },
        (error: unknown) => this.#fail(error),
      );
    }

    async #run(
      target: Target,
      offered: string[],
      upgrade: Upgrade | undefined,
    ): Promise<void> {
      const socket = connect(target.address, {
        secureTransport: target.tls ? 'on' : 'off',
        websocket: true,
      });
      this.#socket = socket;
      await socket.opened;
      const writer = socket.writable.getWriter();
      const key = randomBytes(16).toString('base64');
      const own = new Set([
        'host',
        'upgrade',
        'connection',
        'sec-websocket-key',
        'sec-websocket-version',
        'sec-websocket-extensions',
        'content-length',
      ]);
      const passed = (upgrade?.[TAKES_HEADERS] ?? []).filter(
        ([name]) => !own.has(name.toLowerCase()),
      );
      const protocols = [
        ...offered,
        ...passed
          .filter(([name]) => name.toLowerCase() === 'sec-websocket-protocol')
          .flatMap(([, value]) => value.split(',').map((p) => p.trim())),
      ];
      const lines = [
        `GET ${target.path} HTTP/1.1`,
        `Host: ${target.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...(protocols.length === 0
          ? []
          : [`Sec-WebSocket-Protocol: ${protocols.join(', ')}`]),
        ...passed
          .filter(([name]) => name.toLowerCase() !== 'sec-websocket-protocol')
          .map(([name, value]) => `${name}: ${value.replace(/[\r\n]/g, ' ')}`),
      ];
      await writer.write(encoder.encode(`${lines.join('\r\n')}\r\n\r\n`));
      const reader = socket.readable.getReader();
      const inbox = new Inbox();
      let answer: Answer | undefined;
      while (answer === undefined) {
        const { done, value } = await reader.read();
        if (done)
          throw new Error('the peer closed the connection before it answered');
        inbox.push(value);
        if (inbox.length > MAX_HANDSHAKE)
          throw new Error("the peer's answer to the upgrade is too long");
        answer = parseAnswer(inbox.peek(inbox.length));
      }
      const header = (name: string) =>
        answer.headers.find(([n]) => n.toLowerCase() === name)?.[1];
      if (answer.status !== 101) {
        // Not an upgrade: an ordinary answer, which an upgraded fetch returns as it is.
        const refused = upgrade?.[REFUSED];
        if (refused === undefined)
          throw new Error(`the peer answered ${answer.status}, not 101`);
        refused(answer);
        this.readyState = CLOSED;
        this.#settleOpened(false);
        void socket.close().catch(() => {});
        return;
      }
      if (
        header('sec-websocket-accept') !==
        createHash('sha1')
          .update(key + GUID)
          .digest('base64')
      )
        throw new Error(
          "the peer's Sec-WebSocket-Accept does not answer this request",
        );
      const chosen = header('sec-websocket-protocol') ?? '';
      if (chosen !== '' && !protocols.includes(chosen))
        throw new Error(
          `the peer chose a protocol that was not offered: ${chosen}`,
        );
      this.protocol = chosen;
      this.#writer = writer;
      this.readyState = OPEN;
      this.#settleOpened(true);
      this.#emit(new Event('open'));
      // The frames that follow, as they arrive.
      const rest = new Inbox();
      rest.push(answer.rest);
      let message:
        { opcode: number; parts: Uint8Array[]; length: number } | undefined;
      const protocolError = (what: string) => {
        this.#closing(1002, what);
        throw new Error(what);
      };
      for (;;) {
        while (rest.length >= 2) {
          const head = rest.peek(2);
          const first = head[0] as number;
          const second = head[1] as number;
          const short = second & 0x7f;
          const headerLength = short < 126 ? 2 : short === 126 ? 4 : 10;
          if (rest.length < headerLength) break;
          const full = rest.peek(headerLength);
          const length =
            short < 126
              ? short
              : short === 126
                ? ((full[2] as number) << 8) | (full[3] as number)
                : Number(
                    new DataView(
                      full.buffer,
                      full.byteOffset,
                      full.byteLength,
                    ).getBigUint64(2),
                  );
          if ((second & 0x80) !== 0)
            protocolError('the peer sent a masked frame');
          if ((first & 0x70) !== 0)
            protocolError('the peer used an extension that was not agreed');
          if (length > MAX_MESSAGE)
            protocolError('the peer sent a frame over 32 MiB');
          if (rest.length < headerLength + length) break;
          rest.take(headerLength);
          const payload = rest.take(length);
          const final = (first & 0x80) !== 0;
          const opcode = first & 0x0f;
          if (opcode >= 8) {
            if (opcode === 9) this.#write(frame(10, payload));
            else if (opcode === 8) {
              const code =
                payload.length >= 2
                  ? ((payload[0] as number) << 8) | (payload[1] as number)
                  : 1005;
              const reason =
                payload.length > 2
                  ? new TextDecoder().decode(payload.subarray(2))
                  : '';
              // The peer's close is answered with ours, unless ours is what it answers.
              if (!this.#sentClose) {
                this.#sentClose = true;
                this.#write(
                  frame(8, payload.subarray(0, Math.min(payload.length, 2))),
                );
              }
              await this.#writer?.ready.catch(() => {});
              this.#ended(code, reason, true);
              return;
            }
            continue;
          }
          if (opcode === 0) {
            if (message === undefined)
              protocolError('the peer continued a message it had not begun');
          } else {
            if (message !== undefined)
              protocolError('the peer began a message inside another');
            message = { opcode, parts: [], length: 0 };
          }
          const current = message as {
            opcode: number;
            parts: Uint8Array[];
            length: number;
          };
          current.parts.push(payload);
          current.length += payload.length;
          if (current.length > MAX_MESSAGE)
            protocolError('the peer sent a message over 32 MiB');
          if (!final) continue;
          message = undefined;
          const whole =
            current.parts.length === 1
              ? (current.parts[0] as Uint8Array)
              : Buffer.concat(current.parts);
          if (this.readyState !== OPEN && this.readyState !== CLOSING) continue;
          const data: MessageData =
            current.opcode === 1
              ? new TextDecoder('utf-8', { fatal: true }).decode(whole)
              : this.binaryType === 'blob'
                ? new Blob([whole as Uint8Array<ArrayBuffer>])
                : (whole.buffer.slice(
                    whole.byteOffset,
                    whole.byteOffset + whole.byteLength,
                  ) as ArrayBuffer);
          this.#emit(new MessageEvent('message', { data }));
        }
        const { done, value } = await reader.read();
        if (done) {
          // The connection ended without the peer's close frame.
          this.#ended(1006, '', false);
          return;
        }
        rest.push(value);
      }
    }

    #closing(code: number | undefined, reason: string): void {
      if (this.#sentClose) return;
      this.#sentClose = true;
      this.readyState = CLOSING;
      this.#write(frame(8, closePayload(code, reason)));
    }

    send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
      if (this.readyState === CONNECTING)
        throw new DOMException(
          'the WebSocket is still connecting',
          'InvalidStateError',
        );
      if (this.readyState !== OPEN) return;
      if (typeof data === 'string')
        return this.#write(frame(1, encoder.encode(data)));
      if (data instanceof Blob) {
        // (Kept in order with what is sent after it: the write is queued when its bytes are read.)
        void data
          .arrayBuffer()
          .then((buffer) => this.#write(frame(2, new Uint8Array(buffer))));
        return;
      }
      this.#write(
        frame(
          2,
          data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        ),
      );
    }

    close(code?: number, reason = ''): void {
      if (
        code !== undefined &&
        code !== 1000 &&
        !(code >= 3000 && code <= 4999)
      )
        throw new DOMException(
          `a close code is 1000 or 3000 to 4999, not ${code}`,
          'InvalidAccessError',
        );
      if (encoder.encode(reason).length > 123)
        throw new DOMException(
          'a close reason is at most 123 bytes',
          'SyntaxError',
        );
      if (this.readyState === CLOSING || this.readyState === CLOSED) return;
      if (this.readyState === CONNECTING) {
        // Nothing was agreed yet: the connection is dropped.
        this.#ended(1006, '', false);
        return;
      }
      this.#closing(code, reason);
    }
  };
}

/**
 * A connection this process makes itself, as `connect()`'s socket: for a
 * process that has a network (a test; an app process run without a node).
 */
export const netConnect: Connect = (address, options) => {
  const { target, host, port } = addressOf(address);
  const secure = options?.secureTransport === 'on';
  const socket = secure
    ? tlsConnect({ host, port, servername: host })
    : tcpConnect({ host, port });
  return socketOver(
    target,
    secure,
    new Promise<Duplex>((resolve, reject) => {
      socket.once(secure ? 'secureConnect' : 'connect', () => resolve(socket));
      socket.once('error', reject);
    }),
  );
};

/** Whether a request asks for a WebSocket (Cloudflare's `fetch` form). */
export const asksForWebSocket = (request: Request): boolean =>
  request.headers.get('upgrade')?.toLowerCase() === 'websocket';

/**
 * `fetch(url, { headers: { Upgrade: 'websocket' } })`: a 101 response with
 * the socket on `webSocket` (the application calls `accept()`), or the
 * peer's own answer when it did not upgrade.
 */
export async function upgradeFetch(
  connect: Connect,
  request: Request,
): Promise<Response> {
  if (request.method !== 'GET')
    throw new TypeError('a WebSocket upgrade is a GET');
  let refusal: Answer | undefined;
  let failure: string | undefined;
  const Socket = outboundWebSocket(connect);
  const socket = new Socket(request.url, {
    [TAKES_HEADERS]: [...request.headers],
    [REFUSED]: (answer) => {
      refusal = answer;
    },
    [FAILED]: (message) => {
      failure = message;
    },
  });
  const opened = await socket.opened;
  if (refusal !== undefined)
    return new Response(
      refusal.status === 204 || refusal.status === 304
        ? null
        : (refusal.rest as Uint8Array<ArrayBuffer>),
      { status: refusal.status, headers: refusal.headers },
    );
  if (!opened) {
    // (Errors are kept with the socket's other events until `accept()`; this one is the fetch's to throw.)
    socket.accept();
    throw new TypeError(
      `WebSocket upgrade to ${request.url} failed${failure === undefined ? '' : `: ${failure}`}`,
    );
  }
  // A Workers bundle's `Response` keeps the `webSocket` it is given; Bun's own does not.
  const init: unknown = { status: 101, webSocket: socket };
  const response = new Response(null, init as ResponseInit);
  if ((response as { webSocket?: unknown }).webSocket !== socket)
    Object.defineProperty(response, 'webSocket', {
      value: socket,
      enumerable: true,
    });
  return response;
}

/**
 * A process's `WebSocket` and `fetch`, for a Workers bundle: `fetch` with
 * `Upgrade: websocket` answers with the socket, and `WebSocket` is the
 * class over `connect` when one is given (a cell's; an app process keeps
 * Bun's own).
 */
export function installOutboundWebSockets(
  connect: Connect,
  replaceWebSocket: boolean,
): void {
  const scope = globalThis as { WebSocket: unknown; fetch: typeof fetch };
  if (replaceWebSocket) scope.WebSocket = outboundWebSocket(connect);
  const plain = scope.fetch;
  const upgrading = (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    // (Looked at without rebuilding the request: one wrapped in another loses a form body's content type.)
    const headers =
      init?.headers !== undefined
        ? new Headers(init.headers)
        : input instanceof Request
          ? input.headers
          : undefined;
    if (headers?.get('upgrade')?.toLowerCase() !== 'websocket')
      return plain(input, init);
    return upgradeFetch(
      connect,
      input instanceof Request && init === undefined
        ? input
        : new Request(input, init),
    );
  };
  scope.fetch = Object.assign(upgrading, {
    preconnect: plain.preconnect,
  }) as typeof fetch;
}
