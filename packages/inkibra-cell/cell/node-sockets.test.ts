// The runtime's own sockets, pointed at the one way out a process is given
// (native-sockets.ts), with real libraries: each opens its connections with
// `node:net`, `node:tls`, `node:https` or `Bun.connect`, and every one must
// arrive through that way out (here a plain TCP connection made by hand,
// standing for the node's, reached as a cell reaches it: a port of this
// process's loopback).
//
// drills/sockets.ts runs the same in a cell and in an app process on a fleet.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { connectOverSockets, routeSockets } from './native-sockets';
import type { PlainConnect } from './node-sockets';
import { loopbackEndpoint } from './ws-carry';
import type { CellSocket } from './sockets';

// ---- the one way out: a connection made natively, counted ------------------------
const native = net.Socket.prototype.connect as (
  this: net.Socket,
  port: number,
  host: string,
) => net.Socket;
const made: string[] = [];
const plain: PlainConnect = (address) => {
  const target =
    typeof address === 'string'
      ? address
      : `${address.hostname}:${address.port}`;
  made.push(target);
  const at = target.lastIndexOf(':');
  const socket = new net.Socket();
  native.call(socket, Number(target.slice(at + 1)), target.slice(0, at));
  const opened = new Promise<{ remoteAddress: string; localAddress: string }>(
    (resolve, reject) => {
      socket.once('connect', () =>
        resolve({ remoteAddress: target, localAddress: '' }),
      );
      socket.once('error', reject);
    },
  );
  opened.catch(() => {});
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      socket.on('data', (chunk: Buffer) =>
        controller.enqueue(new Uint8Array(chunk)),
      );
      socket.on('end', () => {
        try {
          controller.close();
        } catch {}
      });
      socket.on('error', () => {});
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write: (chunk) =>
      new Promise((resolve, reject) =>
        socket.write(chunk, (error) => (error ? reject(error) : resolve())),
      ),
  });
  return {
    readable,
    writable,
    opened,
    closed: new Promise<void>((resolve) =>
      socket.once('close', () => resolve()),
    ),
    close: async () => void socket.destroy(),
    startTls: () => {
      throw new Error('plain');
    },
    upgraded: false,
    secureTransport: 'off',
  } as CellSocket;
};
routeSockets(loopbackEndpoint(plain));
const connect = connectOverSockets();

// ---- peers ------------------------------------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), 'cell-sockets-'));
const sh = (command: string[]) => {
  const ran = Bun.spawnSync(command, { cwd: dir });
  if (ran.exitCode !== 0)
    throw new Error(`${command.join(' ')}: ${ran.stderr}`);
};
sh([
  'openssl',
  'req',
  '-x509',
  '-newkey',
  'rsa:2048',
  '-nodes',
  '-keyout',
  'ca.key',
  '-out',
  'ca.pem',
  '-days',
  '2',
  '-subj',
  '/CN=cell test authority',
]);
sh([
  'openssl',
  'req',
  '-newkey',
  'rsa:2048',
  '-nodes',
  '-keyout',
  'peer.key',
  '-out',
  'peer.csr',
  '-subj',
  '/CN=localhost',
]);
writeFileSync(
  join(dir, 'peer.ext'),
  'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n',
);
sh([
  'openssl',
  'x509',
  '-req',
  '-in',
  'peer.csr',
  '-CA',
  'ca.pem',
  '-CAkey',
  'ca.key',
  '-CAcreateserial',
  '-out',
  'peer.pem',
  '-days',
  '2',
  '-extfile',
  'peer.ext',
]);
const ca = readFileSync(join(dir, 'ca.pem'), 'utf8');
const keys = {
  key: Bun.file(join(dir, 'peer.key')),
  cert: Bun.file(join(dir, 'peer.pem')),
};

/** A package of the repository's store (this package depends on none of them). */
const stored = (name: string): string => {
  const store = join(import.meta.dir, '../../../node_modules/.bun');
  const found = readdirSync(store)
    .filter((entry) => entry.startsWith(`${name}@`))
    .sort()
    .at(-1);
  if (found === undefined) throw new Error(`${name} is not in the store`);
  return join(store, found, 'node_modules', name);
};

