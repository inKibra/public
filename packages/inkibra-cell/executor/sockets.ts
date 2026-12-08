// `connect()` (Workers' `cloudflare:sockets`) on Cell (spike 8): outbound TCP
// through the host, like the mediated fetch. The executor has no network;
// the host opens the connection and writes every chunk only after the
// output gate released it (the writes before it durable, the cell still
// owned), in order. What the peer sends back is a delivery through the
// input gate for the invocation that last wrote to the socket: on a
// request/response protocol (Postgres) that is the one awaiting the reply.
//
// The stream is plain bytes. TLS, when the application asks for it
// (`secureTransport`, `startTls()`), is made in this process over that
// stream (cell/node-sockets.ts): the host carries ciphertext.

import { CapabilityError, fromWire } from './cell';
import {
  duplexOver,
  type PlainConnect,
  type Resume,
} from '../cell/node-sockets';
import type { CellSocket } from '../cell/sockets';
import { carryWs, loopbackEndpoint, type Proxy } from '../cell/ws-carry';
import { connect as netConnect } from 'node:net';
import type { Duplex } from 'node:stream';
import { connectOverSockets, routeSockets } from '../cell/native-sockets';
import { type IoContext, io, registerDiagnostics } from './io';
import { fromBase64, toBase64, type WireError } from './protocol';

export type SocketHost = {
  /** Sends a request and resolves with the host's `socket-result`, through the input gate. */
  request(
    message: Record<string, unknown> & { t: string },
  ): Promise<{ ok: boolean; sid?: number; error?: WireError }>;
  send(message: Record<string, unknown> & { t: string }): void;
  /** The directory, as this process sees it, of its channel to the host (where the host makes a connection's own socket). */
  readonly socketDir?: string;
};

type Open = {
  controller: ReadableStreamDefaultController<Uint8Array>;
  /** The invocation the next delivery of data belongs to. */
  reader: IoContext;
  closed: { resolve: () => void; reject: (error: unknown) => void };
  /** Diagnostics (spike 13): when it opened, last wrote and last heard back. */
  life: {
    opened: number;
    lastWrite: number | null;
    lastData: number | null;
    writes: number;
    chunks: number;
  };
};

