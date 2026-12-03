// Cloudflare Workers as deployments on a fleet (docs/environments.md,
// "Workers"), on three celld nodes over one bucket, with a Postgres (PGlite
// behind the wire protocol). Two Workers, written as Workers are, each its
// own deployment:
//
//   front   forwards `/shop/*` to the shop Worker over a service binding,
//           and reads the shop's Durable Objects through a namespace binding
//   shop    a `fetch` handler, a Durable Object class, a database binding
//           and a secret
//
//   1. A request for the front door's hostname goes front Worker -> service
//      binding -> shop Worker -> Durable Object (a cell) and back.
//   2. The shop Worker's database binding is Bun's `SQL`, already open: it
//      reads and writes, in a transaction too. The Durable Object's write to
//      the same database arrives (through the output gate).
//   3. The Worker's `env`: configuration, its declared secret as a value,
//      the same object between requests; the front door has no such secret.
//   4. The front door reads the shop's Durable Object through its own
//      namespace binding.
//   5. `ctx.waitUntil` finishes after the response.
//   6. A rotated secret reaches the Worker's `env` with no release.
//   7. The database's password is in no process's env.
//   8. WebSockets: clients connected through three nodes share a room
//      held by one Durable Object; the object sleeps and a frame starts it
//      again with its sockets; a close is seen by the rest.
//   9. An event stream through the service binding arrives as it is sent:
//      the front door's client has the first event before the shop Worker
//      sends the last.
//  10. A call over a service binding that its caller aborts ends when it
//      aborts (a workflow delivery's timeout), from a Worker's handler and
//      from a Durable Object.
//  11. A Durable Object that wrote calls a Worker that writes the database
//      (a workflow step's delivery): the call is answered.
//  12. A write reaches an object while long polls wait on it (a stream's
//      readers and its append), and ends them.
//
// usage: bun drills/workers.ts [--dir DIR] [--out FILE]

import { SQL } from 'bun';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey, setSecrets } from '../cli/secrets';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/workers' },
    out: { type: 'string', default: '/tmp/inkibra-cell/workers.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const FLEET = 'dev';
const BASE = 20740;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const PG_PORT = BASE + 60;
// DRILL_DATABASE_URL_FILE: a file holding the URL of a real Postgres to use
// in place of the local stand-in (its `orders` and `hits_index` tables are
// dropped before and after). A file, so the password is in no environment.
const EXTERNAL_DATABASE =
  process.env.DRILL_DATABASE_URL_FILE === undefined
    ? undefined
    : readFileSync(process.env.DRILL_DATABASE_URL_FILE, 'utf8').trim();
const PG_PASSWORD =
  EXTERNAL_DATABASE === undefined
    ? 'drill-database-password'
    : decodeURIComponent(new URL(EXTERNAL_DATABASE).password);
const DATABASE_URL =
  EXTERNAL_DATABASE ??
  `postgres://shop:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/postgres`;
const dropTables = async () => {
  if (EXTERNAL_DATABASE === undefined) return;
  const sql = new SQL({
    url: EXTERNAL_DATABASE,
    tls: !EXTERNAL_DATABASE.includes('sslmode=disable'),
    max: 1,
    prepare: false,
  });
  await sql`DROP TABLE IF EXISTS orders, hits_index`;
  await sql.close();
};
const fixtures = join(ROOT, 'celld-node/__tests__/fixtures/workers');

const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 800)}`}`,
  );
  if (!ok) failures.push(what);
}
function build(entry: string): string {
  const file = join(fleet.dir, entry.replace('.ts', '.js'));
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(fixtures, entry),
    '--target',
    'bun',
    '--outfile',
    file,
  ]);
  if (built.exitCode !== 0)
    throw new Error(`bun build ${entry}: ${built.stderr}`);
  return file;
}
/** A request for `hostname` at a node's public app port. */
async function web<T>(
  node: number,
  hostname: string,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: T }> {
  const started = Date.now();
  for (;;) {
    const response = await fetch(
      `http://127.0.0.1:${(ports[node % NODES] as number) + 100}${path}`,
      {
        ...init,
        headers: { ...(init?.headers ?? {}), host: hostname },
        signal: AbortSignal.timeout(30_000),
      },
    );
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {}
    // An environment that has just arrived on a node is retried.
    if (response.status < 500 || Date.now() - started > 30_000)
      return { status: response.status, body: body as T };
    await Bun.sleep(300);
  }
}