let api: ReturnType<typeof Bun.serve>;
let sockets: ReturnType<typeof Bun.serve<{ id: number }>>;
let mail: Bun.Subprocess;
const MAIL_PORT = 20000 + Math.floor(Math.random() * 20000);
beforeAll(async () => {
  // What a payments API answers, over HTTPS.
  api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    tls: keys,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/v1/customers' && request.method === 'POST')
        return Response.json({
          id: 'cus_1',
          object: 'customer',
          email: new URLSearchParams(await request.text()).get('email'),
          key: request.headers.get('authorization'),
        });
      return Response.json(
        { error: { message: 'no such route' } },
        { status: 404 },
      );
    },
  });
  sockets = Bun.serve<{ id: number }>({
    port: 0,
    hostname: '127.0.0.1',
    tls: keys,
    fetch: (request, server) =>
      server.upgrade(request, { data: { id: 1 } })
        ? undefined
        : new Response('no', { status: 400 }),
    websocket: { message: (ws, message) => void ws.send(`echo ${message}`) },
  });
  // A mail server's opening: plain, then TLS when asked (STARTTLS).
  mail = Bun.spawn(
    [
      'python3',
      join(
        import.meta.dir,
        '../celld-node/__tests__/fixtures/peers/starttls.py',
      ),
      String(MAIL_PORT),
      join(dir, 'peer.key'),
      join(dir, 'peer.pem'),
    ],
    { stdout: 'pipe', stderr: 'inherit' },
  );
  await (mail.stdout as ReadableStream<Uint8Array>).getReader().read();
});
afterAll(() => {
  api.stop(true);
  sockets.stop(true);
  mail.kill();
  rmSync(dir, { recursive: true, force: true });
});
const line = (socket: {
  once(event: 'data', listener: (chunk: Buffer) => void): unknown;
}) =>
  new Promise<string>((resolve) =>
    socket.once('data', (chunk) => resolve(chunk.toString().trim())),
  );

test('node:https: a POST with a body, and the certificate checked by this process', async () => {
  made.length = 0;
  const answer = await new Promise<{ status: number; body: string }>(
    (resolve, reject) => {
      const request = https.request(
        `https://localhost:${api.port}/v1/customers`,
        { method: 'POST', ca, headers: { authorization: 'Bearer sk_test' } },
        (response) => {
          let body = '';
          response.on('data', (chunk) => (body += chunk));
          response.on('end', () =>
            resolve({ status: response.statusCode ?? 0, body }),
          );
        },
      );
      request.on('error', reject);
      request.end('email=ann%40example.com');
    },
  );
  expect(answer.status).toBe(200);
  expect(JSON.parse(answer.body)).toEqual({
    id: 'cus_1',
    object: 'customer',
    email: 'ann@example.com',
    key: 'Bearer sk_test',
  });
  expect(made).toEqual([`localhost:${api.port}`]);
  // Without the authority that signed it, the peer is not trusted.
  const untrusted = await new Promise<string>((resolve) =>
    https
      .get(`https://localhost:${api.port}/`, (response) =>
        resolve(`answered ${response.statusCode}`),
      )
      .on('error', (error) => resolve(error.message)),
  );
  expect(untrusted).toContain('certificate');
});

test('the Stripe SDK, with its Node HTTP client', async () => {
  made.length = 0;
  type StripeClient = {
    customers: {
      create(input: object): Promise<{ id: string; email: string }>;
    };
  };
  const { default: Stripe } = (await import(stored('stripe'))) as {
    default: (new (key: string, config: object) => StripeClient) & {
      createNodeHttpClient(agent: https.Agent): unknown;
    };
  };
  const stripe = new Stripe('sk_test_123', {
    host: 'localhost',
    port: api.port,
    protocol: 'https',
    httpClient: Stripe.createNodeHttpClient(new https.Agent({ ca })),
    maxNetworkRetries: 0,
  });
  const customer = await stripe.customers.create({ email: 'bob@example.com' });
  expect(customer).toMatchObject({ id: 'cus_1', email: 'bob@example.com' });
  expect(made).toEqual([`localhost:${api.port}`]);
});

test('the ws library: a secure WebSocket, text there and back', async () => {
  made.length = 0;
  const { default: WebSocket } = (await import(stored('ws'))) as {
    default: new (
      url: string,
      options: object,
    ) => {
      on(event: string, listener: (value: Buffer) => void): void;
      send(text: string): void;
      close(): void;
    };
  };
  const socket = new WebSocket(`wss://localhost:${sockets.port}/`, { ca });
  const heard = await new Promise<string>((resolve, reject) => {
    socket.on('open', () => socket.send('hello'));
    socket.on('message', (message) => resolve(message.toString()));
    socket.on('error', reject as never);
  });
  socket.close();
  expect(heard).toBe('echo hello');
  expect(made).toEqual([`localhost:${sockets.port}`]);
});

/**
 * A Postgres to talk to: CELL_TEST_PG, or the drills' PGlite behind the
 * wire protocol (`drills/pglite-server.ts`) on a free port, so the test
 * needs no server of its own.
 */
async function postgresUrl(): Promise<{ url: string; stop: () => void }> {
  if (process.env.CELL_TEST_PG !== undefined)
    return { url: process.env.CELL_TEST_PG, stop: () => {} };
  const probe = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data() {} },
  });
  const port = probe.port;
  probe.stop(true);
  const server = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '../drills/pglite-server.ts'),
      '--port',
      String(port),
    ],
    { stdout: 'pipe', stderr: 'inherit' },
  );
  const reader = server.stdout.getReader();
  let heard = '';
  while (!heard.includes('listening')) {
    const read = await reader.read();
    if (read.done) throw new Error('the PGlite server did not start');
    heard += new TextDecoder().decode(read.value);
  }
  reader.releaseLock();
  return {
    url: `postgres://postgres@127.0.0.1:${port}/postgres`,
    stop: () => server.kill(),
  };
}

