// Sockets a deployment's code owns, on a local fleet of three nodes
// (docs/environments.md, "Sockets"): a Worker's handler and its Durable
// Object reach their peers the way applications' libraries do, with Node's
// own modules and `connect()`. Neither process has a network: the node
// makes each connection, to a host the release names, and the bytes (and
// any TLS) are the process's.
//
// Each of these from the handler and from the object:
//
//   1. `node:https`: a POST, the peer's certificate checked in the process
//      against the authority the node was given (`INKIBRA_CELL_CA_FILE`).
//   2. The Stripe SDK with its Node HTTP client.
//   3. The `ws` library over `wss://`.
//   4. postgres.js over `node:net`, to a real Postgres.
//   5. STARTTLS, as a mail library does it and by `connect()`'s `startTls()`.
//   6. `connect()` with TLS from the first byte.
//   7. A host the release does not name is refused, with the reason.
//
// usage: bun drills/sockets.ts [--dir DIR] [--out FILE]   (a Postgres at CELL_TEST_PG, the drills' `cell-pg` by default)

import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey, setSecrets } from '../cli/secrets';
import { cloudflareOnCell } from '../cloudflare/plugin';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/sockets' },
    out: { type: 'string', default: '/tmp/inkibra-cell/sockets.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21940;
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
const HOSTS = [
  peers.api,
  peers.sockets,
  peers.mail,
  peers.echo,
  new URL(DATABASE).host,
  // The same peers by address, to show a certificate is checked against what was asked for.
  `127.0.0.1:${api.port}`,
  `127.0.0.1:${echo.port}`,
];

// ---- the fleet -----------------------------------------------------------------------------
const bucket = await fleet.bucket('cell-sockets', BASE);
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
    env: { INKIBRA_CELL_CA_FILE: join(fleet.dir, 'ca.pem') },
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
// The bucket's keys: the environment's, which only the node reads.
await setSecrets(bucket.store, FLEET, 'dialer', made.route.id, {
  FILES_KEY: bucket.key,
  FILES_SECRET: bucket.secret,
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

type Dialed = { ok?: unknown; refused?: string; error?: string };
async function dial(
  node: number,
  where: 'handler' | 'object',
  way: string,
): Promise<Dialed> {
  for (const started = Date.now(); ; await Bun.sleep(300)) {
    const response = await fetch(
      `http://127.0.0.1:${(ports[node % NODES] as number) + 100}${where === 'object' ? '/object' : '/'}`,
      {
        method: 'POST',
        headers: { host },
        body: JSON.stringify({ way, peers }),
        signal: AbortSignal.timeout(60_000),
      },
    ).catch(() => undefined);
    if (response !== undefined && response.status < 500)
      return (await response.json()) as Dialed;
    if (Date.now() - started > 60_000)
      throw new Error(`${way}: ${response?.status ?? 'no answer'}`);
  }
}
/** A way of dialing, from a handler and from the object; `good` says what a right answer is. */
async function both(
  n: number,
  what: string,
  way: string,
  good: (answer: unknown) => boolean,
) {
  const answers = {
    handler: await dial(n, 'handler', way),
    object: await dial(n + 1, 'object', way),
  };
  check(
    `${n} ${what}`,
    good(answers.handler.ok) && good(answers.object.ok),
    answers,
  );
}
const same = (a: unknown, b: unknown) => Bun.deepEquals(a, b);

try {
  await both(
    1,
    'node:https: a POST reaches the API from the handler and from the object, the peer trusted by the authority the node was given',
    'https',
    (answer) =>
      same(answer, {
        status: 200,
        body: {
          id: 'cus_1',
          object: 'customer',
          email: 'ann@example.com',
          key: 'Bearer by-hand',
        },
      }),
  );
  await both(
    2,
    'the Stripe SDK, with its Node HTTP client, creates a customer',
    'stripe',
    (answer) =>
      (answer as { id?: string; email?: string } | undefined)?.id === 'cus_1' &&
      (answer as { email?: string }).email === 'bob@example.com',
  );
  await both(
    3,
    'the ws library opens a secure WebSocket and hears its echo',
    'ws',
    (answer) => answer === 'echo hello',
  );
  await both(
    3,
    "ws by its name (Bun's own), through the process's proxy: emitted, listener and property events, a ping answered, a clean close",
    'ws-bun',
    (answer) =>
      same(answer, {
        heard: [
          'emitted echo hello',
          'listener echo hello',
          'property echo hello',
        ],
        code: 1000,
      }),
  );
  const bunRefused = {
    handler: await dial(0, 'handler', 'ws-bun-elsewhere'),
    object: await dial(1, 'object', 'ws-bun-elsewhere'),
  };
  check(
    "3 ws by its name to a host the release does not name is refused, with the node's reason",
    String(bunRefused.handler.refused).includes(
      "not among this Worker's outbound hosts",
    ) && String(bunRefused.object.refused).includes('is not allowed'),
    bunRefused,
  );
  await both(
    4,
    'postgres.js, over node:net, asks a real Postgres and gets its row',
    'postgres',
    (answer) => same(answer, [{ answer: 42 }]),
  );
  await both(
    5,
    'STARTTLS as a mail library does it: plain, then TLS over the same connection, the peer trusted',
    'starttls-node',
    (answer) =>
      same(answer, {
        said: [
          '220 mail.test ESMTP',
          '220 go ahead',
          '250 secure MAIL FROM:<a@b>',
        ],
        authorized: true,
      }),
  );
  await both(
    5,
    "STARTTLS by connect()'s startTls()",
    'starttls-connect',
    (answer) =>
      same(answer, {
        said: [
          '220 mail.test ESMTP',
          '220 go ahead',
          '250 secure RCPT TO:<c@d>',
        ],
      }),
  );
  await both(
    6,
    'connect() with TLS from the first byte',
    'connect-on',
    (answer) => answer === 'echo ping',
  );
  await both(
    6,
    'Bun.connect with TLS',
    'bun-connect',
    (answer) => answer === 'echo ping',
  );
  const bunFetch = {
    handler: await dial(0, 'handler', 'bun-fetch'),
    object: await dial(1, 'object', 'bun-fetch'),
  };
  check(
    "6 Bun.fetch, which cannot be replaced: in a handler it takes the node's proxy from the environment; in a cell it reaches nothing (a cell's fetch is the node's to send)",
    same(bunFetch.handler.ok, { status: 200, email: 'cy@example.com' }) &&
      String(bunFetch.object.refused).includes('ECONNREFUSED'),
    bunFetch,
  );
  const misnamed = {
    handler: await dial(0, 'handler', 'misnamed'),
    object: await dial(1, 'object', 'misnamed'),
    handlerBun: await dial(2, 'handler', 'misnamed-bun'),
    objectBun: await dial(0, 'object', 'misnamed-bun'),
  };
  check(
    '6 a peer reached by its address, whose certificate names it otherwise, is not trusted: by node:https and by Bun.connect',
    Object.values(misnamed).every((answer) =>
      /altnames|certificate|not trusted/i.test(String(answer.refused)),
    ),
    misnamed,
  );
  // ---- a bucket, the node's ------------------------------------------------------------
  const s3 = await dial(0, 'handler', 's3');
  const r2 = await dial(1, 'object', 'r2');
  const back = await dial(2, 'handler', 's3-reads-r2');
  check(
    "8 a bucket the node keeps, by R2's interface in a handler: an object written and read, 12 MiB, deleted; a Durable Object reads it and the handler reads what that wrote; neither process holds the bucket's keys",
    same(s3.ok, {
      text: 'hello from s3',
      wrote: 12 * 1024 * 1024,
      size: 12 * 1024 * 1024,
      gone: true,
      keys: [],
    }) &&
      r2.ok === 'hello from s3' &&
      back.ok === 'hello from r2',
    { s3, r2, back },
  );
  const refused = {
    handler: await dial(0, 'handler', 'elsewhere'),
    object: await dial(1, 'object', 'elsewhere'),
  };
  check(
    '7 a host the release does not name is refused to a library as to anything, with the reason',
    String(refused.handler.refused).includes(
      "not among this Worker's outbound hosts",
    ) && String(refused.object.refused).includes('is not allowed'),
    refused,
  );
} catch (error) {
  check(
    'the drill ran to its end',
    false,
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error),
  );
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  api.stop(true);
  sockets.stop(true);
  echo.stop(true);
  mail.kill();
  fleet.stop();
}
log(
  failures.length === 0
    ? 'sockets: all checks passed'
    : `sockets: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
