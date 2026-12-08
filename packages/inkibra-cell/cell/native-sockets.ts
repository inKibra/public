// The sockets a deployment's code opens, as the runtime's own, pointed at
// the node.
//
// A process on a node has no network. What it has is a place, local to it,
// that leads to one destination: the node (or, in a cell, this process on
// the cell's behalf) carries what is written there to the host that was
// asked for, if the release may reach it. So nothing here speaks for a
// socket. `node:net`, `node:tls` (and `node:http`, `node:https` over them)
// and `Bun.connect` are Bun's, connected to that place instead of to the
// host: the TLS, the buffering, the half-closes and the errors are the
// runtime's. What is added is the name: the certificate is checked against
// the host that was asked for, not the place the bytes went.
//
// In a cell the events of such a socket are the opener's: each is delivered
// through its input gate (`resume`), and what it writes leaves as its
// output, behind the storage writes before it.

import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { addressOf, type Resume, socketOver } from './node-sockets';
import type { CellSocket, SocketAddress, SocketOptions } from './sockets';

/** Where, in this process, a destination is reached: a Unix socket, or a port of its loopback. */
export type Local = { path: string } | { port: number };
/** What a connection is for, where the node treats it differently. */
export type Use = {
  websocket?: boolean;
  /** A port of the cell's own container (`getTcpPort(port).connect()`): the node dials it. */
  container?: number;
  /** A service of the node's (`ai`): the node connects to it. */
  node?: string;
};
/** The place for `target` (`host:port`), at once when it is known already. Rejects with why not. */
export type Endpoint = (target: string, use?: Use) => Local | Promise<Local>;
/** On a socket's options: it carries a WebSocket (it keeps its cell's environment awake, and a release may hold for it). */
const WEBSOCKET = Symbol.for('inkibra-cell.socket.websocket');
/** On a socket's options: the port of the cell's own container it goes to. */
const CONTAINER = Symbol.for('inkibra-cell.socket.container');
/** On a socket's options: the node's service it goes to. */
const NODE = Symbol.for('inkibra-cell.socket.node');

const direct: Resume = (callback) => callback;
const ROUTED = Symbol.for('inkibra-cell.native-sockets');
const tlsConnect = tls.connect.bind(tls);
const netConnect = net.connect.bind(net);

/** What of a caller's options a connection is made with (the rest names the destination, or is a request's). */
const KEPT = [
  'allowHalfOpen',
  'noDelay',
  'keepAlive',
  'keepAliveInitialDelay',
  'timeout',
  'signal',
  'servername',
  'ca',
  'cert',
  'key',
  'pfx',
  'passphrase',
  'rejectUnauthorized',
  'requestCert',
  'checkServerIdentity',
  'ALPNProtocols',
  'minVersion',
  'maxVersion',
  'ciphers',
  'secureContext',
  'secureOptions',
  'session',
] as const;

const at = (local: Local) =>
  'path' in local
    ? { path: local.path }
    : { host: '127.0.0.1', port: local.port };

/**
 * The checks a TLS session to `host` makes, wherever its bytes go: the
 * caller's check (Node's, when it gave none) is asked about the name that
 * was asked for, not the place the runtime connected to.
 */
const named = (host: string, asked: Record<string, unknown>) => {
  const name = typeof asked.servername === 'string' ? asked.servername : host;
  const check =
    typeof asked.checkServerIdentity === 'function'
      ? (asked.checkServerIdentity as typeof tls.checkServerIdentity)
      : tls.checkServerIdentity;
  return {
    ...(asked.servername === undefined && net.isIP(host) === 0
      ? { servername: host }
      : {}),
    checkServerIdentity: (_place: string, certificate: tls.PeerCertificate) =>
      check(name, certificate),
  };
};

/** Delivers `emitter`'s events as the opener's. */
function gate(emitter: net.Socket, resume: Resume): void {
  if (resume === direct) return;
  const emit = emitter.emit;
  emitter.emit = function (this: net.Socket, ...args: unknown[]): boolean {
    resume(() =>
      (emit as (...values: unknown[]) => boolean).apply(this, args),
    )();
    return true;
  } as typeof emitter.emit;
}

type BunHandlers = Record<string, unknown>;
type BunConnectOptions = {
  hostname?: string;
  port?: number;
  unix?: string;
  tls?: boolean | Record<string, unknown>;
  socket: BunHandlers;
};

/**
 * Points this process's sockets at `endpoint`: `node:net` and `node:tls`
 * (and so the `node:http` clients), and `Bun.connect`. Unix sockets and
 * file descriptors are left alone. `resume` gives, for the code opening a
 * socket, what delivers its events (a cell's input gate).
 */
