// Containers on a local fleet of three nodes (docs/environments.md,
// "Containers"): a cell type that declares a container, and Cloudflare's
// own `Container` class (`@cloudflare/containers`) over the adapter. The
// node's container engine is Docker. On Docker Desktop, whose bridges this
// machine cannot reach, the nodes dial published ports
// (`CELLD_CONTAINER_PUBLISH`); on Linux's own Docker they dial the bridge,
// fenced.
//
//   1. The deploy builds the image, names it by content and saves it in
//      the bucket; a node loads it from there.
//   2. A cell starts its container and reaches its port; the request keeps
//      the name it was made for; `running` and `start()` twice are as on
//      Cloudflare; a raw socket to another port (`connect()`).
//   3. An environment that is stopped takes its containers with it.
//   4. The container exits on its own: `monitor()` tells the cell, with the
//      exit code.
//   5. `destroy()` ends it; the cell starts another, which is a new one.
//   6. Cloudflare's `Container` class: a request to the Durable Object
//      starts the container and is answered by it; the object's own
//      WebSocket to the container's port; a client's WebSocket through the
//      Worker and the class to the container.
//   7. The cell moves to another node: its container there is a new one,
//      and the old node's is gone.
//   8. Nothing of the drill's is left running.
//   9. Outbound interception (a node that reaches its bridges): the
//      container's requests to an intercepted host reach the cell's
//      Fetcher (HTTP, HTTPS with the node's CA, every host on port 80),
//      as Cloudflare resolves and orders them, within its 128 entries,
//      until the container stops; without an intercept, the Internet
//      (when allowed) and never the node; `@cloudflare/containers`'
//      outboundByHost through ContainerProxy.
//  10. Packs (Cell's own): a file the container wrote is adopted into the
//      node cache and the fleet storage; attached read-only into the
//      container; refused when unknown or outside the mount; detached; and
//      fetched from storage by a container on another node.
//  11. The rest of Cloudflare's ctx.container: start()'s refusals; image,
//      instance and labels, and inspect(); setInactivityTimeout()'s limits;
//      exec() with its options.
//  12. A node killed (SIGKILL) with a running container: a peer on the
//      same engine sweeps the container once the node's lease is dead, and
//      the object starts a new one there.
//  13. A node partitioned from its storage stops its container before its
//      lease lapses; the object starts a new one on a peer.
//  14. celld killed with its machine alive: started again, it reaps what it
//      left; the object's next container is new.
//      (13 and 14: never two containers for one object at once.)
//
// usage: bun drills/containers.ts [--dir DIR] [--out FILE] [--base PORT]

import { writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  stopEnvironment,
  startEnvironment,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { callCell, Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/containers' },
    out: { type: 'string', default: '/tmp/inkibra-cell/containers.json' },
    // Ports from here up: the bucket, then each node's two (and its app port, 100 above).
    base: { type: 'string', default: '21340' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = Number(values.base);
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 800)}`}`,
  );
  if (!ok) failures.push(what);
}
const docker = (args: string[]) =>
  Bun.spawnSync(['docker', ...args])
    .stdout.toString()
    .trim();
// Docker Desktop's bridges are not this machine's: the nodes dial published ports.
const desktop = docker(['info', '--format', '{{.OperatingSystem}}']).includes(
  'Docker Desktop',
);
results.engine = desktop ? 'docker-desktop (published ports)' : 'bridge';
/** The drill's containers the engine runs now, by cell scope. */
const running = () =>
  docker([
    'ps',
    '--filter',
    'label=celld.cell',
    '--format',
    '{{.Label "celld.node"}} {{.Label "celld.cell"}}',
  ])
    .split('\n')
    // Only this drill's: another drill on the same engine names its nodes alike.
    .filter((line) => /^n[0-3] [a-z]+:boxes\$/.test(line));

// The fixture's bundle: `cloudflare:workers` (which `@cloudflare/containers` imports) is the adapter's.
const fixtures = join(ROOT, 'cloudflare/__tests__/fixtures/containers');
const built = await Bun.build({
  entrypoints: [join(fixtures, 'sandbox.ts')],
  outdir: fleet.dir,
  target: 'bun',
  define: {
    __ECHO_DOCKERFILE__: JSON.stringify(join(fixtures, 'echo/Dockerfile')),
  },
  plugins: [
    {
      name: 'cloudflare-on-cell',
      setup: (build) =>
        void build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: join(ROOT, 'cloudflare/modules/workers.ts'),
        })),
    },
  ],
});
if (!built.success)
  throw new AggregateError(built.logs, 'bundling sandbox.ts failed');
const bundle = built.outputs[0]?.path as string;

const before = running();
const bucket = await fleet.bucket('cell-containers', BASE);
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
    env: {
      ...(desktop ? { CELLD_CONTAINER_PUBLISH: '1' } : {}),
      // A dead node's containers are swept every 5 s (60 s by default).
      CELLD_CONTAINER_SWEEP_S: '5',
    },
  });

type Info = {
  instance: string;
  greeting: string | null;
  host: string | null;
  object: string | null;
};
type Run = { n: number; greeting: string; ended: string | null };

