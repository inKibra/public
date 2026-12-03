// What a cell's socket costs by each path to the node, measured
// (docs/environments.md, "Sockets"): a plain echo peer, 200 round trips of
// 64 bytes and 32 MiB there and back, from a handler and from a Durable
// Object, by `node:net`, `Bun.connect` and `connect()`; and 20 round trips
// from an object that writes its storage before each.
//
// A cell's `node:net` and `Bun.connect` go to a socket the node makes for
// the connection. With SOCKETS=loopback the nodes refuse that
// (INKIBRA_CELL_DIRECT_SOCKETS=0) and the cell carries them on its channel
// through a port of its own, as it did before; `connect()` is on the
// channel either way.
//
// usage: [SOCKETS=loopback] bun drills/socket-paths.ts [--dir DIR] [--out FILE]

import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { cloudflareOnCell } from '../cloudflare/plugin';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/socket-paths' },
    out: { type: 'string', default: '/tmp/inkibra-cell/socket-paths.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 22140;
const LOOPBACK = process.env.SOCKETS === 'loopback';
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1500)}`}`,
  );
  if (!ok) failures.push(what);
}

// ---- the peers --------------------------------------------------------------------------
const sh = (command: string[]) => {
  const ran = Bun.spawnSync(command, { cwd: fleet.dir });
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
  '/CN=cell drill authority',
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
  join(fleet.dir, 'peer.ext'),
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
const keys = {
  key: Bun.file(join(fleet.dir, 'peer.key')),
  cert: Bun.file(join(fleet.dir, 'peer.pem')),
};
// What a payments API answers.
const api = Bun.serve({
  port: BASE + 90,
  hostname: '127.0.0.1',
  tls: keys,
  async fetch(request) {
    if (
      new URL(request.url).pathname === '/v1/customers' &&
      request.method === 'POST'
    )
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
const sockets = Bun.serve({
  port: BASE + 91,
  hostname: '127.0.0.1',
  tls: keys,
  fetch: (request, server) =>
    server.upgrade(request) ? undefined : new Response('no', { status: 400 }),
  websocket: { message: (ws, message) => void ws.send(`echo ${message}`) },
});
// Lines echoed, over TLS.
const echo = Bun.listen({
  hostname: '127.0.0.1',
  port: BASE + 92,
  tls: keys,
  socket: {
    data: (socket, bytes) => void socket.write(`echo ${bytes.toString()}`),
  },
});
// A mail server's opening (STARTTLS).
const MAIL_PORT = BASE + 93;
const mail = Bun.spawn(
  [
    'python3',
    join(ROOT, 'celld-node/__tests__/fixtures/peers/starttls.py'),
    String(MAIL_PORT),
    join(fleet.dir, 'peer.key'),
    join(fleet.dir, 'peer.pem'),
  ],
  { stdout: 'pipe', stderr: 'inherit' },
);
await (mail.stdout as ReadableStream<Uint8Array>).getReader().read();
const DATABASE =
  process.env.CELL_TEST_PG ??
  'postgres://postgres:drill@127.0.0.1:25432/postgres';
const peers = {
  api: `localhost:${api.port}`,
  sockets: `localhost:${sockets.port}`,
  mail: `localhost:${MAIL_PORT}`,
  echo: `localhost:${echo.port}`,
  database: DATABASE,
  elsewhere: 'example.com',
};
// Bytes back as they came.
const heldBack = new WeakMap<object, Buffer[]>();
const plainEcho = Bun.listen({
  hostname: '127.0.0.1',
  port: BASE + 94,
  socket: {
    data(socket, bytes) {
      const wrote = socket.write(bytes);
      if (wrote < bytes.length) {
        const held = heldBack.get(socket) ?? [];
        heldBack.set(socket, held);
        held.push(Buffer.from(bytes.subarray(Math.max(wrote, 0))));
      }
    },
    drain(socket) {
      const held = heldBack.get(socket) ?? [];
      while (held.length > 0) {
        const head = held[0] as Buffer;
        const wrote = socket.write(head);
        if (wrote < head.length) {
          held[0] = head.subarray(Math.max(wrote, 0));
          return;
        }
        held.shift();
      }
    },
  },
});
const PLAIN = `127.0.0.1:${plainEcho.port}`;
const HOSTS = [
  peers.api,
  peers.sockets,
  peers.mail,
  peers.echo,
  PLAIN,
  new URL(DATABASE).host,
  // The same peers by address, to show a certificate is checked against what was asked for.
  `127.0.0.1:${api.port}`,
  `127.0.0.1:${echo.port}`,
];

// ---- the fleet -----------------------------------------------------------------------------
const bucket = await fleet.bucket('cell-socket-paths', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
// The node is given the drill's authority: its deployments' processes trust it.
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `n${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
    keyFile,
    env: {
      INKIBRA_CELL_CA_FILE: join(fleet.dir, 'ca.pem'),
      ...(LOOPBACK ? { INKIBRA_CELL_DIRECT_SOCKETS: '0' } : {}),
    },
  });

// The libraries, from the repository's store (this package depends on none of them).
const store = join(ROOT, '../../node_modules/.bun');
// Each by the file a Node application gets: under Bun's own conditions
// `stripe` is its `fetch` build, which opens no Node socket.
const ENTRY: Record<string, string> = {
  stripe: 'esm/stripe.esm.node.js',
  ws: 'wrapper.mjs',
  postgres: 'src/index.js',
};
const stored = (name: string): string => {
  const found = readdirSync(store)
    .filter((entry) => entry.startsWith(`${name}@`))
    .sort()
    .at(-1);
  if (found === undefined) throw new Error(`${name} is not in the store`);
  return join(store, found, 'node_modules', name, ENTRY[name] as string);
};
const built = await Bun.build({
  entrypoints: [
    join(ROOT, 'celld-node/__tests__/fixtures/workers/dialer.cell.ts'),
  ],
  outdir: join(fleet.dir, 'dialer'),
  target: 'bun',
  define: {
    __HOSTS__: JSON.stringify([...HOSTS, new URL(bucket.endpoint).host]),
    __BUCKET__: JSON.stringify({
      endpoint: bucket.endpoint,
      bucket: bucket.bucket,
      accessKeyId: bucket.key,
      secretAccessKey: bucket.secret,
    }),
  },
  plugins: [
    {
      name: 'from-the-store',
      setup: (build) =>
        void build.onResolve(
          { filter: /^(stripe|ws\/wrapper\.mjs|postgres)$/ },
          (args) => ({
            path: stored(args.path.split('/')[0] as string),
          }),
        ),
    },
    cloudflareOnCell,
  ],
});
if (!built.success)
  throw new AggregateError(built.logs, 'bundling dialer.cell.ts failed');
const bundle = built.outputs[0]?.path as string;
const made = await createEnvironment(bucket.store, FLEET, 'dialer', 'main', {
  switches: { effects: 'on' },
});
await waitForGeneration(bucket.store, FLEET, made.generation, {
  timeoutMs: 30_000,
  intervalMs: 100,
});
const deployed = await deploy({
  store: bucket.store,
  bundle,
  app: bundle,
  deployment: 'dialer',
  environment: made.route.id,
  name: 'main',
  vars: {},
});
if (deployed.seq !== null)
  await waitForNodes(bucket.store, 'dialer', made.route.id, deployed.seq, {
    timeoutMs: 60_000,
  });
const host = made.route.hostnames[0] as string;

type Measured = { medianMs: number; p95Ms: number; bulkMiBps: number | null };
const rows: Record<string, unknown>[] = [];
try {
  for (const [where, way] of [
    ['handler', 'measure-net'],
    ['handler', 'measure-bun'],
    ['handler', 'measure-connect'],
    ['object', 'measure-net'],
    ['object', 'measure-bun'],
    ['object', 'measure-connect'],
    ['object', 'measure-net-writing'],
    ['object', 'measure-connect-writing'],
  ] as const) {
    // (Asked of the node the object lives on is not known here: each is asked of node 0.)
    const response = await fetch(
      `http://127.0.0.1:${(ports[0] as number) + 100}${where === 'object' ? '/object' : '/'}`,
      {
        method: 'POST',
        headers: { host },
        body: JSON.stringify({ way, peers: { ...peers, plain: PLAIN } }),
        signal: AbortSignal.timeout(180_000),
      },
    );
    const answer = (await response.json()) as {
      ok?: Measured;
      refused?: string;
    };
    rows.push({
      where,
      way: way.replace('measure-', ''),
      ...(answer.ok ?? { refused: answer.refused }),
    });
    log(
      `${where.padEnd(8)} ${way.replace('measure-', '').padEnd(16)} ${JSON.stringify(answer.ok ?? answer.refused)}`,
    );
  }
} catch (error) {
  check(
    'the measurements ran to their end',
    false,
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error),
  );
} finally {
  results.paths = LOOPBACK ? 'loopback' : 'direct';
  results.rows = rows;
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  api.stop(true);
  sockets.stop(true);
  echo.stop(true);
  plainEcho.stop(true);
  mail.kill();
  fleet.stop();
}
log(
  `socket-paths (${LOOPBACK ? 'loopback' : 'direct'}): timings ${JSON.stringify(rows)}`,
);
process.exit(failures.length === 0 ? 0 : 1);
