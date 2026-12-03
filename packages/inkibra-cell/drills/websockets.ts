// Outbound WebSockets on a local fleet of three nodes
// (docs/environments.md, "Outbound WebSockets"): a Durable Object connects
// to a peer the drill runs, through its node.
//
//   1. `new WebSocket(url)` from an object on each node: a subprotocol is
//      agreed, text goes and comes back.
//   2. `wss://`: the node checks the peer's certificate against its name.
//   3. `fetch` with `Upgrade: websocket`: the request's headers go with it,
//      and what arrived before `accept()` is kept; a peer that does not
//      upgrade answers as it did.
//   4. The namespace says where: a host it does not list, and a namespace
//      with no outbound at all, are refused.
//   5. The peer speaks while the object is doing nothing: it hears.
//   6. 250 frames at 50 a second, each timed to its echo; again with a
//      storage write each second, and before each frame (measured: a frame
//      sent after a write waits for the write to be durable).
//   7. The Worker's own handler opens one too.
//   8. An open socket keeps its environment awake past the idle time; once
//      it closes, the environment rests.
//   9. A release: a session's socket ends and it runs the new code; a
//      namespace that holds keeps its session on the old code while the
//      socket is open, until it closes, or for no longer than its limit.
//  10. The node is killed: the peer sees the connection end, and the
//      session on another node has none.
//
// usage: bun drills/websockets.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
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
    dir: { type: 'string', default: '/tmp/inkibra-cell/websockets' },
    out: { type: 'string', default: '/tmp/inkibra-cell/websockets.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21780;
const NODES = 3;
const IDLE_MS = 8000;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 4000)}`}`,
  );
  if (!ok) failures.push(what);
}

// ---- the peer: an echo server, plain and TLS -----------------------------------------
const sh = (command: string[]) => {
  const ran = Bun.spawnSync(command, { cwd: fleet.dir });
  if (ran.exitCode !== 0)
    throw new Error(`${command.join(' ')}: ${ran.stderr}`);
};
// An authority of the drill's own, and a certificate it signs for `localhost`.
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

type Seen = {
  id: string;
  auth: string | null;
  protocol: string;
  heard: number;
  open: boolean;
  closed?: number;
  socket?: { send(data: string): unknown };
};
const seen = new Map<string, Seen>();
const peer = (tls: boolean) =>
  Bun.serve<{ id: string }>({
    port: BASE + (tls ? 91 : 90),
    hostname: '127.0.0.1',
    ...(tls
      ? {
          tls: {
            key: Bun.file(join(fleet.dir, 'peer.key')),
            cert: Bun.file(join(fleet.dir, 'peer.pem')),
          },
        }
      : {}),
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === '/refuse')
        return new Response('who are you', { status: 401 });
      const id = url.searchParams.get('id') ?? crypto.randomUUID();
      const protocol =
        request.headers.get('sec-websocket-protocol')?.includes('v2') === true
          ? 'v2'
          : '';
      seen.set(id, {
        id,
        auth: request.headers.get('authorization'),
        protocol,
        heard: 0,
        open: false,
      });
      if (
        server.upgrade(request, {
          data: { id },
          ...(protocol === ''
            ? {}
            : { headers: { 'sec-websocket-protocol': protocol } }),
        })
      )
        return undefined;
      return new Response('not a websocket', { status: 400 });
    },
    websocket: {
      open(ws) {
        const entry = seen.get(ws.data.id) as Seen;
        entry.open = true;
        entry.socket = ws;
        ws.send(`hello ${ws.data.id}`);
      },
      message(ws, message) {
        (seen.get(ws.data.id) as Seen).heard += 1;
        ws.send(message);
      },
      close(ws, code) {
        const entry = seen.get(ws.data.id) as Seen;
        entry.open = false;
        entry.closed = code;
      },
    },
  });
const plain = peer(false);
const secure = peer(true);
const WS = `ws://127.0.0.1:${plain.port}`;
const PEERS = [
  `127.0.0.1:${plain.port}`,
  `localhost:${secure.port}`,
  `127.0.0.1:${secure.port}`,
];

