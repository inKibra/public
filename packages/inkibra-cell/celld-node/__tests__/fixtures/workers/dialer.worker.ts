// A Worker that reaches its peers the way applications' libraries do: with
// Node's own modules and `connect()`, not `fetch`. The same dialing runs in
// its handler and in its Durable Object.

import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { connect } from 'cloudflare:sockets';
import postgres from 'postgres';
import Stripe from 'stripe';
// `ws` by name is Bun's own in Bun; the package itself is asked for by its file.
import BunWebSocket from 'ws';
import WebSocket from 'ws/wrapper.mjs';

type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};
/** Bun's S3 client, as much of it as is used here. */
type R2 = {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, body: string | Uint8Array): Promise<{ size: number } | null>;
  head(key: string): Promise<{ size: number } | null>;
  delete(key: string): Promise<void>;
};
type Env = { DIALER: Namespace; FILES_R2: R2 };
type Storage = { put(key: string, value: unknown): Promise<void> };
type Peers = {
  plain?: string;
  api: string;
  sockets: string;
  mail: string;
  echo: string;
  database: string;
  elsewhere: string;
};

const line = (socket: {
  once(event: 'data', listener: (chunk: Buffer) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
}) =>
  new Promise<string>((resolve, reject) => {
    socket.once('data', (chunk) => resolve(chunk.toString().trim()));
    socket.once('error', reject);
  });
const text = async (reader: ReadableStreamDefaultReader<Uint8Array>) =>
  new TextDecoder().decode((await reader.read()).value).trim();
const bytes = (value: string) => new TextEncoder().encode(value);

/** Each way of dialing, by name. */
// ---- measurements (drills/socket-paths.ts): a plain echo peer, small round trips and a bulk transfer ----
type Wire = {
  send(bytes: Uint8Array): void;
  next(): Promise<Uint8Array>;
  close(): void;
};
const SMALL = 200;
const BULK = 32 * 1024 * 1024;
async function measure(open: () => Promise<Wire>, storage?: Storage) {
  const wire = await open();
  const ping = new Uint8Array(64).fill(1);
  const took: number[] = [];
  for (let i = 0; i < (storage === undefined ? SMALL : 20); i += 1) {
    if (storage !== undefined) await storage.put('n', i);
    const started = performance.now();
    wire.send(ping);
    for (let got = 0; got < ping.length;) got += (await wire.next()).length;
    took.push(performance.now() - started);
  }
  took.sort((a, b) => a - b);
  const at = (q: number) =>
    Number((took[Math.floor(q * (took.length - 1))] as number).toFixed(3));
  let bulk: number | null = null;
  if (storage === undefined) {
    const chunk = new Uint8Array(256 * 1024).fill(2);
    const started = performance.now();
    const reading = (async () => {
      for (let got = 0; got < BULK;) got += (await wire.next()).length;
    })();
    for (let sent = 0; sent < BULK; sent += chunk.length) wire.send(chunk);
    await reading;
    bulk = Number(
      (BULK / 1024 / 1024 / ((performance.now() - started) / 1000)).toFixed(1),
    );
  }
  wire.close();
  return { medianMs: at(0.5), p95Ms: at(0.95), bulkMiBps: bulk };
}
/** Chunks as they arrive, awaited one at a time. */
const inbox = () => {
  const waiting: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  return {
    push(bytes: Uint8Array) {
      waiting.push(bytes);
      wake?.();
    },
    async next(): Promise<Uint8Array> {
      while (waiting.length === 0)
        await new Promise<void>((resolve) => (wake = resolve));
      return waiting.shift() as Uint8Array;
    },
  };
};
const OPEN: Record<string, (target: string) => Promise<Wire>> = {
  net: (target) =>
    new Promise((resolve, reject) => {
      const [host, port] = target.split(':');
      const box = inbox();
      const socket = net.connect(Number(port), host as string, () =>
        resolve({
          send: (bytes) => void socket.write(bytes),
          next: box.next,
          close: () => socket.destroy(),
        }),
      );
      socket.on('data', (chunk) => box.push(chunk as Buffer));
      socket.on('error', reject);
    }),
  bun: (target) =>
    new Promise((resolve, reject) => {
      const [hostname, port] = target.split(':');
      const box = inbox();
      const pending: Uint8Array[] = [];
      const flush = (socket: { write(bytes: Uint8Array): number }) => {
        while (pending.length > 0) {
          const head = pending[0] as Uint8Array;
          const wrote = socket.write(head);
          if (wrote < head.length) {
            pending[0] = head.subarray(Math.max(wrote, 0));
            return;
          }
          pending.shift();
        }
      };
      Bun.connect({
        hostname: hostname as string,
        port: Number(port),
        socket: {
          open: (socket) =>
            resolve({
              send(bytes) {
                pending.push(bytes);
                flush(socket);
              },
              next: box.next,
              close: () => socket.end(),
            }),
          data: (_socket, bytes) => box.push(new Uint8Array(bytes)),
          drain: (socket) => flush(socket),
          connectError: (_socket, error) => reject(error),
          error: (_socket, error) => reject(error),
        },
      }).catch(reject);
    }),
  connect: async (target) => {
    const socket = connect(target);
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    return {
      send: (bytes) => void writer.write(bytes),
      next: async () => (await reader.read()).value as Uint8Array,
      close: () => void socket.close(),
    };
  },
};

const WAYS: Record<
  string,
  (peers: Peers, env: Env, storage?: Storage) => Promise<unknown>
> = {
  'measure-net': (peers) =>
    measure(() =>
      (OPEN.net as (target: string) => Promise<Wire>)(peers.plain as string),
    ),
  'measure-bun': (peers) =>
    measure(() =>
      (OPEN.bun as (target: string) => Promise<Wire>)(peers.plain as string),
    ),
  'measure-connect': (peers) =>
    measure(() =>
      (OPEN.connect as (target: string) => Promise<Wire>)(
        peers.plain as string,
      ),
    ),
  'measure-net-writing': (peers, _env, storage) =>
    measure(
      () =>
        (OPEN.net as (target: string) => Promise<Wire>)(peers.plain as string),
      storage,
    ),
  'measure-connect-writing': (peers, _env, storage) =>
    measure(
      () =>
        (OPEN.connect as (target: string) => Promise<Wire>)(
          peers.plain as string,
        ),
      storage,
    ),
  // A bucket by R2's interface (the node's store): a small object, and a large one.
  s3: async (_peers, env) => {
    await env.FILES_R2.put('drill-s3/hello.txt', 'hello from s3');
    const big = new Uint8Array(12 * 1024 * 1024).fill(7);
    const wrote = (await env.FILES_R2.put('drill-s3/big.bin', big))?.size;
    const stat = await env.FILES_R2.head('drill-s3/big.bin');
    await env.FILES_R2.delete('drill-s3/big.bin');
    return {
      text:
        (await (await env.FILES_R2.get('drill-s3/hello.txt'))?.text()) ?? null,
      wrote,
      size: stat?.size,
      gone: (await env.FILES_R2.head('drill-s3/big.bin')) === null,
      keys: Object.keys(process.env).filter((name) =>
        name.startsWith('FILES_'),
      ),
    };
  },
  // The same bucket from the other process: what the first wrote, and a write of its own.
  r2: async (_peers, env) => {
    await env.FILES_R2.put('drill-s3/from-r2.txt', 'hello from r2');
    return (
      (await (await env.FILES_R2.get('drill-s3/hello.txt'))?.text()) ?? null
    );
  },
  's3-reads-r2': async (_peers, env) =>
    (await (await env.FILES_R2.get('drill-s3/from-r2.txt'))?.text()) ?? null,
  // `node:https`, as an SDK's own HTTP client uses it.
  https: (peers) =>
    new Promise((resolve, reject) => {
      const request = https.request(
        `https://${peers.api}/v1/customers`,
        { method: 'POST', headers: { authorization: 'Bearer by-hand' } },
        (response) => {
          let body = '';
          response.on('data', (chunk) => (body += chunk));
          response.on('end', () =>
            resolve({ status: response.statusCode, body: JSON.parse(body) }),
          );
        },
      );
      request.on('error', reject);
      request.end('email=ann%40example.com');
    }),
  // The Stripe SDK with its Node HTTP client.
  stripe: async (peers) => {
    const [host, port] = peers.api.split(':');
    const stripe = new Stripe('sk_test_123', {
      host,
      port: Number(port),
      protocol: 'https',
      httpClient: Stripe.createNodeHttpClient(),
      maxNetworkRetries: 0,
    });
    return stripe.customers.create({ email: 'bob@example.com' });
  },
  // The `ws` library, over `node:https` and `node:tls`.
  ws: (peers) =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(`wss://${peers.sockets}/`);
      socket.on('open', () => socket.send('hello'));
      socket.on('message', (message) => {
        socket.close();
        resolve(message.toString());
      });
      socket.on('error', reject);
    }),
  // `ws` by its name: Bun's, through this process's proxy. Every style of listener.
  'ws-bun': (peers) =>
    new Promise((resolve, reject) => {
      const socket = new BunWebSocket(`wss://${peers.sockets}/`, {
        headers: { 'x-from': 'bun' },
      });
      const heard: string[] = [];
      socket.on('open', () => socket.send('hello'));
      socket.addEventListener('message', (event) =>
        heard.push(`listener ${String(event.data)}`),
      );
      socket.onmessage = (event) =>
        heard.push(`property ${String(event.data)}`);
      socket.on('message', (message) => {
        heard.push(`emitted ${message.toString()}`);
        socket.ping();
      });
      socket.on('pong', () => socket.close(1000));
      socket.on('close', (code) => resolve({ heard: heard.sort(), code }));
      socket.on('error', reject);
    }),
  // And to a host the release does not name.
  'ws-bun-elsewhere': (peers) =>
    new Promise((resolve, reject) => {
      const socket = new BunWebSocket(`wss://${peers.elsewhere}/`);
      socket.on('open', () => resolve('opened'));
      socket.on('error', reject);
    }),
  // postgres.js, over `node:net`.
  postgres: async (peers) => {
    const sql = postgres(peers.database, { max: 1, connect_timeout: 5 });
    try {
      return await sql`select 40 + 2 as answer`;
    } finally {
      await sql.end();
    }
  },
  // STARTTLS as a mail library does it: `node:net`, then `tls.connect({ socket })`.
  'starttls-node': async (peers) => {
    const [host, port] = peers.mail.split(':');
    const socket = net.connect(Number(port), host as string);
    const said = [await line(socket)];
    socket.write('STARTTLS\r\n');
    said.push(await line(socket));
    socket.removeAllListeners('data');
    const secure = tls.connect({ socket, servername: host });
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', () => resolve());
      secure.once('error', reject);
    });
    secure.write('MAIL FROM:<a@b>\r\n');
    said.push(await line(secure));
    secure.destroy();
    return { said, authorized: secure.authorized };
  },
  // The same with Cloudflare's `connect()` and `startTls()`.
  'starttls-connect': async (peers) => {
    const plain = connect(peers.mail, { secureTransport: 'starttls' });
    const reader = plain.readable.getReader();
    const writer = plain.writable.getWriter();
    const said = [await text(reader)];
    await writer.write(bytes('STARTTLS\r\n'));
    said.push(await text(reader));
    reader.releaseLock();
    writer.releaseLock();
    const secure = plain.startTls();
    await secure.writable.getWriter().write(bytes('RCPT TO:<c@d>\r\n'));
    said.push(await text(secure.readable.getReader()));
    await secure.close();
    return { said };
  },
  // `connect()` with TLS from the first byte.
  'connect-on': async (peers) => {
    const socket = connect(peers.echo, { secureTransport: 'on' });
    await socket.writable.getWriter().write(bytes('ping\n'));
    const heard = await text(socket.readable.getReader());
    await socket.close();
    return heard;
  },
  // `Bun.connect`, with TLS.
  'bun-connect': (peers) =>
    new Promise((resolve, reject) => {
      const [hostname, port] = peers.echo.split(':');
      Bun.connect({
        hostname: hostname as string,
        port: Number(port),
        tls: true,
        socket: {
          handshake: (socket, success, error) =>
            success
              ? void socket.write('ping\n')
              : reject(error ?? new Error('not trusted')),
          data(socket, bytes) {
            socket.end();
            resolve(bytes.toString().trim());
          },
          connectError: (_socket, error) => reject(error),
          error: (_socket, error) => reject(error),
        },
      }).catch(reject);
    }),
  // `Bun.fetch`, which cannot be replaced: it takes the proxy from the environment.
  'bun-fetch': async (peers) => {
    const response = await Bun.fetch(`https://${peers.api}/v1/customers`, {
      method: 'POST',
      body: 'email=cy%40example.com',
    });
    return {
      status: response.status,
      email: ((await response.json()) as { email: string }).email,
    };
  },
  // The peer by its address, whose certificate names it otherwise: not the peer asked for.
  misnamed: (peers) =>
    new Promise((resolve, reject) =>
      https
        .get(`https://127.0.0.1:${peers.api.split(':')[1]}/`, (response) =>
          resolve(`answered ${response.statusCode}`),
        )
        .on('error', reject),
    ),
  'misnamed-bun': (peers) =>
    new Promise((resolve, reject) => {
      Bun.connect({
        hostname: '127.0.0.1',
        port: Number(peers.echo.split(':')[1]),
        tls: true,
        socket: {
          handshake: (_socket, success, error) =>
            success
              ? resolve('trusted')
              : reject(error ?? new Error('not trusted')),
          data() {},
          connectError: (_socket, error) => reject(error),
          error: (_socket, error) => reject(error),
        },
      }).catch(reject);
    }),
  // A host the release does not name, by `node:https`.
  elsewhere: (peers) =>
    new Promise((resolve, reject) =>
      https
        .get(`https://${peers.elsewhere}/`, (response) =>
          resolve(`answered ${response.statusCode}`),
        )
        .on('error', reject),
    ),
};

async function dial(
  request: Request,
  env: Env,
  storage?: Storage,
): Promise<Response> {
  const { way, peers } = (await request.json()) as {
    way: string;
    peers: Peers;
  };
  try {
    const run = WAYS[way];
    if (run === undefined)
      return Response.json({ error: `no such way: ${way}` }, { status: 404 });
    return Response.json({ ok: await run(peers, env, storage) });
  } catch (error) {
    return Response.json({
      refused:
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
    });
  }
}

export class Dialer {
  constructor(
    private readonly state: { storage: Storage },
    private readonly env: Env,
  ) {}
  fetch(request: Request): Promise<Response> {
    return dial(request, this.env, this.state.storage);
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === '/object')
      return env.DIALER.get(env.DIALER.idFromName('one')).fetch(request);
    return dial(request, env);
  },
};