export class SocketHub {
  readonly #open = new Map<number, Open>();
  /** Sockets the peer ended that this side has not closed yet. */
  readonly #ended = new Set<number>();
  constructor(private readonly host: SocketHost) {
    registerDiagnostics('sockets', () => {
      const now = Date.now();
      const ago = (at: number | null) =>
        at === null ? null : Math.round((now - at) / 1000);
      return [...this.#open].map(([sid, socket]) => ({
        sid,
        reader: socket.reader.invocation,
        age_s: ago(socket.life.opened),
        last_write_s: ago(socket.life.lastWrite),
        last_data_s: ago(socket.life.lastData),
        writes: socket.life.writes,
        chunks: socket.life.chunks,
        // A write the peer has not answered: on Postgres, a query waiting for its reply.
        awaiting_reply:
          socket.life.lastWrite !== null &&
          (socket.life.lastData === null ||
            socket.life.lastData < socket.life.lastWrite),
      }));
    });
  }

  /**
   * Ends a socket on this side: its readable ends, `closed` resolves, and
   * the host is told to close it. Workers' `close()` resolves `closed` itself;
   * here it waited for a `socket-end` the host never sends after a
   * `socket-close` (it aborts the socket's reader), so postgres.js, which
   * frees a connection only on its `close` event, kept every connection it
   * closed for idleness as busy. A construct's pool of 2 ran out after two
   * idle timeouts, and its next transaction waited forever: the soak's
   * alarms hung until their 15-minute deadline (spike 13).
   */
  #finish(sid: number): void {
    const socket = this.#open.get(sid);
    if (socket === undefined) {
      // The peer ended it first: the host still holds its side, to write on.
      if (this.#ended.delete(sid)) this.host.send({ t: 'socket-close', sid });
      return;
    }
    this.#open.delete(sid);
    this.host.send({ t: 'socket-close', sid });
    try {
      socket.controller.close();
    } catch {
      // Already closed or cancelled.
    }
    socket.closed.resolve();
  }

  /**
   * A connection the cell's runtime holds itself: the host connects, where
   * the namespace may, and makes a socket beside this process's channel
   * that leads to it. The bytes do not cross the channel; what the cell
   * writes there is its output, gated by the host as it arrives.
   */
  async place(
    target: string,
    options?: { websocket?: boolean; container?: number; node?: string },
  ): Promise<{ path: string }> {
    const beside = this.host.socketDir;
    if (beside === undefined)
      throw new CapabilityError('direct sockets are off in this process');
    const reply = await this.host.request({
      t: 'socket-open',
      address: target,
      direct: true,
      ...(options?.websocket === true ? { websocket: true } : {}),
      ...(options?.container === undefined
        ? {}
        : { container: options.container }),
      ...(options?.node === undefined ? {} : { node: options.node }),
    });
    if (!reply.ok || reply.sid === undefined)
      throw reply.error === undefined
        ? new Error(`connect ${target} failed`)
        : fromWire(reply.error);
    return { path: `${beside}/direct-${reply.sid}.sock` };
  }

  /** A dropped cell's socket: closed on the host; nothing in the cell reads it any more. */
  abandon(sid: number): void {
    this.#finish(sid);
  }

  /** The host's unsolicited `socket-data` and `socket-end` messages. */
  receive(message: {
    t: string;
    sid: number;
    data?: string;
    error?: string | null;
  }): void {
    const socket = this.#open.get(message.sid);
    if (socket === undefined) return;
    const deliver = io().resumeFor(socket.reader, () => {
      if (message.t === 'socket-data' && message.data !== undefined) {
        socket.life.lastData = Date.now();
        socket.life.chunks += 1;
        try {
          socket.controller.enqueue(fromBase64(message.data));
        } catch {
          // The application cancelled the readable side.
        }
        return;
      }
      this.#open.delete(message.sid);
      // What the host still holds, until this side closes too. (A TLS
      // session's close arrives as bytes and then this end, in either
      // order with the code's own `close()`: without the record, a close
      // that came second told the host nothing, and the connection stayed
      // counted as open, its environment awake.)
      this.#ended.add(message.sid);
      // The host sends `error: null` for a clean end. Spike 13: that read as
      // an error (only `undefined` was clean), so every clean close rejected
      // `closed`, and code chained on it (postgres.js's `socket.closed.then`)
      // rejected unhandled, which ends the Bun process: all its cells,
      // mid-call ("the executor stopped before it replied").
      const failed = message.error !== undefined && message.error !== null;
      try {
        if (failed)
          socket.controller.error(new Error(message.error ?? undefined));
        else socket.controller.close();
      } catch {
        // Already closed or cancelled.
      }
      if (failed) socket.closed.reject(new Error(message.error ?? undefined));
      else socket.closed.resolve();
    });
    deliver();
  }

  connect(
    address: string | { hostname: string; port: number },
    options?: {
      secureTransport?: string;
      allowHalfOpen?: boolean;
      websocket?: boolean;
      container?: number;
      node?: string;
    },
  ) {
    const target =
      typeof address === 'string'
        ? address
        : `${address.hostname}:${address.port}`;
    let resolveClosed!: () => void;
    let rejectClosed!: (error: unknown) => void;
    const closed = new Promise<void>((resolve, reject) => {
      resolveClosed = resolve;
      rejectClosed = reject;
    });
    closed.catch(() => {});
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
    });
    const opener = io().current();
    const opened = this.host
      .request({
        t: 'socket-open',
        address: target,
        ...(options?.websocket === true ? { websocket: true } : {}),
        ...(options?.container === undefined
          ? {}
          : { container: options.container }),
        ...(options?.node === undefined ? {} : { node: options.node }),
      })
      .then((reply) => {
        if (!reply.ok || reply.sid === undefined) {
          const error =
            reply.error === undefined
              ? new Error(`connect ${target} failed`)
              : fromWire(reply.error);
          rejectClosed(error);
          throw error;
        }
        this.#open.set(reply.sid, {
          controller,
          reader: opener,
          closed: { resolve: resolveClosed, reject: rejectClosed },
          life: {
            opened: Date.now(),
            lastWrite: null,
            lastData: null,
            writes: 0,
            chunks: 0,
          },
        });
        return reply.sid;
      });
    opened.catch(() => {});
    const write = async (chunk: Uint8Array) => {
      const sid = await opened;
      const socket = this.#open.get(sid);
      if (socket === undefined) throw new Error('the socket is closed');
      socket.reader = io().current();
      socket.life.lastWrite = Date.now();
      socket.life.writes += 1;
      const reply = await this.host.request({
        t: 'socket-write',
        sid,
        data: toBase64(chunk),
      });
      if (!reply.ok)
        throw reply.error === undefined
          ? new Error('socket write failed')
          : fromWire(reply.error);
    };
    const close = async () => {
      const sid = await opened.catch(() => undefined);
      if (sid === undefined) return;
      this.#finish(sid);
    };
    const writable = new WritableStream<Uint8Array>({
      write: (chunk) =>
        write(
          chunk instanceof Uint8Array
            ? chunk
            : new Uint8Array(chunk as ArrayBuffer),
        ),
      close: () => close(),
      abort: () => close(),
    });
    // A connection refused rejects `opened`; code that never awaits it must
    // not leave a rejection nobody handled (spike 13).
    const openedInfo = opened.then(() => ({
      remoteAddress: target,
      localAddress: '',
    }));
    openedInfo.catch(() => {});
    return {
      readable,
      writable,
      opened: openedInfo,
      closed,
      close: async () => {
        await close();
        return closed;
      },
      startTls(): never {
        throw new CapabilityError(
          "startTls(): open the socket with secureTransport: 'starttls'",
        );
      },
      upgraded: false,
      secureTransport: 'off' as const,
      // Cell's own: a write handed to the host now. `writable` hands the
      // host one chunk at a time, each after the one before it has left,
      // so a chunk queued behind a held one is ticketed late, with every
      // write the cell has made since; this one is ticketed as it is
      // sent, and the host keeps the order.
      send: (chunk: Uint8Array) => write(chunk),
    };
  }
}

