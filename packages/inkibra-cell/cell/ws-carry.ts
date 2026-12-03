// A proxy of this process's own, for the clients of Bun's that take one.
//
// Bun's `ws` (what `import 'ws'` is in Bun) and its `fetch` connect by
// themselves: in a process with no network, not at all. They do take an
// HTTP proxy. A cell's executor is that proxy: a listener on its own
// loopback, and each connection Bun's client makes to it is carried on a
// connection the node makes for the cell that asked (`reach`), so under
// its namespace's `outbound` hosts, with what it writes gated as that
// cell's output. Bun speaks the protocol, and any TLS, over that; the
// node sees the bytes.
//
// A request names its cell by the proxy's credentials: a token this
// process gave the code that is asking.
//
// executor/ws.cjs is the module application code gets for `ws`: Bun's,
// with the proxy given and its events delivered as the opener's
// (executor/ws-imports.ts points the name at it).

import net from 'node:net';
import type { Duplex } from 'node:stream';
import { duplexOver, type PlainConnect, type Resume } from './node-sockets';

const CARRY = Symbol.for('inkibra-cell.ws');
const direct: Resume = (callback) => callback;
/** A connection opened for a socket that Bun's client never came for is closed after this long. */
const UNCLAIMED_MS = 30_000;
/** On the proxy's own answers (a plain request it would not send comes back as an answer, not a failure). */
export const REFUSED = 'x-cell-proxy-refused';

/** What executor/ws.cjs asks for each WebSocket it makes. */
export type Carried = {
  /** The proxy Bun's client is given: this process's listener, with the asker's token. */
  proxy: string;
  /** Delivers an event as the code that made the WebSocket. */
  resume: Resume;
  /** Why the node would not connect, if that is why it failed. */
  why(): Promise<Error | undefined>;
};
export type WsCarrier = { open(address: string): Carried };

/** Gives executor/ws.cjs what carries its WebSockets in this process. */
export function serveWs(carrier: WsCarrier): void {
  (globalThis as { [CARRY]?: WsCarrier })[CARRY] = carrier;
}

/** A connection to `target` the node makes, for the code that is running. */
export type Reach = (
  target: string,
  use?: { websocket?: boolean; container?: number },
) => Promise<Duplex>;

/** Who a proxied connection is for. */
type Asker = {
  /** Runs a callback as the code that asked (its cell). */
  resume: Resume;
  use?: { websocket?: boolean; container?: number };
  /** Why the node last would not connect for it. */
  failure?: Error;
};

/** The proxy, for what makes requests through it. */
export type Proxy = {
  /**
   * The proxy's address for the code running now, which `key` stands for
   * (its cell): one token a cell, so Bun keeps its connections to a host
   * between that cell's requests.
   */
  for(key: object): { proxy: string; why(): Error | undefined };
};

/**
 * Makes this process the proxy for Bun's clients: `reach` opens each
 * connection, and `resume` gives what runs a callback as the code asking
 * now (a cell: through its input gate).
 */