export function routeSockets(
  endpoint: Endpoint,
  resume: () => Resume = () => direct,
): void {
  const prototype = net.Socket.prototype as net.Socket & { [ROUTED]?: true };
  if (prototype[ROUTED] === true) return;
  prototype[ROUTED] = true;
  const native = prototype.connect as (
    this: net.Socket,
    ...args: unknown[]
  ) => net.Socket;

  prototype.connect = function (
    this: net.Socket,
    ...args: unknown[]
  ): net.Socket {
    // (Bun's own callers hand their arguments on as one array: `[options, listener]`.)
    const given = (Array.isArray(args[0]) ? args[0] : args) as unknown[];
    const first = given[0];
    const options = (
      typeof first === 'object' && first !== null
        ? first
        : {
            port: first,
            host: typeof given[1] === 'string' ? given[1] : undefined,
          }
    ) as Record<string, unknown>;
    // An HTTP client hands its request's options on: there `path` is the
    // URL's, and a Unix socket is `socketPath`.
    const request =
      options.protocol !== undefined ||
      options.hostname !== undefined ||
      options.pathname !== undefined;
    const local = request
      ? options.socketPath !== undefined
      : options.path !== undefined;
    if (local || options.socket !== undefined || options.fd !== undefined)
      return native.apply(this, args);
    const host = String(options.host ?? options.hostname ?? 'localhost');
    const secure = this instanceof tls.TLSSocket;
    const port = Number(
      options.port ?? (options.protocol === 'https:' || secure ? 443 : 80),
    );
    const listener = given.find((value) => typeof value === 'function');
    gate(this, resume());
    const kept: Record<string, unknown> = {};
    for (const name of KEPT)
      if (options[name] !== undefined) kept[name] = options[name];
    const connect = (place: Local) =>
      native.call(
        this,
        { ...kept, ...(secure ? named(host, kept) : {}), ...at(place) },
        ...(listener === undefined ? [] : [listener]),
      );
    let place: Local | Promise<Local>;
    try {
      const marked = options as {
        [WEBSOCKET]?: boolean;
        [CONTAINER]?: number;
        [NODE]?: string;
      };
      const use: Use = {
        ...(marked[WEBSOCKET] === true ? { websocket: true } : {}),
        ...(marked[CONTAINER] === undefined
          ? {}
          : { container: marked[CONTAINER] }),
        ...(marked[NODE] === undefined ? {} : { node: marked[NODE] }),
      };
      place = endpoint(
        net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`,
        Object.keys(use).length === 0 ? undefined : use,
      );
    } catch (error) {
      place = Promise.reject(error);
    }
    if (!(place instanceof Promise)) return connect(place);
    // Not known yet: the socket is connecting, as it would be while a name resolved.
    const pending = this as net.Socket & { connecting: boolean };
    pending.connecting = true;
    place.then(
      (found) => {
        pending.connecting = false;
        if (!this.destroyed) connect(found);
      },
      (error: unknown) => {
        pending.connecting = false;
        this.destroy(error instanceof Error ? error : new Error(String(error)));
      },
    );
    return this;
  } as typeof prototype.connect;

  const bun = Bun as unknown as {
    connect(options: BunConnectOptions): Promise<unknown>;
  };
  const bunConnect = bun.connect.bind(Bun);
  bun.connect = async (options) => {
    if (options.unix !== undefined || options.hostname === undefined)
      return bunConnect(options);
    const { hostname, port, tls: asked, socket: handlers, ...rest } = options;
    const later = resume();
    const place = await endpoint(
      net.isIPv6(hostname) ? `[${hostname}]:${port}` : `${hostname}:${port}`,
    );
    const gated: BunHandlers = {};
    for (const [name, handler] of Object.entries(handlers))
      gated[name] =
        typeof handler === 'function' && later !== direct
          ? later((...values: unknown[]) =>
              (handler as (...inner: unknown[]) => unknown)(...values),
            )
          : handler;
    return bunConnect({
      ...rest,
      ...('path' in place
        ? { unix: place.path }
        : { hostname: '127.0.0.1', port: place.port }),
      // The peer is checked against the name asked for, not the place.
      ...(asked === undefined || asked === false
        ? {}
        : { tls: { serverName: hostname, ...(asked === true ? {} : asked) } }),
      socket: gated,
    });
  };
}

const ready = (socket: Duplex, event: 'connect' | 'secureConnect') =>
  new Promise<Duplex>((resolve, reject) => {
    socket.once(event, () => resolve(socket));
    socket.once('error', reject);
  });

/**
 * `connect()` of `cloudflare:sockets` over those sockets: plain, TLS from
 * the first byte, or plain until `startTls()`. For a process whose sockets
 * are routed (`routeSockets`).
 */
export function connectOverSockets() {
  return (address: SocketAddress, options?: SocketOptions): CellSocket => {
    const secure = options?.secureTransport ?? 'off';
    if (secure !== 'off' && secure !== 'on' && secure !== 'starttls')
      throw new TypeError(
        `connect(): secureTransport is 'off', 'on' or 'starttls', not ${JSON.stringify(secure)}`,
      );
    const { target, host, port } = addressOf(address);
    const to = {
      host,
      port,
      ...(options?.websocket === true ? { [WEBSOCKET]: true } : {}),
      ...(options?.container === undefined
        ? {}
        : { [CONTAINER]: options.container }),
      ...(options?.node === undefined ? {} : { [NODE]: options.node }),
    };
    if (secure === 'on')
      return socketOver(target, true, ready(tlsConnect(to), 'secureConnect'));
    const raw = netConnect(to);
    const plain = socketOver(target, false, ready(raw, 'connect'));
    if (secure === 'off') return plain;
    let upgraded = false;
    return {
      ...plain,
      secureTransport: 'starttls',
      startTls(tlsOptions?: { expectedServerHostname?: string }): CellSocket {
        if (upgraded)
          throw new Error('startTls(): the socket was upgraded already');
        upgraded = true;
        // The session takes the connection: what read it as plain stops.
        for (const event of ['data', 'end', 'error', 'close'])
          raw.removeAllListeners(event);
        const name = tlsOptions?.expectedServerHostname ?? host;
        return socketOver(
          target,
          true,
          ready(
            tlsConnect({ socket: raw, ...named(name, {}) }),
            'secureConnect',
          ),
        );
      },
    } as CellSocket;
  };
}