try {
  const made = await createEnvironment(bucket.store, FLEET, 'boxes', 'main', {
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
    deployment: 'boxes',
    environment: made.route.id,
    name: 'main',
    vars: {},
    images: { store: bucket.store },
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, 'boxes', made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  const host = made.route.hostnames[0] as string;
  const scope = (name: string) => `account:boxes$${made.route.id}$${name}`;
  const call = async <T>(
    name: string,
    method: string,
    args: unknown[] = [],
    node = 0,
  ): Promise<T> => {
    const answer = await callCell<T>(
      ports[node % NODES] as number,
      scope(name),
      method,
      args,
    );
    if (!answer.ok)
      throw new Error(`${method}: ${answer.code} ${answer.message ?? ''}`);
    return answer.value;
  };
  const until = async (what: () => Promise<boolean>, ms = 30_000) => {
    const started = Date.now();
    while (Date.now() - started < ms) {
      if (await what()) return true;
      await Bun.sleep(300);
    }
    return false;
  };

  // ---- 1: the image -----------------------------------------------------------------
  const images = (await bucket.store.list('deploy/images/')).length;
  check(
    "1 the deploy saved the image in the bucket, by content (the fence image is the node's own)",
    images === 1,
    { images },
  );

  // ---- 2: start, reach ---------------------------------------------------------------
  const startedAt = Date.now();
  const first = await call<Info & { started: boolean }>('a', 'start', [
    'hello',
  ]);
  results.firstStartMs = Date.now() - startedAt;
  log(`first start: ${JSON.stringify(first)} in ${results.firstStartMs} ms`);
  const mine = running().filter((line) => line.endsWith(scope('a')));
  check(
    '2 a cell starts its container: the node loads the image from the bucket and runs it',
    first.started && first.greeting === 'hello' && mine.length === 1,
    { first, mine },
  );
  check(
    '2 a request to its port keeps the name it was made for, and the container knows its cell',
    first.host === 'box.internal' && first.object === scope('a'),
    first,
  );
  const echoed = await call<{ text: string; instance: string }>(
    'a',
    'echo',
    ['x'.repeat(100_000)],
    1,
  );
  check(
    '2 a body goes to the container and comes back, through another node',
    echoed.text.length === 100_000 && echoed.instance === first.instance,
    { length: echoed.text.length },
  );
  const drip = await call<{ parts: number; spreadMs: number; text: string }>(
    'a',
    'drip',
    [],
    1,
  );
  check(
    '2 a response from its port reaches the cell as the container writes it (a part at a time), through another node',
    drip.parts >= 3 && drip.spreadMs >= 1000 && drip.text === 'one two three ',
    drip,
  );
  const raw = await call<string[]>('a', 'rawEcho', [['one', 'two']], 2);
  check(
    '2 a raw socket to another of its ports (getTcpPort(9090).connect()) carries bytes both ways, through another node',
    JSON.stringify(raw) === JSON.stringify(['tcp:one', 'tcp:two']),
    raw,
  );
  const twice = await call<string | null>('a', 'startTwice');
  check(
    '2 running is true, and start() on a running container throws as on Cloudflare',
    (await call<boolean>('a', 'running')) === true &&
      twice ===
        'start() cannot be called on a container that is already running.',
    { twice },
  );

  // ---- 3: a stopped environment takes its containers ----------------------------------
  const stopped = await stopEnvironment(bucket.store, FLEET, 'boxes', 'main');
  await waitForGeneration(bucket.store, FLEET, stopped.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const gone = await until(
    async () => !running().some((line) => line.endsWith(scope('a'))),
  );
  const resumed = await startEnvironment(bucket.store, FLEET, 'boxes', 'main');
  await waitForGeneration(bucket.store, FLEET, resumed.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  let back: (Info & { started: boolean }) | undefined;
  await until(async () => {
    back = await call<Info & { started: boolean }>('a', 'start', [
      'after the stop',
    ]).catch(() => undefined);
    return back !== undefined;
  });
  check(
    '3 an environment that is stopped takes its containers with it; started again, the cell starts a new one',
    gone &&
      back?.started === true &&
      back.instance !== first.instance &&
      back.greeting === 'after the stop',
    { gone, back },
  );

  // ---- 4: it exits on its own ------------------------------------------------------------
  const live = await call<Info & { started: boolean }>('b', 'start', [
    'second',
  ]);
  await call('b', 'exit', [7]);
  const exited = await until(
    async () => (await call<Run[]>('b', 'runs')).at(-1)?.ended === 'exit 7',
  );
  check(
    '4 a container that exits is told to its cell by monitor(), with its exit code; running is false',
    exited && (await call<boolean>('b', 'running')) === false,
    { runs: await call<Run[]>('b', 'runs') },
  );

  // ---- 5: destroy, and a new one ----------------------------------------------------------
  const again = await call<Info & { started: boolean }>('b', 'start', [
    'third',
  ]);
  await call('b', 'destroy');
  const destroyed = await until(
    async () =>
      (await call<boolean>('b', 'running')) === false &&
      !running().some((line) => line.endsWith(scope('b'))),
  );
  const after = await call<Info & { started: boolean }>('b', 'start', [
    'fourth',
  ]);
  check(
    '5 destroy() ends the container; the next start is a new one',
    again.started &&
      again.instance !== live.instance &&
      destroyed &&
      after.started &&
      after.instance !== again.instance &&
      after.greeting === 'fourth',
    { again, destroyed, after },
  );

  // ---- 6: Cloudflare's Container class -------------------------------------------------------
  const web = async (path: string, init?: RequestInit) => {
    const response = await fetch(
      `http://127.0.0.1:${(ports[1] as number) + 100}${path}`,
      { ...init, headers: { host }, signal: AbortSignal.timeout(90_000) },
    );
    return { status: response.status, text: await response.text() };
  };
  const viaClass = await web('/sandbox/one/');
  log(
    `through @cloudflare/containers: ${JSON.stringify(viaClass).slice(0, 400)}`,
  );
  let classInfo: Info | undefined;
  try {
    classInfo = JSON.parse(viaClass.text) as Info;
  } catch {}
  check(
    "6 Cloudflare's Container class, unchanged: a request to the Durable Object starts its container and is answered by it",
    viaClass.status === 200 &&
      classInfo?.greeting === 'from the Container class',
    viaClass,
  );
  const classEcho = await web('/sandbox/one/echo', {
    method: 'POST',
    body: 'through the class',
  });
  check(
    '6 a second request reaches the same container',
    classEcho.status === 200 && classEcho.text === 'through the class',
    classEcho,
  );

  const wsCheck = await web('/sandbox/one/ws-check');
  let wsInfo: { status?: number; socket?: boolean; heard?: string[] } = {};
  try {
    wsInfo = JSON.parse(wsCheck.text);
  } catch {}
  check(
    "6 the object's WebSocket to its container's port (getTcpPort(8080).fetch with Upgrade): 101, the greeting and two echoes",
    wsInfo.status === 101 &&
      JSON.stringify(wsInfo.heard) ===
        JSON.stringify([
          'hello from the Container class',
          'echo:one',
          'echo:two',
        ]),
    wsCheck,
  );
  const clientHeard = await new Promise<string[]>((resolve) => {
    const heard: string[] = [];
    const socket = new WebSocket(
      `ws://127.0.0.1:${(ports[2] as number) + 100}/sandbox/one/ws`,
      { headers: { host } } as unknown as string[],
    );
    const timer = setTimeout(() => {
      socket.close();
      resolve(heard);
    }, 15_000);
    socket.addEventListener('message', (event) => {
      heard.push(String(event.data));
      if (heard.length === 1) socket.send('from a client');
      if (heard.length === 2) {
        clearTimeout(timer);
        socket.close();
        resolve(heard);
      }
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      resolve(heard);
    });
  });
  check(
    "6 a client's WebSocket through the Worker and Cloudflare's class reaches the container's port, both ways",
    JSON.stringify(clientHeard) ===
      JSON.stringify(['hello from the Container class', 'echo:from a client']),
    clientHeard,
  );

  // ---- 9: outbound interception ---------------------------------------------------------------
  // The node routes a container's egress through its proxy and resolver
  // (crates/celld/container_egress.rs); only a node that reaches its bridges can.
  type Out = { status?: number; text?: string; error?: string };
  type Seen = { by: string; url: string; method: string; body: string };
  const seen = (out: Out): Seen | undefined => {
    try {
      return out.status === 200
        ? (JSON.parse(out.text ?? '') as Seen)
        : undefined;
    } catch {
      return undefined;
    }
  };
  if (desktop) {
    // A node that publishes ports records an intercept and does not apply it.
    await call('x', 'start', ['egress']);
    const recorded = await call<string | null>('x', 'intercept', [
      'http',
      'repo.internal',
      'repo',
    ]);
    const unapplied = await call<Out>('x', 'out', ['http://repo.internal/']);
    check(
      '9 on a node that publishes container ports, an intercept is recorded and not applied',
      recorded === null && seen(unapplied) === undefined,
      { recorded, unapplied },
    );
    await call('x', 'destroy');
  } else {
    await call('x', 'start', ['egress']);
    const before = await call<{ address?: string; error?: string }>(
      'x',
      'lookup',
      ['repo.internal'],
    );
    const registered = await call<string | null>('x', 'intercept', [
      'http',
      'repo.internal',
      'repo',
    ]);
    const resolved = await call<{ address?: string; error?: string }>(
      'x',
      'lookup',
      ['repo.internal'],
    );
    const toRepo = await call<Out>('x', 'out', [
      'http://repo.internal/info/refs?service=git-upload-pack',
      'payload',
    ]);
    check(
      '9 interceptOutboundHttp: the container (no Internet) resolves the name and its request reaches the Fetcher, URL, method and body as sent',
      before.error !== undefined &&
        registered === null &&
        typeof resolved.address === 'string' &&
        JSON.stringify(seen(toRepo)) ===
          JSON.stringify({
            by: 'repo',
            url: 'http://repo.internal/info/refs?service=git-upload-pack',
            method: 'POST',
            body: 'payload',
          }),
      { before, registered, resolved, toRepo },
    );
    const offline = await call<Out>('x', 'out', ['http://example.com/']);
    check(
      '9 without the Internet, a request no intercept takes fails',
      offline.error !== undefined,
      offline,
    );
    await call('x', 'intercept', ['https', 'secure.internal', 'secure']);
    const secure = await call<Out>('x', 'out', ['https://secure.internal/x']);
    check(
      "9 interceptOutboundHttps: the container trusts the node's CA at Cloudflare's path and its HTTPS request reaches the Fetcher",
      seen(secure)?.by === 'secure' &&
        seen(secure)?.url === 'https://secure.internal/x',
      secure,
    );
    await call('x', 'intercept', ['all', '', 'all']);
    const anyHost = await call<Out>('x', 'out', ['http://anything.example/y']);
    const stillRepo = await call<Out>('x', 'out', ['http://repo.internal/z']);
    check(
      '9 interceptAllOutboundHttp takes every host on port 80; a hostname intercept registered first keeps its requests',
      seen(anyHost)?.by === 'all' &&
        seen(anyHost)?.url === 'http://anything.example/y' &&
        seen(stillRepo)?.by === 'repo',
      { anyHost, stillRepo },
    );
    await call('x', 'intercept', ['http', 'repo.internal', 'repo2']);
    const replaced = await call<Out>('x', 'out', ['http://repo.internal/']);
    check(
      '9 registering a target again replaces its Fetcher',
      seen(replaced)?.by === 'repo2',
      replaced,
    );
    // 6 of the 128 entries are used (two hostnames, the catch-all): 61 hostnames fit.
    const fits: (string | null)[] = [];
    for (let i = 0; i < 62; i++)
      fits.push(
        await call<string | null>('x', 'intercept', [
          'http',
          `h${i}.internal`,
          `h${i}`,
        ]),
      );
    const again = await call<string | null>('x', 'intercept', [
      'http',
      'h0.internal',
      'h0',
    ]);
    check(
      "9 the intercept table holds Cloudflare's 128 entries, with its error; an existing target registers again",
      fits.slice(0, 61).every((error) => error === null) &&
        fits[61] ===
          "You can't configure more than 128 egress interceptors, consider using a CIDR or filtering ports in the WorkerEntrypoint" &&
        again === null,
      { last: fits.slice(59) },
    );
    await call('x', 'destroy');
    await call('x', 'start', ['egress again']);
    const gone = await call<Out>('x', 'out', ['http://repo.internal/']);
    check(
      '9 intercepts last until the container stops: the next container has none',
      gone.error !== undefined,
      gone,
    );
    await call('x', 'destroy');

    await call('y', 'start', ['online', true]);
    const online = await call<Out>('y', 'out', ['http://example.com/']);
    const nodeAddress = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address;
    const toNode = await call<Out>('y', 'out', [
      `http://${nodeAddress}:${ports[0]}/`,
    ]);
    const toMetadata = await call<Out>('y', 'out', ['http://169.254.169.254/']);
    check(
      '9 with the Internet, a request no intercept takes reaches it through the node; the node and the metadata address stay fenced',
      online.status === 200 &&
        (online.text ?? '').includes('Example Domain') &&
        toNode.error !== undefined &&
        toMetadata.error !== undefined,
      {
        online: { status: online.status, error: online.error },
        nodeAddress,
        toNode,
        toMetadata,
      },
    );
    await call('y', 'destroy');

    // A WebSocket the container opens to an intercepted host: the object's
    // Fetcher answers with its own WebSocket to the container's port, and
    // the bridge carries frames both ways and the close.
    const wsIntercept = await web('/sandbox/one/ws-intercept');
    let wsHeard: { heard?: string[]; code?: number; error?: string } = {};
    try {
      wsHeard = JSON.parse(wsIntercept.text);
    } catch {}
    check(
      "9 a WebSocket the container opens to an intercepted host is bridged to the Fetcher's socket: frames both ways, and the close",
      JSON.stringify(wsHeard.heard) ===
        JSON.stringify(['hello from the Container class', 'echo:one']) &&
        wsHeard.code === 1000,
      wsIntercept,
    );
    const byHost = await web(
      `/sandbox/one/out?url=${encodeURIComponent('http://api.internal/hello')}`,
    );
    let byHostOut: Out = {};
    try {
      byHostOut = JSON.parse(byHost.text) as Out;
    } catch {}
    let handled: {
      by?: string;
      url?: string;
      className?: string;
      containerId?: string;
    } = {};
    try {
      handled = JSON.parse(byHostOut.text ?? '');
    } catch {}
    check(
      "9 @cloudflare/containers' outboundByHost, unchanged: the container's request reaches the class's handler through ContainerProxy (ctx.exports)",
      handled.by === 'outboundByHost' &&
        handled.url === 'http://api.internal/hello' &&
        handled.className === 'Sandbox' &&
        typeof handled.containerId === 'string',
      { byHost, handled },
    );
  }

  // ---- 10: packs (Cell's own) ----------------------------------------------------------------
  {
    type Packs = { value?: unknown; error?: string };
    await call('p', 'start', ['packs']);
    const body = `PACK ${Date.now()}`;
    const sha256 = new Bun.CryptoHasher('sha256').update(body).digest('hex');
    const wrote = await call<{ ok: boolean }>('p', 'file', [
      'write',
      '/srv/outbox/new.pack',
      body,
    ]);
    // Its key in the environment's pack storage is the cell's to name.
    const key = `ns/packs/${sha256}/upload-1.pack`;
    const adopted = await call<Packs>('p', 'packs', [
      'adopt',
      'new.pack',
      { sha256, key },
    ]);
    // A retry whose answer was lost answers the same.
    const retried = await call<Packs>('p', 'packs', [
      'adopt',
      'new.pack',
      { sha256, key },
    ]);
    const leftInOutbox = await call<{ ok: boolean }>('p', 'file', [
      'read',
      '/srv/outbox/new.pack',
    ]);
    const stored = await bucket.store.list('packs/');
    check(
      '10 packs.adopt takes the file the container wrote to its outbox into the node cache and to the key the cell names in its pack storage, checked by sha256; a retry answers the same',
      wrote.ok &&
        JSON.stringify(adopted.value) ===
          JSON.stringify({ sha256, size: body.length }) &&
        JSON.stringify(retried.value) === JSON.stringify(adopted.value) &&
        !leftInOutbox.ok &&
        stored.some((stored) => stored.endsWith(`/${key}`)),
      { adopted, retried, leftInOutbox, stored },
    );
    const attached = await call<Packs>('p', 'packs', [
      'attach',
      [{ sha256, name: 'objects/pack/pack-1.pack' }],
    ]);
    const read = await call<{ ok: boolean; text?: string }>('p', 'file', [
      'read',
      '/srv/packs/objects/pack/pack-1.pack',
    ]);
    const overwrite = await call<{ ok: boolean }>('p', 'file', [
      'write',
      '/srv/packs/objects/pack/pack-1.pack',
      'tampered',
    ]);
    const remove = await call<{ ok: boolean }>('p', 'file', [
      'remove',
      '/srv/packs/objects/pack/pack-1.pack',
    ]);
    const unknown = await call<Packs>('p', 'packs', [
      'attach',
      [{ sha256: 'f'.repeat(64), name: 'nope.pack' }],
    ]);
    const escape = await call<Packs>('p', 'packs', [
      'attach',
      [{ sha256, name: '../escape.pack' }],
    ]);
    check(
      '10 packs.attach links it into the container read-only (no write, no removal); an unknown pack and a name outside the mount are refused',
      ((value) =>
        value?.cached === 1 &&
        value.downloaded === 0 &&
        value.files.length === 1 &&
        value.files[0]?.name === 'objects/pack/pack-1.pack' &&
        value.files[0].sha256 === sha256 &&
        value.files[0].from === 'cache' &&
        value.files[0].bytes === body.length)(
        attached.value as
          | {
              cached: number;
              downloaded: number;
              files: {
                name: string;
                sha256: string;
                from: string;
                bytes: number;
              }[];
            }
          | undefined,
      ) &&
        read.text === body &&
        !overwrite.ok &&
        !remove.ok &&
        typeof unknown.error === 'string' &&
        typeof escape.error === 'string',
      { attached, read, overwrite, remove, unknown, escape },
    );
    // What the container puts in its outbox that is not a regular file is
    // refused, never opened: a FIFO (which would block a reader) and a link.
    await call('p', 'sh', [
      'mkfifo /srv/outbox/fifo.pack && ln -s /etc/passwd /srv/outbox/link.pack && mkdir -p /srv/outbox/txn && printf nested > /srv/outbox/txn/pack-n.pack',
    ]);
    const fifo = await call<Packs>('p', 'packs', ['adopt', 'fifo.pack']);
    const link = await call<Packs>('p', 'packs', ['adopt', 'link.pack']);
    const nested = await call<Packs>('p', 'packs', [
      'adopt',
      'txn/pack-n.pack',
      { upload: false },
    ]);
    check(
      '10 packs.adopt refuses a FIFO and a link in the outbox, and takes a file under a subdirectory',
      typeof fifo.error === 'string' &&
        fifo.error.includes('not a regular file') &&
        typeof link.error === 'string' &&
        link.error.includes('not a regular file') &&
        (nested.value as { size?: number } | undefined)?.size === 6,
      { fifo, link, nested },
    );
    const detached = await call<Packs>('p', 'packs', [
      'detach',
      ['objects/pack/pack-1.pack'],
    ]);
    const afterDetach = await call<{ ok: boolean }>('p', 'file', [
      'read',
      '/srv/packs/objects/pack/pack-1.pack',
    ]);
    // Another node: the pack comes from the fleet's storage, checked.
    const elsewhere = running()
      .find((line) => line.endsWith(scope('p')))
      ?.slice(0, 2);
    let other: Packs = {};
    let otherRead: { ok: boolean; text?: string } = { ok: false };
    // A fresh cell is claimed by the node a call reaches first: through another one.
    for (const [index, name] of ['q', 'r', 's', 't'].entries()) {
      const via = 1 + (index % 2);
      await call(name, 'start', ['packs elsewhere'], via);
      const node = running()
        .find((line) => line.endsWith(scope(name)))
        ?.slice(0, 2);
      if (node === elsewhere) {
        await call(name, 'destroy', [], via);
        continue;
      }
      other = await call<Packs>(
        name,
        'packs',
        ['attach', [{ sha256, name: 'p.pack', key }]],
        via,
      );
      otherRead = await call(name, 'file', ['read', '/srv/packs/p.pack'], via);
      await call(name, 'destroy', [], via);
      break;
    }
    check(
      '10 packs.detach unlinks it; a container on another node gets the pack from the fleet storage',
      detached.error === undefined &&
        !afterDetach.ok &&
        (other.value as { downloaded?: number } | undefined)?.downloaded ===
          1 &&
        otherRead.text === body,
      { detached, afterDetach, elsewhere, other, otherRead },
    );
    await call('p', 'destroy');
  }

  // ---- 11: the rest of Cloudflare's ctx.container ---------------------------------------------
  {
    type Started = { refused?: string; started?: Info };
    const refusals = {
      instance: await call<Started>('e', 'startWith', [{ instance: 'huge' }]),
      custom: await call<Started>('e', 'startWith', [
        { instance: { vcpu: 1, memoryMib: 1.5, diskMb: 100 } },
      ]),
      both: await call<Started>('e', 'startWith', [
        { image: 'a', containerSnapshot: { id: 'b' } },
      ]),
      labels: await call<Started>('e', 'startWith', [
        {
          labels: Object.fromEntries(
            Array.from({ length: 11 }, (_, i) => [`l${i}`, 'v']),
          ),
        },
      ]),
      labelName: await call<Started>('e', 'startWith', [
        { labels: { 'a-name-longer-than-16': 'v' } },
      ]),
    };
    check(
      '11 start() refuses what Cloudflare refuses, with its error types and messages',
      refusals.instance.refused ===
        'TypeError: Invalid container instance type.' &&
        refusals.custom.refused ===
          'RangeError: Container resource memoryMib must be an integer.' &&
        refusals.both.refused ===
          'TypeError: `image` and `containerSnapshot` are mutually exclusive.' &&
        refusals.labels.refused ===
          'Error: Cannot specify more than 10 container labels' &&
        refusals.labelName.refused ===
          'Error: Label names cannot exceed 16 bytes (index 0)',
      refusals,
    );
    const images = await call<Record<string, string>>('e', 'images');
    const before = await call<unknown>('e', 'inspect');
    const started = await call<Started>('e', 'startWith', [
      {
        instance: 'basic',
        labels: { app: 'drill' },
        env: { GREETING: 'exec' },
      },
    ]);
    const info = await call<{ image: string; labels: Record<string, string> }>(
      'e',
      'inspect',
    );
    const memory = await call<{ ok: boolean; text?: string }>('e', 'file', [
      'read',
      '/sys/fs/cgroup/memory.max',
    ]);
    check(
      "11 start({ instance, labels }): inspect() answers the image and labels (null before), images is empty as under Cloudflare's default policy; the instance type's memory is the container's limit",
      before === null &&
        started.started !== undefined &&
        // Cloudflare's: no images under the default scheduling policy;
        // inspect() names the image the container runs.
        JSON.stringify(images) === '{}' &&
        info?.image.startsWith('celld-image:') === true &&
        JSON.stringify(info.labels) === JSON.stringify({ app: 'drill' }) &&
        memory.text?.trim() === String(1024 * 1024 * 1024),
      { images, before, started, info, memory },
    );
    const inactivity = {
      zero: await call<string>('e', 'inactivity', [0]),
      over: await call<string>('e', 'inactivity', [21_600_001]),
      bigint: await call<string>('e', 'inactivity', ['60000']),
    };
    check(
      '11 setInactivityTimeout(): rejects a TypeError for 0 and an Error past 6 hours, takes a bigint',
      inactivity.zero === 'rejects TypeError' &&
        inactivity.over === 'rejects Error' &&
        inactivity.bigint === 'ok',
      inactivity,
    );
    const exec: Record<string, unknown> = {};
    for (const name of [
      'basic',
      'env',
      'stdin',
      'stdinStream',
      'combined',
      'ignore',
      'pty',
      'resize',
      'kill',
      'abort',
      'preAborted',
      'cwdUser',
      'refusals',
    ])
      exec[name] = await call<unknown>('e', 'execCheck', [name]).catch(
        (error: Error) => `failed: ${error.message}`,
      );
    const expected = {
      basic: {
        pid: true,
        isPty: false,
        stdout: 'out\n',
        stderr: 'err\n',
        exitCode: 3,
        again: 'TypeError: output() can only be called once.',
      },
      env: '[][y][path]\n',
      stdin: 'piped in',
      stdinStream: 'streamed in',
      combined: { stderr: true, stdout: 'a\nb\n' },
      ignore: { stdout: true, bytes: 0, stderr: 'done\n' },
      pty: { isPty: true, stdout: '30 100\r\n' },
      resize: '40 120\r\n',
      kill: 137,
      abort: 137,
      preAborted: 'AbortError: The operation was aborted',
      cwdUser: '/tmp\n1000\n',
      refusals: {
        empty: 'TypeError: exec() requires a non-empty command array.',
        combinedIgnored:
          'TypeError: stderr: "combined" requires stdout to be "pipe".',
        ptyStderr: 'TypeError: stderr must be "combined" when PTY is enabled.',
        mode: 'TypeError: Invalid stdout option: file',
        resize:
          'TypeError: resize() can only be called on a process that was started with a PTY.',
        kill: 'RangeError: Invalid signal number.',
      },
    };
    // (Keys in any order: an answer crosses the node as JSON.)
    const sorted = (value: unknown): unknown =>
      typeof value === 'object' && value !== null
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, inner]) => [key, sorted(inner)]),
          )
        : value;
    const differing = Object.keys(expected).filter(
      (key) =>
        JSON.stringify(sorted(exec[key])) !==
        JSON.stringify(sorted((expected as Record<string, unknown>)[key])),
    );
    check(
      '11 exec(): output and exit code, env not inherited but PATH, stdin piped and streamed, combined and ignored output, a PTY and its resize, kill, AbortSignal, cwd and user, and the refusals, as Cloudflare documents them',
      differing.length === 0,
      Object.fromEntries(
        differing.map((key) => [
          key,
          { got: (exec as Record<string, unknown>)[key] },
        ]),
      ),
    );
    await call('e', 'destroy');
    const after = await call<unknown>('e', 'inspect');
    check('11 inspect() after destroy() is null', after === null, after);
  }

  // ---- 11: a request in flight when its container is killed ----------------------------------------
  // The killed container's interface goes with it: no reset reaches the
  // node, and only the container's exit can end the request.
  const hung: { head: boolean; ended: string; ms: number; killedMs: number }[] =
    [];
  for (const head of [false, true]) {
    await call<Info & { started: boolean }>('h', 'start', ['hang']);
    const pending = call<{ ended: string; ms: number }>('h', 'hang', [head]);
    await Bun.sleep(1500);
    const id = docker([
      'ps',
      '-q',
      '--filter',
      `label=celld.cell=${scope('h')}`,
    ]);
    const killed = Date.now();
    docker(['kill', id]);
    const outcome = await Promise.race([
      pending,
      Bun.sleep(20_000).then(() => ({ ended: 'still waiting', ms: -1 })),
    ]);
    hung.push({ head, ...outcome, killedMs: Date.now() - killed });
    await until(async () => (await call<boolean>('h', 'running')) === false);
  }
  check(
    '11 a request to a port, waiting on its head or reading its body, fails when the container is killed',
    hung.every(
      (entry) =>
        entry.ended !== 'finished' &&
        entry.ended !== 'still waiting' &&
        entry.killedMs < 10_000,
    ),
    hung,
  );

  // ---- 7: a move ------------------------------------------------------------------------------
  // The node that runs b's container is stopped: its cells move, and its containers end.
  const holder = Number(
    running()
      .find((line) => line.endsWith(scope('b')))
      ?.slice(1, 2),
  );
  const other = (holder + 1) % NODES;
  const moving = Date.now();
  fleet.nodes[holder]?.child?.kill('SIGTERM');
  const ended = await until(
    async () => !running().some((line) => line.startsWith(`n${holder} `)),
    60_000,
  );
  let moved: (Info & { started: boolean }) | undefined;
  await until(async () => {
    moved = await call<Info & { started: boolean }>(
      'b',
      'start',
      ['on another node'],
      other,
    ).catch(() => undefined);
    return moved !== undefined;
  }, 60_000);
  const where = running().find((line) => line.endsWith(scope('b')));
  check(
    "7 a cell that moves to another node starts a new container there; the old node's is gone",
    ended &&
      moved?.started === true &&
      moved.instance !== after.instance &&
      where !== undefined &&
      !where.startsWith(`n${holder} `),
    { holder, ended, moved, where },
  );
  results.moveMs = Date.now() - moving;

  // ---- 12: a node killed with a running container ----------------------------------------------
  // The two nodes left share the engine: the killed one's container is
  // swept by the other once its lease is dead, and the object starts again there.
  {
    const alive = [0, 1, 2].filter((i) => i !== holder);
    const victim = alive[0] as number;
    const survivor = alive[1] as number;
    results.victim = victim;
    const first = await call<Info & { started: boolean }>(
      'k',
      'start',
      ['before the kill'],
      victim,
    );
    const placed = running().find((line) => line.endsWith(scope('k')));
    // Another fleet's container on the same engine (a developer's machine
    // runs several): its node is in no lease of this fleet's, and it stays.
    const decoy = docker([
      'run',
      '-d',
      '--label',
      'celld.cell=elsewhere',
      '--label',
      'celld.node=g9',
      '--label',
      'celld.fleet=another-fleet',
      docker([
        'inspect',
        '--format',
        '{{.Config.Image}}',
        docker(['ps', '-q', '--filter', `label=celld.cell=${scope('k')}`]),
      ]),
    ]);
    fleet.nodes[victim]?.child?.kill('SIGKILL');
    const killedAt = Date.now();
    const swept = await until(
      async () => !running().some((line) => line.endsWith(scope('k'))),
      90_000,
    );
    results.sweepMs = Date.now() - killedAt;
    let again: (Info & { started: boolean }) | undefined;
    await until(async () => {
      again = await call<Info & { started: boolean }>(
        'k',
        'start',
        ['after the kill'],
        survivor,
      ).catch(() => undefined);
      return again !== undefined;
    }, 90_000);
    const now = running().find((line) => line.endsWith(scope('k')));
    const decoyKept =
      docker(['inspect', '--format', '{{.State.Running}}', decoy]) === 'true';
    docker(['rm', '-f', decoy]);
    check(
      "12 another fleet's container on the same engine outlives the sweep",
      decoy !== '' && decoyKept,
      { decoy, decoyKept },
    );
    check(
      "12 a node killed with a running container: a peer on the same engine removes the container once the node's lease is dead, and the object starts a new one on the peer",
      first.started &&
        placed?.startsWith(`n${victim} `) === true &&
        swept &&
        again?.started === true &&
        again.instance !== first.instance &&
        now?.startsWith(`n${survivor} `) === true,
      { victim, placed, swept, sweepMs: results.sweepMs, again, now },
    );
  }

  // ---- 13, 14: an owner that loses its cells stops their containers first -----------------------
  // Never two containers for one object: sampled every 100 ms while it moves.
  const watchOne = (cell: string) => {
    let most = 0;
    let stop = false;
    const done = (async () => {
      while (!stop) {
        most = Math.max(
          most,
          running().filter((line) => line.endsWith(scope(cell))).length,
        );
        await Bun.sleep(100);
      }
    })();
    return async () => {
      stop = true;
      await done;
      return most;
    };
  };
  const callAt = async <T>(
    port: number,
    name: string,
    method: string,
    args: unknown[] = [],
  ) => {
    const answer = await callCell<T>(port, scope(name), method, args);
    if (!answer.ok)
      throw new Error(`${method}: ${answer.code} ${answer.message ?? ''}`);
    return answer.value;
  };
  /** Starts `name`'s container through the node at `port`, retrying while that node still loads its release. */
  const startAt = async (port: number, name: string, greeting: string) => {
    let started: (Info & { started: boolean }) | undefined;
    await until(async () => {
      started = await callAt<Info & { started: boolean }>(port, name, 'start', [
        greeting,
      ]).catch(() => undefined);
      return started !== undefined;
    }, 90_000);
    return started;
  };
  {
    // 13: a node partitioned from the bucket. Its storage goes through a
    // proxy the drill cuts: its lease lapses unrenewed, so it must stop its
    // containers before a peer can take the cell over.
    const minio = new URL(bucket.endpoint);
    const sockets = new Set<{ end(): void }>();
    let cut = false;
    type Link = {
      upstream?: Awaited<ReturnType<typeof Bun.connect>>;
      pending: Uint8Array[];
    };
    const proxy = Bun.listen<Link>({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(client) {
          if (cut) {
            client.end();
            return;
          }
          client.data = { pending: [] };
          sockets.add(client);
          void Bun.connect({
            hostname: minio.hostname,
            port: Number(minio.port),
            socket: {
              data(_upstream, data) {
                client.write(data);
              },
              close() {
                client.end();
              },
              error() {
                client.end();
              },
            },
          }).then((upstream) => {
            sockets.add(upstream);
            client.data.upstream = upstream;
            for (const part of client.data.pending) upstream.write(part);
            client.data.pending = [];
          });
        },
        data(client, data) {
          if (client.data.upstream === undefined)
            client.data.pending.push(new Uint8Array(data));
          else client.data.upstream.write(data);
        },
        close(client) {
          client.data.upstream?.end();
        },
      },
    });
    const partitionedPort = BASE + 2 + 3 * 2;
    await fleet.start({
      name: 'n3',
      port: partitionedPort,
      bucket: { ...bucket, endpoint: `http://127.0.0.1:${proxy.port}` },
      fleet: FLEET,
      appPort: partitionedPort + 100,
      keyFile,
      env: {
        ...(desktop ? { CELLD_CONTAINER_PUBLISH: '1' } : {}),
        CELLD_CONTAINER_SWEEP_S: '5',
      },
    });
    const alive =
      [0, 1, 2].find(
        (i) =>
          fleet.nodes[i]?.child?.exitCode === null &&
          i !== Number(results.victim ?? -1),
      ) ?? 0;
    const before = await startAt(partitionedPort, 'z', 'before the partition');
    const placed = running().find((line) => line.endsWith(scope('z')));
    const watched = watchOne('z');
    const partitionedAt = Date.now();
    cut = true;
    proxy.stop(true);
    for (const socket of sockets) socket.end();
    // The container goes before the node's lease does.
    const stopped = await until(
      async () => !running().some((line) => line.endsWith(scope('z'))),
      30_000,
    );
    results.partitionStopMs = Date.now() - partitionedAt;
    const after = await startAt(
      ports[alive] as number,
      'z',
      'after the partition',
    );
    const most = await watched();
    const now = running().find((line) => line.endsWith(scope('z')));
    check(
      '13 a node partitioned from its storage stops its container before its lease lapses; the object starts a new one on a peer; never two at once',
      // (n3's first start loads the image through the cut proxy and can
      // outlast a call: its retry finds the container up, `started: false`.)
      before !== undefined &&
        placed?.startsWith('n3 ') === true &&
        stopped &&
        (results.partitionStopMs as number) < 10_000 &&
        after?.started === true &&
        after.instance !== before.instance &&
        now !== undefined &&
        !now.startsWith('n3 ') &&
        most === 1,
      { placed, stopped, stopMs: results.partitionStopMs, after, now, most },
    );

    // 14: celld killed with its machine alive, and started again: the
    // containers it left are reaped before it serves, and the object's
    // next container is a new one. Never two at once.
    const keeper = alive;
    const first = await startAt(
      ports[keeper] as number,
      'w',
      'before the crash',
    );
    const watchedCrash = watchOne('w');
    const node = fleet.nodes[keeper] as NonNullable<
      (typeof fleet.nodes)[number]
    >;
    node.child?.kill('SIGKILL');
    await until(async () => node.child?.exitCode !== null, 10_000);
    const leftRunning = running().some((line) => line.endsWith(scope('w')));
    await fleet.start({
      name: `n${keeper}`,
      port: ports[keeper] as number,
      bucket,
      fleet: FLEET,
      appPort: (ports[keeper] as number) + 100,
      keyFile,
      env: {
        ...(desktop ? { CELLD_CONTAINER_PUBLISH: '1' } : {}),
        CELLD_CONTAINER_SWEEP_S: '5',
      },
    });
    // Started again, before it serves: what it left is gone.
    const reaped = !running().some((line) => line.endsWith(scope('w')));
    const again = await startAt(
      ports[keeper] as number,
      'w',
      'after the crash',
    );
    const mostCrash = await watchedCrash();
    check(
      "14 celld killed with its machine alive leaves its container until it starts again, which reaps it before serving; the object's next container is new; never two at once",
      first?.started === true &&
        leftRunning &&
        reaped &&
        again?.started === true &&
        again.instance !== first.instance &&
        mostCrash === 1,
      { leftRunning, reaped, again, mostCrash },
    );
  }

  // ---- 8: nothing left -------------------------------------------------------------------------
  results.runningAtEnd = running();
} catch (error) {
  check(
    'the drill ran to its end',
    false,
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error),
  );
} finally {
  // A node that is stopped (not killed) takes its containers with it.
  for (const node of fleet.nodes) node.child?.kill('SIGTERM');
  const stopping = Date.now();
  while (
    Date.now() - stopping < 60_000 &&
    running().some((line) => !before.includes(line))
  )
    await Bun.sleep(500);
  results.stopMs = Date.now() - stopping;
  fleet.stop();
  const left = running().filter((line) => !before.includes(line));
  // A node that stops takes its containers with it.
  check(
    '8 nothing of the drill is left running once its nodes have stopped',
    left.length === 0,
    { left },
  );
  for (const line of left)
    docker([
      'rm',
      '-f',
      ...docker([
        'ps',
        '-q',
        '--filter',
        `label=celld.cell=${line.split(' ')[1]}`,
      ]).split('\n'),
    ]);
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
}
log(
  failures.length === 0
    ? 'containers: all checks passed'
    : `containers: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