export function carryWs(
  reach: Reach,
  resume: () => Resume = () => direct,
): Proxy {
  const askers = new Map<string, Asker>();
  const tokens = new WeakMap<object, string>();

  // Made at the first use, not before: a process forked from a template
  // must listen for itself, not share its template's listener.
  let port: number | undefined;
  const listening = (): number => {
    if (port !== undefined) return port;
    const server = net.createServer(accept);
    server.listen(0, '127.0.0.1');
    server.unref();
    port = (server.address() as net.AddressInfo).port;
    return port;
  };
  const refuse = (client: net.Socket, status: string) =>
    void client.end(
      `HTTP/1.1 ${status}\r\n${REFUSED}: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
    );

  /** Writes to a cell's connection as that cell's (the node's own socket for it needs no telling). */
  const sender = (asker: Asker, stream: Duplex) =>
    stream instanceof net.Socket
      ? (bytes: Buffer) => void stream.write(bytes)
      : asker.resume((bytes: Buffer) => void stream.write(bytes));

  /** A tunnel (`CONNECT host:port`: what `https://` and `wss://` ask for): bytes both ways from here on. */
  const tunnel = (
    client: net.Socket,
    asker: Asker,
    target: string,
    rest: Buffer,
  ) => {
    // Opened as the code that asked, wherever this listener was called from.
    asker.resume(() => {
      reach(target, asker.use).then(
        (stream) => {
          delete asker.failure;
          stream.on('error', () => client.destroy());
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (rest.length > 0) stream.write(rest);
          if (stream instanceof net.Socket) client.pipe(stream);
          else {
            client.on('data', sender(asker, stream));
            client.on('end', () => stream.end());
          }
          stream.pipe(client);
          client.on('close', () => stream.destroy());
          stream.on('close', () => client.destroy());
          client.resume();
        },
        (error: unknown) => {
          asker.failure =
            error instanceof Error ? error : new Error(String(error));
          refuse(client, '403 Forbidden');
        },
      );
    })();
  };

  /**
   * Plain requests in the proxy's form (`GET http://host/path`), one after
   * another on a connection Bun keeps: each goes to its own host, on a
   * connection to that host this one keeps too, in the origin's form and
   * without what was the proxy's. Where a request ends is read from it
   * (its length, or its chunks), so the next is seen as one.
   */
  const requests = (client: net.Socket, asker: Asker, first: Buffer) => {
    const upstreams = new Map<string, Duplex>();
    let active: Duplex | undefined;
    let send: (bytes: Buffer) => void = () => {};
    let pending = first;
    // What is left of the request being forwarded: a count of bytes, then
    // (chunked) the next chunk's size line.
    let body: { left: number; chunked: boolean } | 'size' | undefined;
    let busy = false;
    const to = (target: string): Promise<Duplex> => {
      const open = upstreams.get(target);
      if (open !== undefined) return Promise.resolve(open);
      return reach(target, asker.use).then((stream) => {
        upstreams.set(target, stream);
        stream.on('error', () => stream.destroy());
        stream.on('close', () => {
          upstreams.delete(target);
          // (An answer that ends with its connection ends here too.)
          if (active === stream) client.destroy();
        });
        stream.pipe(client, { end: false });
        return stream;
      });
    };
    const step = () => {
      while (!busy) {
        if (body === 'size') {
          const line = pending.indexOf('\r\n');
          if (line < 0) return;
          const size = Number.parseInt(
            pending.subarray(0, line).toString('latin1').split(';')[0] ?? '',
            16,
          );
          if (!Number.isFinite(size)) return void client.destroy();
          if (size === 0) {
            // The last chunk, and any trailers, to the empty line.
            const end = pending.indexOf('\r\n\r\n', line);
            if (end < 0) return;
            send(pending.subarray(0, end + 4));
            pending = pending.subarray(end + 4);
            body = undefined;
          } else body = { left: line + 2 + size + 2, chunked: true };
          continue;
        }
        if (body !== undefined) {
          const take = Math.min(body.left, pending.length);
          if (take === 0) return;
          send(pending.subarray(0, take));
          pending = pending.subarray(take);
          body.left -= take;
          if (body.left > 0) return;
          body = body.chunked ? 'size' : undefined;
          continue;
        }
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) {
          if (pending.length > 65_536) client.destroy();
          return;
        }
        const lines = pending.subarray(0, end).toString('latin1').split('\r\n');
        const [method, where] = (lines[0] ?? '').split(' ');
        let url: URL;
        try {
          url = new URL(where ?? '');
        } catch {
          return refuse(client, '400 Bad Request');
        }
        if (url.protocol !== 'http:') return refuse(client, '400 Bad Request');
        const headers = lines
          .slice(1)
          .filter((line) => !/^proxy-[a-z-]+:/i.test(line));
        const length = headers
          .map((line) => /^content-length:\s*(\d+)/i.exec(line)?.[1])
          .find((found) => found !== undefined);
        const chunked = headers.some((line) =>
          /^transfer-encoding:.*\bchunked\b/i.test(line),
        );
        const head = Buffer.from(
          [
            `${method} ${url.pathname}${url.search} HTTP/1.1`,
            ...headers,
            '',
            '',
          ].join('\r\n'),
          'latin1',
        );
        pending = pending.subarray(end + 4);
        busy = true;
        client.pause();
        const target = `${url.hostname}:${url.port === '' ? 80 : url.port}`;
        // Opened as the code that asked, wherever this listener was called from.
        asker.resume(() => {
          to(target).then(
            (stream) => {
              delete asker.failure;
              active = stream;
              send = sender(asker, stream);
              send(head);
              body = chunked
                ? 'size'
                : Number(length ?? 0) > 0
                  ? { left: Number(length), chunked: false }
                  : undefined;
              busy = false;
              client.resume();
              step();
            },
            (error: unknown) => {
              asker.failure =
                error instanceof Error ? error : new Error(String(error));
              refuse(client, '403 Forbidden');
            },
          );
        })();
      }
    };
    client.on('data', (chunk: Buffer) => {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      step();
    });
    client.on('close', () => {
      for (const stream of upstreams.values()) stream.destroy();
    });
    step();
  };

  const accept = (client: net.Socket) => {
    client.on('error', () => client.destroy());
    let seen = Buffer.alloc(0);
    const head = (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      const end = seen.indexOf('\r\n\r\n');
      if (end < 0) {
        if (seen.length > 65_536) client.destroy();
        return;
      }
      client.off('data', head);
      const lines = seen.subarray(0, end).toString('latin1').split('\r\n');
      const token = lines
        .map(
          (line: string) =>
            /^proxy-authorization:\s*basic\s+(\S+)/i.exec(line)?.[1],
        )
        .find((found: string | undefined) => found !== undefined);
      const name =
        token === undefined
          ? undefined
          : Buffer.from(token, 'base64').toString().split(':')[0];
      const asker = name === undefined ? undefined : askers.get(name);
      if (asker === undefined)
        return refuse(client, '407 Proxy Authentication Required');
      const [method, where] = (lines[0] ?? '').split(' ');
      if (method !== 'CONNECT') return requests(client, asker, seen);
      client.pause();
      tunnel(client, asker, where ?? '', seen.subarray(end + 4));
    };
    client.on('data', head);
  };

  const address = (token: string) =>
    `http://${token}:x@127.0.0.1:${listening()}`;
  const carrier: WsCarrier = {
    open() {
      // One WebSocket, its own token: why it failed is its own.
      const token = crypto.randomUUID();
      const asker: Asker = { resume: resume(), use: { websocket: true } };
      askers.set(token, asker);
      setTimeout(() => askers.delete(token), UNCLAIMED_MS).unref();
      return {
        proxy: address(token),
        resume: asker.resume,
        why: async () => asker.failure,
      };
    },
  };
  (globalThis as { [CARRY]?: WsCarrier })[CARRY] ??= carrier;
  return {
    for(key) {
      let token = tokens.get(key);
      if (token === undefined) {
        token = crypto.randomUUID();
        tokens.set(key, token);
      }
      // Its requests run as the code asking now (the cell's latest call).
      const asker: Asker = askers.get(token) ?? { resume: resume() };
      asker.resume = resume();
      askers.set(token, asker);
      return { proxy: address(token), why: () => asker.failure };
    },
  };
}