// ---- the fleet ----------------------------------------------------------------------------
const bucket = await fleet.bucket('cell-websockets', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
const nodeEnv = {
  INKIBRA_CELL_CA_FILE: join(fleet.dir, 'ca.pem'),
  INKIBRA_CELL_IDLE_MS: String(IDLE_MS),
  INKIBRA_CELL_IDLE_POLL_MS: '1000',
  // (An experiment's dial: the floor between one cell's replication uploads, 250 ms by default.)
  ...(process.env.DRILL_RUST_LOG === undefined
    ? {}
    : { RUST_LOG: process.env.DRILL_RUST_LOG }),
  ...(process.env.DRILL_MIN_PUT_MS === undefined
    ? {}
    : { CELLD_LTX_CELL_MIN_PUT_MS: process.env.DRILL_MIN_PUT_MS }),
};
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `n${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
    keyFile,
    env: nodeEnv,
  });

async function build(version: string): Promise<string> {
  const built = await Bun.build({
    entrypoints: [
      join(ROOT, 'celld-node/__tests__/fixtures/workers/relay.cell.ts'),
    ],
    outdir: join(fleet.dir, version),
    target: 'bun',
    define: {
      __VERSION__: JSON.stringify(version),
      __PEERS__: JSON.stringify(PEERS),
    },
    plugins: [cloudflareOnCell],
  });
  if (!built.success)
    throw new AggregateError(built.logs, 'bundling relay.cell.ts failed');
  return built.outputs[0]?.path as string;
}
const made = await createEnvironment(bucket.store, FLEET, 'relay', 'main', {
  switches: { effects: 'on' },
});
await waitForGeneration(bucket.store, FLEET, made.generation, {
  timeoutMs: 30_000,
  intervalMs: 100,
});
const host = made.route.hostnames[0] as string;
async function release(version: string) {
  const bundle = await build(version);
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: 'relay',
    environment: made.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, 'relay', made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
}

let alive = [0, 1, 2];
type State = {
  open?: boolean;
  opened?: boolean;
  protocol?: string;
  heard?: (string | number)[];
  ended?: { code: number; reason: string; clean: boolean } | null;
  failure?: string | null;
  process?: string;
  version?: string;
  error?: string;
  status?: number;
  answer?: string;
};
async function web<T = State>(
  node: number,
  path: string,
  body?: unknown,
): Promise<T> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const port = ports[
      alive[(node + attempt) % alive.length] as number
    ] as number;
    const response = await fetch(`http://127.0.0.1:${port + 100}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { host },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    }).catch(() => undefined);
    // An environment that has just arrived on a node, or a cell that is moving, is asked again. (502 is the object's own answer.)
    if (
      response !== undefined &&
      (response.status < 500 || response.status === 502)
    )
      return (await response.json()) as T;
    if (Date.now() - started > 60_000)
      throw new Error(`${path}: ${response?.status ?? 'no answer'}`);
    await Bun.sleep(300);
  }
}
const at = (name: string, kind = 'session') => `?kind=${kind}&name=${name}`;
const open = (
  node: number,
  name: string,
  kind = 'session',
  url = `${WS}/?id=${name}`,
) => web(node, `/open${at(name, kind)}`, { url, protocols: ['v1', 'v2'] });
const state = (name: string, kind = 'session', node = 0) =>
  web(node, `/state${at(name, kind)}`);
async function until<T>(
  read: () => Promise<T> | T,
  done: (value: T) => boolean,
  within = 30_000,
): Promise<T> {
  let last = await read();
  for (
    const from = Date.now();
    !done(last) && Date.now() - from < within;
    last = await read()
  )
    await Bun.sleep(150);
  return last;
}
const scopeOf = (name: string, kind = 'session') =>
  `${kind}:relay$${made.route.id}$${name}`;
const owner = (name: string, kind = 'session') =>
  Number(
    String(
      fleet
        .events('started')
        .filter((event) => event.scope === scopeOf(name, kind))
        .at(-1)?.session ?? 'n?',
    ).slice(1, 2),
  );

