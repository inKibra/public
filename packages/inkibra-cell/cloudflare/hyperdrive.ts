// Hyperdrive on a fleet (docs/environments.md, "Hyperdrive"): a Worker's
// own Postgres driver (postgres.js, pg), connecting by connection string,
// reaches the node's database proxy: the node holds the credentials and
// the pool, and gates what a cell sends.
//
//   { $binding: 'hyperdrive', database: 'app' }   ->   env.HYPERDRIVE.connectionString
//
// The string names a host that exists only here. A driver's connection to
// it is a connection to the node's socket for this process, whichever way
// the driver connects: `node:net` (the build of postgres.js and of pg that
// a bundle for Bun gets) or `connect()` of `cloudflare:sockets` (their
// Workers builds). Bun's own client (`Bun.SQL`) opens its sockets natively,
// past both, so the string also names the socket itself (`?path=`), which
// Bun's client connects to directly; postgres.js sends the parameter in its
// startup, which the node's proxy does not read. The user in the string is
// this process's identity on that socket, good nowhere else.

import net from 'node:net';
import { Readable, Writable } from 'node:stream';
import { CapabilityError, resources } from '../cell/cell';
import type { CellSocket } from '../cell/sockets';

const SUFFIX = '.database.cell.internal';
const PORT = 5432;

const socketPath = (hostname: string): string => {
  const name = hostname.slice(0, -SUFFIX.length);
  const database = resources().databases.get(name);
  if (database === undefined)
    throw new CapabilityError(
      `connect: no database(${JSON.stringify(name)}) is declared`,
    );
  return database.options().path;
};

const PATCHED = Symbol.for('inkibra-cell.hyperdrive.net');
/** `node:net`: a connection to a Hyperdrive binding's host goes to the node's database socket. */
function routeNet(): void {
  const prototype = net.Socket.prototype as net.Socket & { [PATCHED]?: true };
  if (prototype[PATCHED] === true) return;
  prototype[PATCHED] = true;
  const connect = prototype.connect as (
    this: net.Socket,
    ...args: unknown[]
  ) => net.Socket;
  prototype.connect = function (
    this: net.Socket,
    ...args: unknown[]
  ): net.Socket {
    // connect(port, host, listener?) and connect({ port, host }, listener?).
    const [first, second] = args;
    const host =
      typeof first === 'object' && first !== null
        ? (first as { host?: unknown }).host
        : second;
    if (typeof host !== 'string' || !host.endsWith(SUFFIX))
      return connect.apply(this, args);
    const listener = args.find((arg) => typeof arg === 'function');
    return connect.apply(this, [
      { path: socketPath(host) },
      ...(listener === undefined ? [] : [listener]),
    ]);
  } as typeof prototype.connect;
}

/** `env.HYPERDRIVE`, as Cloudflare's: read when used, so a process not granted the database fails where it connects. */
export function hyperdriveBinding(name: string) {
  routeNet();
  const options = () => {
    const database = resources().databases.get(name);
    if (database === undefined)
      throw new CapabilityError(
        `hyperdrive binding: no database(${JSON.stringify(name)}) is declared`,
      );
    return database.options();
  };
  return {
    get connectionString() {
      const { username, password, database, path } = options();
      return `postgres://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${name}${SUFFIX}:${PORT}/${encodeURIComponent(database)}?path=${encodeURIComponent(path)}`;
    },
    host: `${name}${SUFFIX}`,
    port: PORT,
    get user() {
      return options().username;
    },
    get password() {
      return options().password;
    },
    get database() {
      return options().database;
    },
  };
}

/** A `connect()` to a Hyperdrive binding's host: the node's database socket; undefined for any other address. */
export function databaseSocket(
  address: string | { hostname: string; port: number },
): CellSocket | undefined {
  const hostname =
    typeof address === 'string'
      ? address.replace(/:\d+$/, '')
      : address.hostname;
  if (!hostname.endsWith(SUFFIX)) return undefined;
  const socket = net.createConnection({ path: socketPath(hostname) });
  const opened = new Promise<{ remoteAddress: string; localAddress: string }>(
    (resolve, reject) => {
      socket.once('connect', () =>
        resolve({ remoteAddress: `${hostname}:${PORT}`, localAddress: '' }),
      );
      socket.once('error', reject);
    },
  );
  const closed = new Promise<void>((resolve) =>
    socket.once('close', () => resolve()),
  );
  // Unobserved, a failed connection is the driver's to report (its read fails).
  opened.catch(() => {});
  return {
    readable: Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(socket) as unknown as WritableStream<Uint8Array>,
    opened,
    closed,
    close: async () => {
      socket.destroy();
      await closed;
    },
    startTls(): never {
      throw new Error(
        'a Hyperdrive connection is not encrypted by the Worker: the node encrypts its own to the database',
      );
    },
    upgraded: false,
    secureTransport: 'off',
  };
}