if (EXTERNAL_DATABASE === undefined)
  fleet.children.push(
    Bun.spawn(
      [
        fleet.bun,
        join(ROOT, 'drills/pglite-server.ts'),
        '--port',
        String(PG_PORT),
      ],
      { stdout: Bun.file(join(fleet.dir, 'pglite.log')), stderr: 'inherit' },
    ),
  );
await dropTables();
const bucket = await fleet.bucket('cell-workers', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `n${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
    keyFile,
  });

async function environment(
  deployment: string,
  bundle: string,
  secrets?: Record<string, string>,
) {
  const made = await createEnvironment(
    bucket.store,
    FLEET,
    deployment,
    'main',
    { switches: { effects: 'on' } },
  );
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  if (secrets !== undefined)
    await setSecrets(bucket.store, FLEET, deployment, made.route.id, secrets);
  // A Worker's bundle is the deployment's cells and its app (`cell deploy --worker`).
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment,
    environment: made.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, deployment, made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  return made.route;
}

try {
  const shop = await environment('shop', build('shop.cell.ts'), {
    DATABASE_URL,
    API_TOKEN: 'token-A',
  });
  const front = await environment('front', build('front.cell.ts'));
  const shopHost = shop.hostnames[0] as string;
  const frontHost = front.hostnames[0] as string;
  const setup = await web<{ ok: boolean }>(0, shopHost, '/setup');
  check(
    'the shop Worker reaches its database',
    setup.status === 200 && setup.body.ok === true,
    setup,
  );

  // ---- 1 ----------------------------------------------------------------------
  type Counter = { ids: number[]; hasToken: boolean };
  const hits = [];
  for (let id = 1; id <= 6; id++)
    hits.push(await web<Counter>(id, frontHost, `/shop/hit?key=a&id=${id}`));
  const through = hits.at(-1);
  check(
    '1 front Worker -> service binding -> shop Worker -> Durable Object, from every node',
    hits.every((hit) => hit.status === 200) &&
      JSON.stringify(through?.body.ids) === '[1,2,3,4,5,6]',
    hits.map((hit) => hit.status),
  );

  // ---- 2 ----------------------------------------------------------------------
  const stored = await web<{ stored: number }>(1, frontHost, '/shop/orders', {
    method: 'POST',
    body: JSON.stringify({ id: 1, note: 'first' }),
    headers: { 'content-type': 'application/json' },
  });
  await web(2, shopHost, '/orders', {
    method: 'POST',
    body: JSON.stringify({ id: 2, note: 'second' }),
    headers: { 'content-type': 'application/json' },
  });
  type Orders = {
    orders: { id: number; note: string }[];
    index: { counter: string; id: number }[];
  };
  const orders = await web<Orders>(0, shopHost, '/orders');
  check(
    '2 the database binding reads and writes, in a transaction too',
    stored.status === 200 &&
      JSON.stringify(orders.body.orders) ===
        JSON.stringify([
          { id: 1, note: 'first' },
          { id: 2, note: 'second' },
        ]),
    { stored, orders },
  );
  check(
    "2 the Durable Object's writes to the database arrived",
    JSON.stringify(orders.body.index.map((row) => row.id)) ===
      '[1,2,3,4,5,6]' &&
      orders.body.index.every((row) => row.counter === 'a') &&
      through?.body.hasToken === true,
    orders.body.index,
  );

  // ---- 3 ----------------------------------------------------------------------
  type Who = {
    process: string;
    caller: string | null;
    tokenTail: string | null;
    region: string | null;
    sameEnv: boolean;
  };
  await web<Who>(0, shopHost, '/whoami');
  const direct = await web<Who>(0, shopHost, '/whoami');
  const viaFront = await web<Who>(0, frontHost, '/shop/whoami');
  const frontWho = await web<{ hasToken: boolean }>(0, frontHost, '/whoami');
  check(
    "3 the Worker's env has its configuration and its secret, and is the same object between requests",
    direct.body.tokenTail === 'A' &&
      direct.body.region === 'local' &&
      direct.body.sameEnv &&
      direct.body.caller === null,
    direct,
  );
  check(
    '3 through the service binding the shop sees the caller as deployment:front; the front door has no such secret',
    viaFront.body.caller === 'deployment:front' &&
      viaFront.body.process === direct.body.process &&
      frontWho.body.hasToken === false,
    { viaFront, frontWho },
  );

  // A client cannot name itself a caller: the node drops what only it may say.
  const forged = await web<Who>(0, shopHost, '/whoami', {
    headers: {
      'x-cell-caller': 'deployment:front',
      'x-cell-service-from': 'front',
    },
  });
  check(
    '3 a public request that claims to be another deployment is not believed',
    forged.status === 200 && forged.body.caller === null,
    forged,
  );

  // ---- 4 ----------------------------------------------------------------------
  const across = await web<Counter>(1, frontHost, '/counter?key=a');
  check(
    "4 the front door reads the shop's Durable Object through its own namespace binding",
    across.status === 200 &&
      JSON.stringify(across.body.ids) === '[1,2,3,4,5,6]',
    across,
  );

  // ---- 5 ----------------------------------------------------------------------
  const accepted = await web<{ accepted: boolean }>(0, shopHost, '/later?id=9');
  const atOnce = await web<Orders>(0, shopHost, '/orders');
  await Bun.sleep(1500);
  const after = await web<Orders>(0, shopHost, '/orders');
  check(
    '5 waitUntil finishes after the response',
    accepted.body.accepted === true &&
      !atOnce.body.orders.some((o) => o.id === 9) &&
      after.body.orders.some((o) => o.id === 9 && o.note === 'later'),
    { atOnce: atOnce.body.orders, after: after.body.orders },
  );

  // ---- 6 ----------------------------------------------------------------------
  const rotated = await setSecrets(bucket.store, FLEET, 'shop', shop.id, {
    API_TOKEN: 'token-B',
  });
  await waitForNodes(bucket.store, 'shop', shop.id, rotated.seq ?? 0, {
    timeoutMs: 60_000,
    intervalMs: 200,
  });
  const afterRotation = await Promise.all(
    [0, 1, 2].map((node) => web<Who>(node, shopHost, '/whoami')),
  );
  const stillWorks = await web<Orders>(0, shopHost, '/orders');
  check(
    "6 a rotated secret is in the Worker's env on every node, and its database still answers",
    afterRotation.every((who) => who.body.tokenTail === 'B') &&
      stillWorks.status === 200,
    {
      afterRotation: afterRotation.map((who) => who.body),
      stillWorks: stillWorks.status,
    },
  );

  // ---- 7 ----------------------------------------------------------------------
  // The Worker's own process is sandboxed as a cell's is, but for the
  // network: of the node it sees its bundle and its sockets.
  type Surroundings = {
    environment: string[];
    root: string[] | string;
    listed: number | string;
    read: number | string;
    processes: number | string;
  };
  const surroundings = await Promise.all(
    [0, 1, 2].map((node) =>
      web<Surroundings>(
        node,
        shopHost,
        `/surroundings?read=${encodeURIComponent(keyFile)}&list=${encodeURIComponent(fleet.dir)}`,
      ),
    ),
  );
  const GIVEN = [
    'CELL_APP_SOCKET',
    'CELL_EGRESS_SOCKET',
    'CELL_HOST_SOCKET',
    'CELL_HTTP_ENTRY',
    'CELL_LANDLOCK_ABI',
    'HOME',
    'PATH',
    'PWD',
    // The node's proxy, for the clients that take theirs from the environment (executor/egress.ts).
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
  ];
  check(
    "7 the Worker's process has an environment of its own, cannot list the machine's root or read the fleet's key or the node's directory, and sees only its own processes",
    surroundings.every(
      ({ body }) =>
        body.environment.every((name) => GIVEN.includes(name)) &&
        String(body.root).startsWith('refused') &&
        String(body.read).startsWith('refused') &&
        String(body.listed).startsWith('refused') &&
        typeof body.processes === 'number' &&
        body.processes <= 4,
    ),
    surroundings.map(({ body }) => body),
  );
  const leaked: string[] = [];
  for (const child of Bun.spawnSync([
    'bash',
    '-c',
    `grep -lsa -- '${PG_PASSWORD}' /proc/[0-9]*/environ 2>/dev/null || true`,
  ])
    .stdout.toString()
    .split('\n'))
    if (child !== '') leaked.push(child);
  for (const prefix of ['deployments/', 'routing/']) {
    for (const object of await bucket.store.list(prefix)) {
      const bytes = await bucket.store.get(object);
      if (bytes !== null && Buffer.from(bytes).includes(PG_PASSWORD))
        leaked.push(object);
    }
  }
  check(
    "7 the database's password is in no process's environment and no stored object",
    leaked.length === 0,
    leaked,
  );

  // ---- 8: WebSockets ------------------------------------------------------------
  type RoomView = { instance: string; connected: string[]; lines: string[] };
  const room = async () =>
    (await web<RoomView>(0, shopHost, '/room?room=lobby')).body;
  const connect = (node: number, hostname: string, name: string) =>
    new Promise<{ socket: WebSocket; heard: string[] }>((resolve, reject) => {
      const heard: string[] = [];
      // (Bun's client takes request headers: the node routes by `Host`.)
      const socket = new WebSocket(
        // (cat's attachment is serialized before its socket is accepted: GitSpace's relay does that.)
        `ws://127.0.0.1:${(ports[node] as number) + 100}/room?room=lobby&name=${name}${name === 'cat' ? '&early' : ''}`,
        { headers: { host: hostname } } as never,
      );
      socket.onmessage = (event) => heard.push(String(event.data));
      socket.onopen = () => resolve({ socket, heard });
      socket.onerror = () =>
        reject(new Error(`${name} did not connect through node ${node}`));
    });
  const heardBy = async (
    who: { heard: string[] },
    line: string,
    within = 15_000,
  ) => {
    const started = Date.now();
    while (!who.heard.includes(line) && Date.now() - started < within)
      await Bun.sleep(25);
    return who.heard.includes(line);
  };
  // Three clients, each through another node; the room's object runs on one.
  const ann = await connect(0, shopHost, 'ann');
  const bob = await connect(1, shopHost, 'bob');
  const cat = await connect(2, frontHost, 'cat');
  const welcomed =
    (await heardBy(ann, 'welcome ann')) &&
    (await heardBy(bob, 'welcome bob')) &&
    (await heardBy(cat, 'welcome cat'));
  ann.socket.send('hello');
  const first =
    (await heardBy(ann, 'ann: hello')) &&
    (await heardBy(bob, 'ann: hello')) &&
    (await heardBy(cat, 'ann: hello'));
  const asleep = await room();
  check(
    '8 clients on three nodes (one through the front door) share a room: a frame from one reaches all',
    welcomed &&
      first &&
      JSON.stringify(asleep.connected) === '["ann","bob","cat"]',
    { welcomed, first, asleep, ann: ann.heard, bob: bob.heard, cat: cat.heard },
  );
  // The object is put to sleep; the clients stay connected, and a frame starts it again.
  let slept = false;
  for (let attempt = 0; attempt < 20 && !slept; attempt++) {
    for (const port of ports) {
      const response = await fetch(
        `http://127.0.0.1:${port + 1}/evict/agent:shop$${shop.id}$lobby`,
        { method: 'POST', signal: AbortSignal.timeout(30_000) },
      ).catch(() => null);
      slept = slept || response?.ok === true;
      await response?.body?.cancel();
    }
    if (!slept) await Bun.sleep(250);
  }
  bob.socket.send('anyone there?');
  const woke =
    (await heardBy(ann, 'bob: anyone there?')) &&
    (await heardBy(cat, 'bob: anyone there?'));
  const awake = await room();
  check(
    '8 the object slept and a frame started it again: the sockets are still its own',
    slept &&
      woke &&
      awake.instance !== asleep.instance &&
      JSON.stringify(awake.connected) === '["ann","bob","cat"]' &&
      JSON.stringify(awake.lines) ===
        JSON.stringify(['ann: hello', 'bob: anyone there?']),
    { slept, woke, before: asleep.instance, awake },
  );
  // A client leaves; the others are told, and the object no longer lists it.
  cat.socket.close(1000, 'bye');
  const left =
    (await heardBy(ann, 'cat left')) && (await heardBy(bob, 'cat left'));
  const end = await room();
  check(
    '8 a client that closes is gone from the object, and the others hear of it',
    left && JSON.stringify(end.connected) === '["ann","bob"]',
    { left, end },
  );
  // Each frame arrives once, in order.
  for (let n = 1; n <= 20; n++) ann.socket.send(`n${n}`);
  await heardBy(bob, 'ann: n20');
  const ordered = bob.heard.filter((line) => line.startsWith('ann: n'));
  check(
    '8 frames arrive in the order they were sent, each once',
    JSON.stringify(ordered) ===
      JSON.stringify(Array.from({ length: 20 }, (_, i) => `ann: n${i + 1}`)),
    ordered,
  );
  ann.socket.close();
  bob.socket.close();
  results.websockets = {
    rooms: end.lines.length,
    events: fleet.events('app').length,
  };

  // ---- 9 ----------------------------------------------------------------------
  {
    const opened = Date.now();
    const response = await fetch(
      `http://127.0.0.1:${(ports[0] as number) + 100}/shop/events`,
      { headers: { host: frontHost }, signal: AbortSignal.timeout(30_000) },
    );
    const events: { n: number; at: number; heard: number }[] = [];
    const decoder = new TextDecoder();
    let pending = '';
    for await (const part of response.body ?? []) {
      pending += decoder.decode(part, { stream: true });
      for (;;) {
        const end = pending.indexOf('\n\n');
        if (end < 0) break;
        const line = pending.slice(0, end).replace(/^data: /, '');
        pending = pending.slice(end + 2);
        events.push({
          ...(JSON.parse(line) as { n: number; at: number }),
          heard: Date.now(),
        });
      }
    }
    const first = events[0];
    const last = events.at(-1);
    check(
      '9 an event stream through the service binding arrives as it is sent',
      response.status === 200 &&
        response.headers.get('content-type') === 'text/event-stream' &&
        events.map((e) => e.n).join() === '1,2,3' &&
        first !== undefined &&
        last !== undefined &&
        first.heard < last.at,
      { status: response.status, events, ms: Date.now() - opened },
    );
    results.eventStream = {
      firstEventMs: first === undefined ? null : first.heard - opened,
      wholeMs: Date.now() - opened,
    };
  }

  // ---- 10 ---------------------------------------------------------------------
  {
    const patience = async (from: 'handler' | 'object') => {
      const response = await fetch(
        `http://127.0.0.1:${(ports[0] as number) + 100}/patience?slow=8000&within=1000&from=${from}`,
        { headers: { host: frontHost }, signal: AbortSignal.timeout(30_000) },
      );
      return (await response.json()) as {
        aborted?: string;
        answered?: number;
        ms: number;
      };
    };
    const handler = await patience('handler');
    const object = await patience('object');
    check(
      "10 a call over a service binding that its caller aborts after 1 s ends then, from a Worker's handler and from a Durable Object (the callee takes 8 s)",
      handler.aborted !== undefined &&
        handler.ms < 3000 &&
        object.aborted !== undefined &&
        object.ms < 3000,
      { handler, object },
    );
    results.abortedCall = { handler, object };
  }

  // ---- 14 ---------------------------------------------------------------------
  {
    const runs = [];
    for (const n of [2, 4, 8]) {
      const response = await fetch(
        `http://127.0.0.1:${(ports[n % NODES] as number) + 100}/concurrent?n=${n}`,
        { headers: { host: shopHost }, signal: AbortSignal.timeout(30_000) },
      );
      runs.push({
        n,
        ...((await response.json()) as {
          answered: number | string;
          ms: number;
        }),
      });
    }
    check(
      '14 several queries at once on one database connection are each answered (pipelined through the host)',
      runs.every((r) => r.answered === r.n && r.ms < 5000),
      runs,
    );
  }

  // ---- 15 ---------------------------------------------------------------------
  // The first round prepares the statements; a later one binds them all in
  // one write, and their answers come back apart (each query is a little
  // slower): the connection is the Worker's until the last is answered.
  // The stand-in (PGlite) is one backend behind every connection, so each
  // request's statements are its own (a statement one connection prepared
  // is on all of them).
  {
    const rounds = EXTERNAL_DATABASE === undefined ? 2 : 3;
    const runs = [];
    for (const n of [2, 4, 8]) {
      const response = await fetch(
        `http://127.0.0.1:${(ports[n % NODES] as number) + 100}/hyperdrive-concurrent?n=${n}&rounds=${rounds}&tag=${crypto.randomUUID()}`,
        { headers: { host: shopHost }, signal: AbortSignal.timeout(60_000) },
      );
      runs.push({
        n,
        ...((await response.json()) as {
          answered: number;
          stalled?: unknown;
          ms: number;
        }),
      });
    }
    check(
      '15 through Hyperdrive with postgres.js (one connection, prepared statements), queries at once are each answered',
      runs.every((r) => r.answered === r.n * rounds && r.stalled === undefined),
      runs,
    );
  }

  // ---- 16 ---------------------------------------------------------------------
  {
    const runs = [];
    for (const n of [1, 4, 8]) {
      const response = await fetch(
        `http://127.0.0.1:${(ports[n % NODES] as number) + 100}/hyperdrive-bun?n=${n}&tag=${crypto.randomUUID()}`,
        { headers: { host: shopHost }, signal: AbortSignal.timeout(60_000) },
      );
      runs.push({
        n,
        ...((await response.json()) as {
          answered: number | string;
          transaction?: { orders: number };
          error?: string;
          ms: number;
        }),
      });
    }
    check(
      "16 Bun's own client (Bun.SQL) connects with Hyperdrive's connection string: queries at once and a transaction are answered",
      runs.every(
        (r) => r.answered === r.n && typeof r.transaction?.orders === 'number',
      ),
      runs,
    );
  }

  // ---- 17 ---------------------------------------------------------------------
  {
    // Request after request, each opening Bun's client on Hyperdrive and
    // closing it (as each request of the web application does).
    const times: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const started = Date.now();
      const response = await fetch(
        `http://127.0.0.1:${(ports[i % NODES] as number) + 100}/hyperdrive-bun?n=1&tag=${crypto.randomUUID()}`,
        { headers: { host: shopHost }, signal: AbortSignal.timeout(60_000) },
      );
      await response.json();
      times.push(Date.now() - started);
    }
    check(
      '17 twelve requests in a row, each opening and closing Bun.SQL on Hyperdrive, each answered in under 2 s',
      times.every((ms) => ms < 2_000),
      times,
    );
  }

  // ---- 13 ---------------------------------------------------------------------
  {
    const at = (path: string) =>
      fetch(`http://127.0.0.1:${(ports[0] as number) + 100}${path}`, {
        headers: { host: frontHost },
        signal: AbortSignal.timeout(40_000),
      }).then((r) => r.json());
    await at('/arm-call');
    let calls: { outcome: string; ms: number }[] = [];
    const waited = Date.now();
    while (Date.now() - waited < 30_000) {
      calls = (await at('/alarm-calls')) as typeof calls;
      if (calls.length > 0 && calls.every((c) => c.outcome !== 'started'))
        break;
      await Bun.sleep(500);
    }
    check(
      "13 an alarm that wrote calls a Worker that writes the database: the call is answered (a workflow's delivery)",
      calls.length > 0 &&
        calls.every((c) => c.outcome === 'answered 200' && c.ms < 5000),
      calls,
    );
  }

  // ---- 12 ---------------------------------------------------------------------
  {
    const at = (node: number, path: string) =>
      fetch(
        `http://127.0.0.1:${(ports[node % NODES] as number) + 100}${path}`,
        {
          headers: { host: frontHost },
          signal: AbortSignal.timeout(40_000),
        },
      ).then(
        (r) =>
          r.json() as Promise<{
            heard?: string | null;
            ms?: number;
            notified?: number;
          }>,
      );
    // Three long polls waiting on one object (several open pages), then the write that ends them.
    const polls = [0, 1, 2].map((node) => at(node, '/wait?ms=15000'));
    await Bun.sleep(1500);
    const notifyAt = Date.now();
    const notified = await at(1, '/notify?value=hello');
    const notifyMs = Date.now() - notifyAt;
    const heard = await Promise.all(polls);
    check(
      '12 a write to an object reaches it while three long polls wait on it, and ends them (they do not hold it up)',
      notifyMs < 3000 &&
        heard.every((h) => h.heard === 'hello' && (h.ms ?? 99_999) < 5000),
      { notifyMs, notified, heard },
    );
  }

  // ---- 18 ---------------------------------------------------------------------
  {
    // A follow open on an object (an event stream through the front Worker),
    // and meanwhile a write to that object and a call to another one.
    const base = (node: number) =>
      `http://127.0.0.1:${(ports[node % NODES] as number) + 100}`;
    const watch = await fetch(`${base(0)}/watch?ms=15000`, {
      headers: { host: frontHost },
      signal: AbortSignal.timeout(40_000),
    });
    const reader = (watch.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    await reader.read(); // open
    await Bun.sleep(1000);
    const timed = async (node: number, path: string) => {
      const started = Date.now();
      const response = await fetch(`${base(node)}${path}`, {
        headers: { host: frontHost },
        signal: AbortSignal.timeout(40_000),
      });
      await response.text();
      return Date.now() - started;
    };
    const notifyMs = await timed(1, '/notify?value=followed');
    let received = '';
    while (!received.includes('followed')) {
      const chunk = await Promise.race([
        reader.read(),
        Bun.sleep(10_000).then(() => ({ done: true, value: undefined })),
      ]);
      if (chunk.done) break;
      received += decoder.decode(chunk.value);
    }
    const otherMs = await timed(2, '/counter');
    void reader.cancel();
    check(
      '18 while a follow (an event stream) is open on an object, a write to it and a call to another object are each answered at once',
      notifyMs < 2000 && otherMs < 2000 && received.includes('followed'),
      { notifyMs, otherMs, received },
    );
  }

  // ---- 19-22: streaming on each hop (compatibility) -------------------------------
  // Measured where the bytes arrive, by that process's clock alone: a body
  // that streams comes in several parts spread over the ~1.6 s it is sent in.
  {
    const base = (node: number) =>
      `http://127.0.0.1:${(ports[node % NODES] as number) + 100}`;
    const slowBody = () => {
      let n = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (n > 0) await Bun.sleep(400);
          controller.enqueue(new TextEncoder().encode(`part ${n} `.repeat(64)));
          n += 1;
          if (n === 5) controller.close();
        },
      });
    };
    const upload = async (node: number, host: string, path: string) => {
      const response = await fetch(`${base(node)}${path}`, {
        method: 'POST',
        headers: { host },
        body: slowBody(),
        duplex: 'half',
        signal: AbortSignal.timeout(30_000),
      } as RequestInit);
      return (await response.json()) as {
        parts: number;
        bytes: number;
        spreadMs: number;
      };
    };
    const streamed = (r: { parts: number; spreadMs: number }) =>
      r.parts >= 3 && r.spreadMs >= 800;
    const ingress = await upload(0, shopHost, '/arrivals');
    check(
      '19 a request body streams from the client to a Worker (the node passes it on as it arrives)',
      streamed(ingress),
      ingress,
    );
    const service = await upload(1, frontHost, '/shop/arrivals');
    check(
      '20 a request body streams through a service binding to another Worker',
      streamed(service),
      service,
    );
    const object = await upload(2, frontHost, '/object-arrivals');
    check(
      '21 a request body streams to a Durable Object',
      streamed(object),
      object,
    );
    // A response from a Worker straight to the client, timed where it arrives.
    const events = await fetch(`${base(0)}/events`, {
      headers: { host: shopHost },
      signal: AbortSignal.timeout(30_000),
    });
    const reader = (events.body as ReadableStream<Uint8Array>).getReader();
    const heard: number[] = [];
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      heard.push(Date.now());
    }
    const spreadMs = (heard.at(-1) ?? 0) - (heard[0] ?? 0);
    check(
      "22 a Worker's response streams to the client as it is written (the node passes it on)",
      heard.length >= 3 && spreadMs >= 1000,
      { parts: heard.length, spreadMs },
    );
  }

  // ---- 11 ---------------------------------------------------------------------
  {
    const answers = [];
    for (const id of [9001, 9002, 9003]) {
      const response = await fetch(
        `http://127.0.0.1:${(ports[id % NODES] as number) + 100}/write-then-call?id=${id}`,
        { headers: { host: frontHost }, signal: AbortSignal.timeout(40_000) },
      );
      answers.push(
        (await response.json()) as {
          answered?: number;
          aborted?: string;
          ms: number;
        },
      );
    }
    check(
      '11 a Durable Object that wrote calls a Worker that writes the database: the call is answered (it does not wait on the object)',
      answers.every((a) => a.answered === 200 && a.ms < 5000),
      answers,
    );
  }

  // Timings: the same read, straight to the shop Worker and through the front door.
  const time = async (host: string, path: string) => {
    const samples: number[] = [];
    for (let i = 0; i < 40; i++) {
      const started = performance.now();
      await web(i, host, path);
      samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    return {
      p50: Number((samples[20] as number).toFixed(1)),
      p95: Number((samples[37] as number).toFixed(1)),
    };
  };
  results.ms = {
    workerDatabaseRead: await time(shopHost, '/orders'),
    throughFrontDoor: await time(frontHost, '/shop/orders'),
    workerToDurableObject: await time(shopHost, '/read?key=a'),
  };
  log(`timings: ${JSON.stringify(results.ms)}`);
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
  await dropTables().catch((error) =>
    log(`dropping the drill's tables: ${error}`),
  );
}
log(
  failures.length === 0
    ? 'workers: all checks passed'
    : `workers: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