try {
  await release('v1');

  // ---- 1: new WebSocket ---------------------------------------------------------------------
  const opened = await Promise.all(
    [0, 1, 2].map((node) => open(node, `s${node}`)),
  );
  await Promise.all(
    [0, 1, 2].map((node) =>
      web(node, `/send${at(`s${node}`)}`, { text: `one from s${node}` }),
    ),
  );
  const echoed = await Promise.all(
    [0, 1, 2].map((node) =>
      until(
        () => state(`s${node}`, 'session', node + 1),
        (s) => (s.heard?.length ?? 0) >= 2,
      ),
    ),
  );
  check(
    '1 an object on each node opens a WebSocket through its node: a subprotocol is agreed, the greeting arrives, and what it sends comes back',
    opened.every((s) => s.opened === true && s.protocol === 'v2') &&
      echoed.every(
        (s, node) =>
          JSON.stringify(s.heard) ===
          JSON.stringify([`hello s${node}`, `one from s${node}`]),
      ) &&
      [0, 1, 2].every(
        (node) =>
          seen.get(`s${node}`)?.open === true &&
          seen.get(`s${node}`)?.heard === 1,
      ),
    { opened, echoed },
  );

  // ---- 2: TLS -----------------------------------------------------------------------------------
  const named = await open(
    0,
    'tls',
    'session',
    `wss://localhost:${secure.port}/?id=tls`,
  );
  await web(0, `/send${at('tls')}`, { text: 'over tls' });
  const overTls = await until(
    () => state('tls'),
    (s) => (s.heard?.length ?? 0) >= 2,
  );
  const misnamed = await open(
    1,
    'misnamed',
    'session',
    `wss://127.0.0.1:${secure.port}/?id=misnamed`,
  );
  check(
    "2 wss: the cell's process makes the TLS session over the node's connection and checks the peer's certificate against the name asked for; under another name it is refused",
    named.opened === true &&
      JSON.stringify(overTls.heard) === '["hello tls","over tls"]' &&
      misnamed.opened === false &&
      /tls|certificate/i.test(String(misnamed.failure)) &&
      !seen.has('misnamed'),
    { named, overTls, misnamed },
  );

  // ---- 3: fetch with Upgrade ------------------------------------------------------------------------
  const upgraded = await web(2, `/upgrade${at('up')}`, {
    url: `http://127.0.0.1:${plain.port}/?id=up`,
    token: 't0ken',
  });
  const refused = await web(0, `/upgrade${at('refused')}`, {
    url: `http://127.0.0.1:${plain.port}/refuse`,
    token: 'x',
  });
  check(
    "3 fetch with Upgrade: the request's headers reach the peer, and the greeting that arrived before accept() is heard; a peer that does not upgrade answers as it did",
    upgraded.opened === true &&
      upgraded.status === 101 &&
      seen.get('up')?.auth === 'Bearer t0ken' &&
      JSON.stringify(
        (
          await until(
            () => state('up'),
            (s) => (s.heard?.length ?? 0) >= 1,
          )
        ).heard,
      ) === '["hello up"]' &&
      refused.opened === false &&
      refused.status === 401 &&
      refused.answer === 'who are you',
    { upgraded, refused, peer: seen.get('up')?.auth },
  );

  // ---- 4: where a session may connect ------------------------------------------------------------------
  const elsewhere = await open(
    0,
    'elsewhere',
    'session',
    'ws://127.0.0.1:9/?id=elsewhere',
  );
  const sealed = await open(1, 'sealed', 'sealed');
  check(
    '4 a host the namespace does not list is refused, and so is every host for a namespace with no outbound',
    elsewhere.opened === false &&
      String(elsewhere.failure).includes('not allowed') &&
      sealed.opened === false &&
      String(sealed.failure).includes('not allowed') &&
      !seen.has('sealed'),
    { elsewhere, sealed },
  );

  // ---- 5: the peer speaks first ---------------------------------------------------------------------------
  await Bun.sleep(1000);
  seen.get('s1')?.socket?.send('nobody asked');
  const unasked = await until(
    () => state('s1', 'session', 2),
    (s) => s.heard?.includes('nobody asked') === true,
    10_000,
  );
  check(
    '5 the peer speaks while the object is doing nothing: the object hears it',
    unasked.heard?.at(-1) === 'nobody asked',
    unasked,
  );

  // ---- 6: a stream of frames ---------------------------------------------------------------------------------
  type Timed = {
    echoed: number;
    p50: number;
    p95: number;
    max: number;
    seconds: number;
  };
  const stream = (writeEvery: number) =>
    web<Timed>(owner('s0'), `/stream${at('s0')}`, {
      frames: 250,
      everyMs: 20,
      bytes: 160,
      writeEvery,
    });
  const steady = await stream(0);
  // A frame the object sends after a write waits for that write to be durable.
  const writeEachSecond = await stream(50);
  const writeTenASecond = await stream(5);
  const writeEachFrame = await stream(1);
  results.frames = { steady, writeEachSecond, writeTenASecond, writeEachFrame };
  check(
    "6 250 frames of 160 bytes at 50 a second all come back, at the median within a frame's time; and all come back when the object also writes to its storage once a second, ten times a second, or before every frame",
    steady.echoed === 250 &&
      steady.p50 < 20 &&
      writeEachSecond.echoed === 250 &&
      writeTenASecond.echoed === 250 &&
      writeEachFrame.echoed === 250,
    { steady, writeEachSecond, writeTenASecond, writeEachFrame },
  );

  // ---- 7: the app process ---------------------------------------------------------------------------------------
  const app = await web<{ status: number; heard: string[] }>(
    1,
    '/app-upgrade',
    { url: `http://127.0.0.1:${plain.port}/?id=app` },
  );
  check(
    "7 the Worker's own handler opens one, from its own process",
    app.status === 101 &&
      JSON.stringify(app.heard) === '["hello app","from the app"]' &&
      seen.get('app')?.auth === 'Bearer app',
    app,
  );

  // The Worker's handler keeps a client's socket itself, and carries one to
  // a peer: the shapes of a media Worker's own sockets.
  type Client = {
    opened: boolean;
    heard: (string | number)[];
    closed?: { code: number; reason: string };
    socket: WebSocket;
  };
  const dial = (node: number, path: string) =>
    new Promise<Client>((resolve) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${(ports[node] as number) + 100}${path}`,
        { headers: { host } } as never,
      );
      socket.binaryType = 'arraybuffer';
      const client: Client = { opened: false, heard: [], socket };
      socket.addEventListener('open', () => {
        client.opened = true;
        resolve(client);
      });
      socket.addEventListener('message', (event) =>
        client.heard.push(
          typeof event.data === 'string'
            ? event.data
            : (event.data as ArrayBuffer).byteLength,
        ),
      );
      socket.addEventListener('close', (event) => {
        client.closed = { code: event.code, reason: event.reason };
        resolve(client);
      });
      socket.addEventListener('error', () => resolve(client));
    });
  const own = await dial(2, '/own');
  own.socket.send('shout');
  own.socket.send(new Uint8Array(700));
  await until(
    async () => own.heard.length,
    (heard) => heard >= 3,
    10_000,
  );
  own.socket.send('bye');
  await until(
    async () => own.closed,
    (closed) => closed !== undefined,
    10_000,
  );
  const bridged = await dial(
    0,
    `/own-bridge?peer=${encodeURIComponent(`http://127.0.0.1:${plain.port}/?id=bridge`)}`,
  );
  bridged.socket.send('through');
  await until(
    async () => bridged.heard.length,
    (heard) => heard >= 2,
    10_000,
  );
  // The peer leaves: the client's socket closes.
  (
    seen.get('bridge')?.socket as { close?(code: number): void } | undefined
  )?.close?.(1000);
  await until(
    async () => bridged.closed,
    (closed) => closed !== undefined,
    10_000,
  );
  check(
    "7 the Worker's own handler keeps a client's socket itself (it greets, answers text and bytes, and closes), and carries another to a peer and back until the peer leaves",
    own.opened &&
      String(own.heard[0]).startsWith('hello from ') &&
      own.heard[1] === 'SHOUT' &&
      own.heard[2] === 700 &&
      own.closed?.code === 4000 &&
      own.closed.reason === 'said bye' &&
      bridged.opened &&
      JSON.stringify(bridged.heard) === '["hello bridge","through"]' &&
      seen.get('bridge')?.auth === 'Bearer bridge' &&
      bridged.closed?.reason === 'peer left',
    {
      own: { ...own, socket: undefined },
      bridged: { ...bridged, socket: undefined },
    },
  );

  // ---- 8: awake while a socket is open ------------------------------------------------------------------------------
  for (const name of ['s0', 's1', 's2', 'tls', 'up'])
    await web(0, `/close${at(name)}`, {});
  await until(
    () => [...seen.values()].filter((entry) => entry.open).length,
    (n) => n === 0,
  );
  const awake = await open(0, 'awake');
  const node8 = owner('awake');
  const rests = () =>
    fleet
      .events('environment-idle')
      .filter((event) => String(event.session).startsWith(`n${node8}.`)).length;
  const restsBefore = rests();
  // Nothing is asked of the fleet for longer than its idle time.
  await Bun.sleep(IDLE_MS + 6000);
  const restsDuring = rests() - restsBefore;
  const still = await state('awake');
  await web(0, `/close${at('awake')}`, {});
  await until(
    () => seen.get('awake')?.open,
    (isOpen) => isOpen === false,
  );
  const rested = await until(rests, (n) => n > restsBefore, IDLE_MS + 20_000);
  check(
    `8 with a socket open the environment stays up on its node past the idle time (${IDLE_MS / 1000} s), the object as it was; once the socket closes, the environment rests`,
    awake.opened === true &&
      restsDuring === 0 &&
      still.open === true &&
      still.process === awake.process &&
      seen.get('awake')?.closed === 1000 &&
      rested > restsBefore,
    {
      awake,
      restsDuring,
      still,
      rested: rested - restsBefore,
      peer: seen.get('awake')?.closed,
    },
  );

  // ---- 9: a release ------------------------------------------------------------------------------------------------------
  const before9 = {
    c: await open(0, 'c'),
    h: await open(1, 'h', 'held'),
    b: await open(2, 'b', 'brief'),
  };
  const released = Date.now();
  await release('v2');
  const c = await until(
    () => state('c'),
    (s) => s.version === 'v2',
  );
  const cClosed = await until(
    () => seen.get('c')?.open,
    (isOpen) => isOpen === false,
  );
  const hDuring = await state('h', 'held');
  await web(0, `/send${at('h', 'held')}`, { text: 'still here' });
  const hEchoed = await until(
    () => state('h', 'held'),
    (s) => s.heard?.includes('still here') === true,
    10_000,
  );
  const b = await until(
    () => state('b', 'brief', 1),
    (s) => s.version === 'v2',
    40_000,
  );
  const briefHeldMs = Date.now() - released;
  const heldEvents = fleet
    .events('release-held')
    .map((event) => String(event.scope));
  check(
    "9 a release: a session's socket ends and it runs the new code; one whose namespace holds stays on the old code with its socket working; one that holds for six seconds is moved after them",
    Object.values(before9).every(
      (s) => s.opened === true && s.version === 'v1',
    ) &&
      c.version === 'v2' &&
      c.open === false &&
      cClosed === false &&
      hDuring.version === 'v1' &&
      hDuring.open === true &&
      hEchoed.version === 'v1' &&
      b.version === 'v2' &&
      b.open === false &&
      seen.get('b')?.open === false &&
      briefHeldMs >= 5000 &&
      heldEvents.includes(scopeOf('h', 'held')) &&
      heldEvents.includes(scopeOf('b', 'brief')),
    { c, hDuring, hEchoed, b, briefHeldMs, heldEvents },
  );
  results.briefHeldMs = briefHeldMs;
  await web(0, `/close${at('h', 'held')}`, {});
  const hAfter = await until(
    () => state('h', 'held', 2),
    (s) => s.version === 'v2',
    30_000,
  );
  check(
    '9 when the held session closes its socket, it moves to the new code',
    hAfter.version === 'v2' && seen.get('h')?.closed === 1000,
    { hAfter, peer: seen.get('h')?.closed },
  );

  // ---- 10: the node is killed ---------------------------------------------------------------------------------------------------
  const k = await open(0, 'k');
  const node10 = owner('k');
  fleet.nodes[node10]?.child?.kill(9);
  alive = alive.filter((i) => i !== node10);
  const dropped = await until(
    () => seen.get('k')?.open,
    (isOpen) => isOpen === false,
    20_000,
  );
  const after = await until(
    () => state('k').catch(() => ({}) as State),
    (s) => s.process !== undefined && s.process !== k.process,
    60_000,
  );
  check(
    `10 the node with the session (n${node10}) is killed: the peer sees the connection end, and the session on another node has no socket`,
    k.opened === true &&
      dropped === false &&
      after.open === false &&
      after.process !== k.process &&
      JSON.stringify(after.heard) === '[]',
    { k, dropped, after },
  );
  log(`timings: ${JSON.stringify({ frames: results.frames, briefHeldMs })}`);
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
  plain.stop(true);
  secure.stop(true);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'websockets: all checks passed'
    : `websockets: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