test('postgres.js over node:net: a query, and a row back', async () => {
  made.length = 0;
  const server = await postgresUrl();
  const { default: postgres } = (await import(stored('postgres'))) as {
    default: (
      url: string,
      options: object,
    ) => ((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => Promise<Record<string, unknown>[]>) & { end(): Promise<void> };
  };
  const sql = postgres(server.url, { max: 1, connect_timeout: 5 });
  try {
    const rows = await sql`select 40 + 2 as answer, ${'text'}::text as kind`;
    expect(rows).toEqual([{ answer: 42, kind: 'text' }]);
    expect(made).toEqual([new URL(server.url).host]);
  } finally {
    await sql.end();
    server.stop();
  }
}, 30_000);

test('STARTTLS as a mail library does it: plain, then tls.connect({ socket }) over the same connection', async () => {
  made.length = 0;
  const socket = net.connect(MAIL_PORT, '127.0.0.1');
  expect(await line(socket)).toBe('220 mail.test ESMTP');
  socket.write('EHLO me\r\n');
  expect(await line(socket)).toBe('250 plain EHLO me');
  socket.write('STARTTLS\r\n');
  expect(await line(socket)).toBe('220 go ahead');
  socket.removeAllListeners('data');
  const secure = tls.connect({ socket, servername: 'localhost', ca });
  await new Promise<void>((resolve, reject) => {
    secure.once('secureConnect', () => resolve());
    secure.once('error', reject);
  });
  expect(secure.authorized).toBe(true);
  secure.write('MAIL FROM:<a@b>\r\n');
  expect(await line(secure)).toBe('250 secure MAIL FROM:<a@b>');
  secure.destroy();
  expect(made).toEqual([`127.0.0.1:${MAIL_PORT}`]);
});

test("connect(): plain, TLS from the start, and startTls(), as Cloudflare's", async () => {
  const text = async (socket: CellSocket) =>
    new TextDecoder().decode((await socket.readable.getReader().read()).value);
  // 'starttls': plain until asked.
  const starting = connect(`127.0.0.1:${MAIL_PORT}`, {
    secureTransport: 'starttls',
  });
  const reader = starting.readable.getReader();
  const writer = starting.writable.getWriter();
  expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe(
    '220 mail.test ESMTP',
  );
  await writer.write(new TextEncoder().encode('STARTTLS\r\n'));
  expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe(
    '220 go ahead',
  );
  reader.releaseLock();
  writer.releaseLock();
  // (The test's authority is not among this process's roots: the handshake is refused, by this process.)
  const upgraded = (
    starting as CellSocket & { startTls(options?: object): CellSocket }
  ).startTls({ expectedServerHostname: 'localhost' });
  expect(upgraded.opened).rejects.toThrow();
  expect(() =>
    connect('127.0.0.1:1', { secureTransport: 'sometimes' }),
  ).toThrow("'off', 'on' or 'starttls'");
  // 'off' is the stream as it is.
  const plainSocket = connect(`127.0.0.1:${MAIL_PORT}`);
  expect((await text(plainSocket)).trim()).toBe('220 mail.test ESMTP');
  await plainSocket.close();
});

test("Bun.connect, and connect() over the runtime's sockets: the peer is checked against the name asked for, not the place connected to", async () => {
  const before = made.length;
  // The API's certificate names `localhost` and is signed by an authority this process does not trust.
  const refused = await new Promise<string>((resolve) => {
    Bun.connect({
      hostname: 'localhost',
      port: api.port as number,
      tls: true,
      socket: {
        handshake: (_socket, success, error) =>
          resolve(success ? 'trusted' : String(error?.message)),
        data() {},
        error: (_socket, error) => resolve(error.message),
      },
    });
  });
  expect(refused).not.toBe('trusted');
  // With the authority given, the name asked for is what is checked.
  const withAuthority = (hostname: string) =>
    new Promise<string>((resolve) => {
      Bun.connect({
        hostname,
        port: api.port as number,
        tls: { ca: readFileSync(join(dir, 'ca.pem'), 'utf8') },
        socket: {
          handshake: (socket, success, error) => {
            resolve(success ? 'trusted' : String(error?.message));
            socket.end();
          },
          data() {},
          error: (_socket, error) => resolve(error.message),
        },
      });
    });
  expect(await withAuthority('localhost')).toBe('trusted');
  expect(await withAuthority('127.0.0.1')).toContain('altnames');
  expect(made.slice(before)).toEqual([
    `localhost:${api.port}`,
    `localhost:${api.port}`,
    `127.0.0.1:${api.port}`,
  ]);
  // `connect()` as an app process has it: the runtime's sockets beneath.
  const plainSocket = connectOverSockets()(`127.0.0.1:${MAIL_PORT}`);
  expect(
    new TextDecoder()
      .decode((await plainSocket.readable.getReader().read()).value)
      .trim(),
  ).toBe('220 mail.test ESMTP');
  await plainSocket.close();
  expect(
    connectOverSockets()(`localhost:${api.port}`, { secureTransport: 'on' })
      .opened,
  ).rejects.toThrow();
});
