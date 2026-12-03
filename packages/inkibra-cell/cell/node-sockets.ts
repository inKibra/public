// A connection the node makes for a process, as the stream it is
// (docs/environments.md, "Sockets"). A cell and a Worker's app process have
// no network: a plain connect (a cell's host channel) gives the bytes of a
// connection to a host the release may reach. Here: that stream as a Node
// stream and as `connect()`'s socket, and `connect()` itself for a cell,
// whose TLS is made in this process over the stream, so the node carries
// ciphertext.
//
// What the runtime opens itself (`node:net`, `node:tls`, `Bun.connect`) is
// the runtime's own socket, pointed at the node: native-sockets.ts.

import { Duplex } from 'node:stream';
import type { CellSocket, SocketAddress, SocketOptions } from './sockets';

/** A plain connection (`secureTransport` is not its concern). */
export type PlainConnect = (
  address: SocketAddress,
  options?: SocketOptions,
) => CellSocket;
/**
 * Wraps a callback so that, called later, it runs as the code that is
 * connecting now would (a cell: through its input gate). Identity where
 * there is no gate.
 */
export type Resume = <A extends unknown[]>(
  callback: (...args: A) => void,
) => (...args: A) => void;

/** A connection's bytes as a Node stream. */
export function duplexOver(socket: CellSocket): Duplex {
  const writer =
    socket.send === undefined ? socket.writable.getWriter() : undefined;
  let finished = false;
  let drained = false;
  const close = () => void socket.close().catch(() => {});
  const duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      // A cell's socket takes a write at once and keeps the order itself
      // (each is an output held on its own): waiting for one here would
      // hold the next back behind it.
      if (socket.send !== undefined) {
        socket
          .send(chunk)
          .catch((error: unknown) =>
            duplex.destroy(
              error instanceof Error ? error : new Error(String(error)),
            ),
          );
        done();
        return;
      }
      (writer as WritableStreamDefaultWriter<Uint8Array>)
        .write(chunk)
        .then(() => done(), done);
    },
    final(done) {
      // (No half-close beneath: the connection ends when the peer has said its last, or at destroy.)
      finished = true;
      if (drained) close();
      done();
    },
    destroy(error, done) {
      close();
      done(error);
    },
  });
  void (async () => {
    const reader = socket.readable.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        duplex.push(
          Buffer.from(value.buffer, value.byteOffset, value.byteLength),
        );
      }
      drained = true;
      duplex.push(null);
      if (finished) close();
    } catch (error) {
      duplex.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  })();
  socket.opened.catch((error: unknown) =>
    duplex.destroy(error instanceof Error ? error : new Error(String(error))),
  );
  return duplex;
}

// ---- connections this process makes or tunnels ---------------------------------------

/** A node:net stream (once connected) as `connect()`'s socket: Web Streams over it. */
export function socketOver(
  target: string,
  secure: boolean,
  connected: Promise<Duplex>,
): CellSocket {
  const opened = connected.then(() => ({
    remoteAddress: target,
    localAddress: '',
  }));
  opened.catch(() => {});
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      connected.then(
        (socket) => {
          socket.on('data', (chunk: Buffer) =>
            controller.enqueue(new Uint8Array(chunk)),
          );
          socket.on('end', () => {
            try {
              controller.close();
            } catch {
              // Already closed or cancelled.
            }
          });
          socket.on('error', (error) => {
            try {
              controller.error(error);
            } catch {
              // Already closed or cancelled.
            }
          });
          socket.on('close', () => resolveClosed());
        },
        (error: unknown) => {
          controller.error(error);
          resolveClosed();
        },
      );
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write: async (chunk) => {
      const socket = await connected;
      await new Promise<void>((resolve, reject) =>
        socket.write(chunk, (error) => (error ? reject(error) : resolve())),
      );
    },
    close: async () => void (await connected).end(),
    abort: async () => void (await connected).destroy(),
  });
  return {
    readable,
    writable,
    opened,
    closed,
    close: async () => void (await connected.catch(() => undefined))?.destroy(),
    startTls(): never {
      throw new Error('startTls(): not available');
    },
    upgraded: false,
    secureTransport: secure ? 'on' : 'off',
  };
}

export const addressOf = (address: SocketAddress) => {
  const target =
    typeof address === 'string'
      ? address
      : `${address.hostname}:${address.port}`;
  const at = target.lastIndexOf(':');
  return {
    target,
    host: target.slice(0, at).replace(/^\[|\]$/g, ''),
    port: Number(target.slice(at + 1)),
  };
};