/**
 * A cell's place for a destination (cell/native-sockets.ts): a port of this
 * process's loopback that takes one connection and carries it on the
 * connection `plain` opens, by the code that asked and so under its
 * release's `outbound` hosts. What the runtime's socket writes there
 * leaves as that code's output.
 */
export function loopbackEndpoint(
  plain: PlainConnect,
  resume: () => Resume = () => direct,
): (
  target: string,
  use?: { websocket?: boolean; container?: number },
) => Promise<{ port: number }> {
  return (target, use) => {
    // Opened here, by the code that is making the socket.
    const socket = plain(target, use);
    const later = resume();
    return socket.opened.then(() => {
      const stream = duplexOver(socket);
      stream.on('error', () => {});
      const server = net.createServer((client) => {
        server.close();
        clearTimeout(unclaimed);
        client.on('error', () => client.destroy());
        const send = later((bytes: Buffer) => void stream.write(bytes));
        client.on('data', send);
        client.on('end', () => stream.end());
        client.on('close', () => stream.destroy());
        stream.on('data', (bytes: Buffer) => void client.write(bytes));
        stream.on('end', () => client.end());
        stream.on('close', () => client.destroy());
      });
      server.listen(0, '127.0.0.1');
      server.unref();
      const unclaimed = setTimeout(() => {
        server.close();
        stream.destroy();
      }, UNCLAIMED_MS);
      unclaimed.unref();
      return { port: (server.address() as net.AddressInfo).port };
    });
  };
}
