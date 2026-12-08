// Outbound TCP from a cell (spike 8's `connect()`, native since spike 11):
// the host opens the connection and writes every chunk only after the
// output gate released it (the writes before it durable, the cell still
// owned), in order. What the peer sends back resumes the cell through its
// input gate. A Web Streams socket, as Cloudflare's `connect()` (whose
// module re-exports this one): plain, TLS from the first byte
// (`secureTransport: 'on'`), or plain until `startTls()` (`'starttls'`).
// The TLS is this process's, over the plain stream (node-sockets.ts).

import { CapabilityError } from './cell';

export type SocketAddress = string | { hostname: string; port: number };
export type SocketOptions = {
  /** `'on'`: TLS from the first byte, to the address's name. `'starttls'`: plain until `startTls()`. `'off'` when absent. */
  secureTransport?: string;
  allowHalfOpen?: boolean;
  /**
   * Cell's own: the socket carries a WebSocket. While it is open the
   * cell's environment does not rest, and its namespace may hold a release
   * for it (`sockets.onRelease`).
   */
  websocket?: boolean;
  /**
   * Cell's own: the connection goes to this port of the cell's own
   * container (`getTcpPort(port).connect()`); the address only names it.
   */
  container?: number;
  /**
   * Cell's own: the connection goes to a service of the node's (`ai`: a
   * WebSocket run of the fleet's AI); the address only names it.
   */
  node?: string;
};

export type CellSocket = {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly opened: Promise<{ remoteAddress: string; localAddress: string }>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
  /** A socket opened with `secureTransport: 'starttls'`: TLS from here on, over the same connection. */
  startTls(options?: { expectedServerHostname?: string }): CellSocket;
  readonly upgraded: boolean;
  readonly secureTransport: 'off' | 'on' | 'starttls';
  /**
   * Cell's own: writes `chunk` without waiting for the writes before it to
   * leave (the host keeps their order). Each write is an output held until
   * the cell's storage writes before it are durable; through `writable`
   * the wait of one holds back the sending of the next.
   */
  send?(chunk: Uint8Array): Promise<void>;
};

const SOCKETS = Symbol.for('inkibra-cell.sockets');
const globals = globalThis as {
  [SOCKETS]?: {
    connect(address: SocketAddress, options?: SocketOptions): CellSocket;
  };
};

export function connect(
  address: SocketAddress,
  options?: SocketOptions,
): CellSocket {
  const hub = globals[SOCKETS];
  if (hub === undefined)
    throw new CapabilityError('connect(): no socket host in this process');
  return hub.connect(address, options);
}