const SOCKETS = Symbol.for('inkibra-cell.sockets');
type Connecting = Pick<SocketHub, 'connect'> &
  Partial<Pick<SocketHub, 'place'>>;
const PROXY = Symbol.for('inkibra-cell.proxy');
const globals = globalThis as {
  [SOCKETS]?: { connect: unknown };
  [PROXY]?: Proxy;
};

/**
 * What `connect()` is in this cell process: plain streams from the hub,
 * TLS over them made here, each completion resumed through the cell's
 * input gate as the code that connected; and `node:net`, `node:tls`,
 * `node:http` and `node:https` over the same (cell/node-sockets.ts).
 */
export function installSockets(hub: Connecting): void {
  const plain: PlainConnect = (address, options) =>
    hub.connect(address, options) as unknown as CellSocket;
  const resume = (): Resume => {
    const context = io().current();
    return (callback) => io().resumeFor(context, callback);
  };
  // What its runtime opens itself (`node:net`, `node:tls`, `Bun.connect`)
  // is the runtime's own socket, to a port of this process that carries
  // it on the cell's connection (cell/native-sockets.ts).
  // The host makes that place when it can (a socket beside the channel:
  // the bytes go straight to it); a port of this process that carries the
  // connection on the cell's channel otherwise.
  const loopback = loopbackEndpoint(plain, resume);
  let direct = hub.place !== undefined;
  routeSockets((target, use) => {
    if (!direct || hub.place === undefined) return loopback(target, use);
    return hub.place(target, use).catch((error: unknown) => {
      if (!String((error as Error).message).includes('direct sockets are off'))
        throw error;
      direct = false;
      return loopback(target, use);
    });
  }, resume);
  // `connect()`, and the adapter's WebSocket over it, are those sockets too.
  globals[SOCKETS] = { connect: connectOverSockets() };
  // And the clients of Bun's that take a proxy (its `ws`, its `fetch`):
  // this process is their proxy, each connection one of the above
  // (cell/ws-carry.ts).
  const reach = async (
    target: string,
    use?: { websocket?: boolean; container?: number; node?: string },
  ): Promise<Duplex> => {
    if (direct && hub.place !== undefined)
      try {
        const { path } = await hub.place(target, use);
        const socket = netConnect({ path });
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', () => resolve());
          socket.once('error', reject);
        });
        return socket;
      } catch (error) {
        if (
          !String((error as Error).message).includes('direct sockets are off')
        )
          throw error;
        direct = false;
      }
    const socket = plain(target, use);
    await socket.opened;
    return duplexOver(socket);
  };
  globals[PROXY] = carryWs(reach, resume);
}

/** This process's proxy for Bun's own clients, once its sockets are installed. */
export const cellProxy = (): Proxy | undefined => globals[PROXY];

/** `connect()`: the native API's (cell/sockets.ts), which finds the hub installed above. */
export { connect } from '../cell/sockets';
