// The Worker Loader on a local fleet of three nodes (docs/environments.md,
// "Worker Loader"): code a Worker loads at runtime runs in the node's
// loader helper, a process with no secrets, no database and no network.
//
//   1. A Worker's fetch handler loads code and calls it, on every node;
//      values cross with their types.
//   2. The loaded code calls functions the Worker passed it, and waits for
//      each (one of them synchronously).
//   3. What the loaded code can see: no fetch, no process, no modules but
//      its own, nothing of the Worker's secrets; and the helper's process
//      has no environment variables and a network of its own.
//   4. Code that never stops ends with an error; the Worker and the helper
//      go on.
//   5. The same from a Durable Object.
//   6. Each environment has its own helper on a node.
//   7. A Durable Object's loaded code waits on a step; the object has
//      written it out; the node is killed. On another node the object reads
//      it back and the code goes on from the same step, with what it held.
//   8. An environment that is stopped takes its helper with it.
//   9. Cloudflare's Worker Loader, each load a sandboxed Bun process
//      (executor/src/loader.rs): the conformance probe
//      (fixtures/loader/probe.ts) gets what Cloudflare answered it
//      (fixtures/loader/cloudflare.json, drills/loader-record.ts):
//      nodejs_compat as the load asks, no global outbound, an RpcTarget
//      and a service binding called back, a binding's WebSocket live in
//      loaded code, streams, errors, values with their types.
//  10. An environment that is stopped takes its loaded Workers with it.
//
// usage: bun drills/loader.ts [--dir DIR] [--out FILE] [--base PORT]

import { readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  stopEnvironment,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey, setSecrets } from '../cli/secrets';
import { Fleet, log, ROOT } from './fleet';
import { LOADER_ROUTES } from './loader-record';

const { values } = parseArgs({
  options: {
    /** Ports from here: runs of other drills on one machine keep apart. */
    base: { type: 'string', default: '21620' },
    dir: { type: 'string', default: '/tmp/inkibra-cell/loader' },
    out: { type: 'string', default: '/tmp/inkibra-cell/loader.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = Number(values.base);
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const TOKEN = `secret-${crypto.randomUUID()}`;
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 900)}`}`,
  );
  if (!ok) failures.push(what);
}

const bucket = await fleet.bucket('cell-loader', BASE);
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

const bundle = join(fleet.dir, 'plugins.js');
const built = Bun.spawnSync([
  fleet.bun,
  'build',
  join(ROOT, 'celld-node/__tests__/fixtures/workers/plugins.cell.ts'),
  '--target',
  'bun',
  '--outfile',
  bundle,
]);
if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
async function environment(name: string) {
  const made = await createEnvironment(bucket.store, FLEET, 'plugins', name, {
    switches: { effects: 'on' },
  });
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  await setSecrets(bucket.store, FLEET, 'plugins', made.route.id, {
    API_TOKEN: TOKEN,
  });
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: 'plugins',
    environment: made.route.id,
    name,
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, 'plugins', made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  return made.route;
}

const same = (a: unknown, b: unknown) => Bun.deepEquals(a, b);
let alive = [0, 1, 2];
type Answer = { status: number; json: Record<string, unknown>; ms: number };
async function web(
  node: number,
  host: string,
  path: string,
  body?: unknown,
  within = 60_000,
): Promise<Answer> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const port = ports[
      alive[(node + attempt) % alive.length] as number
    ] as number;
    const sent = performance.now();
    const response = await fetch(`http://127.0.0.1:${port + 100}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { host },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(within),
    }).catch(() => undefined);
    let json: Record<string, unknown> = {};
    try {
      json = (await response?.json()) as Record<string, unknown>;
    } catch {}
    // An environment that has just arrived on a node, or a cell that is moving, is asked again.
    if (
      (response !== undefined && response.status < 500) ||
      Date.now() - started > within
    )
      return {
        status: response?.status ?? 0,
        json,
        ms: Math.round(performance.now() - sent),
      };
    await Bun.sleep(300);
  }
}

/** The loader helpers running under node `n` (its bwrap children), by pid; or its processes of another program and arguments. */
function helpers(n: number, comm = 'cell-loaderd', args = ''): number[] {
  const node = fleet.nodes[n]?.child?.pid;
  if (node === undefined) return [];
  const listed = Bun.spawnSync(['ps', '-eo', 'pid=,ppid=,comm=,args='])
    .stdout.toString()
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/));
  const parent = new Map(
    listed.map(([pid, ppid]) => [Number(pid), Number(ppid)]),
  );
  const under = (pid: number): boolean => {
    for (
      let at = parent.get(pid);
      at !== undefined && at > 1;
      at = parent.get(at)
    )
      if (at === node) return true;
    return false;
  };
  return listed
    .filter(
      ([pid, , name, ...rest]) =>
        name === comm && rest.join(' ').includes(args) && under(Number(pid)),
    )
    .map(([pid]) => Number(pid));
}
/** The node's Worker Loader processes: each sandbox's template, and its forks. */
const loadedWorkers = (n: number) => helpers(n, 'bun', '/bundle/loader.js');

const SUM = `
import { env } from 'cloudflare:workers';
export default {
  run(input) {
    const index = new Map(input.items.map((item, n) => [item, n]));
    return { total: input.items.length, region: env.region, when: new Date(input.at), bytes: new TextEncoder().encode('héllo'), index };
  },
};`;
const TOOLS = `
import { env } from 'cloudflare:workers';
export default {
  async run(keys) {
    const found = [];
    for (const key of keys) found.push(await env.lookup(key));
    const both = await Promise.all([env.lookup('a'), env.lookup('b')]);
    // The same kind of call, answered before it returns.
    return { found, both, loud: env.shout.sync('quiet') };
  },
};`;
const PROBE = `
import { env } from 'cloudflare:workers';
export default {
  async run(needle) {
    const tried = async (what) => { try { await what(); return 'ok'; } catch (error) { return error.name; } };
    const everything = JSON.stringify([Object.getOwnPropertyNames(globalThis), Object.keys(env), String(env.lookup)]);
    return {
      fetch: typeof fetch, process: typeof process, Bun: typeof Bun, require: typeof require, WebSocket: typeof WebSocket, setTimeout: typeof setTimeout,
      env: Object.keys(env).sort(),
      nodeFs: await tried(() => import('node:fs')),
      bunSqlite: await tried(() => import('bun:sqlite')),
      seesSecret: everything.includes(needle) || everything.includes('API_TOKEN'),
    };
  },
};`;
const SPIN = `export default { run() { for (;;); } };`;
const STEPS = `
import { env } from 'cloudflare:workers';
// What the code holds between steps is in its own memory, nowhere else.
const seen = [];
let sum = 0;
export default {
  async run(steps) {
    for (let step = 0; step < steps; step++) {
      seen.push(await env.step(step));
      sum += step * step;
    }
    return { seen, sum };
  },
};`;

try {
  const main = await environment('main');
  const host = main.hostnames[0] as string;

  // ---- 1: load and call, from the fetch handler ---------------------------------
  const input = { items: ['x', 'y', 'z'], at: 86_400_000 };
  const ran = await Promise.all(
    [0, 1, 2].map((node) => web(node, host, '/run', { code: SUM, input })),
  );
  const good = (a: Answer) => {
    const result = a.json.result as
      { total?: number; region?: string; index?: unknown } | undefined;
    const types = a.json.types as
      { date?: boolean; bytes?: boolean; map?: boolean } | undefined;
    return (
      a.status === 200 &&
      result?.total === 3 &&
      result.region === 'eu' &&
      JSON.stringify(result.index) === '[["x",0],["y",1],["z",2]]' &&
      types?.date === true &&
      types.bytes === true &&
      types.map === true
    );
  };
  check(
    "1 a Worker's fetch handler loads code and calls it, on every node; a Date, bytes and a Map cross as themselves",
    ran.every(good) && ran.every((a) => a.json.hostCalls === true),
    ran.map((a) => a.json),
  );
  results.firstLoadMs = ran.map((a) => a.ms);
  const warm: number[] = [];
  for (let n = 0; n < 30; n++)
    warm.push((await web(n, host, '/run', { code: SUM, input })).ms);
  warm.sort((a, b) => a - b);
  results.loadAndCallMs = { p50: warm[15], p95: warm[28] };

  // ---- 2: functions the Worker passed ----------------------------------------------
  const tools = await web(1, host, '/run', {
    code: TOOLS,
    input: ['k1', 'missing'],
    tools: { k1: { price: 5 }, a: 'A', b: 'B' },
  });
  check(
    '2 the loaded code calls functions the Worker passed it and waits for each: in turn, two at once, and one answered synchronously',
    tools.status === 200 &&
      same(tools.json.result, {
        found: [{ price: 5 }, null],
        both: ['A', 'B'],
        loud: 'QUIET',
      }) &&
      JSON.stringify(tools.json.asked) === '["k1","missing","a","b"]',
    tools.json,
  );

  // ---- 3: what loaded code can reach ---------------------------------------------------
  const probe = await web(2, host, '/run', { code: PROBE, input: TOKEN });
  const seen = probe.json.result as Record<string, unknown> | undefined;
  check(
    "3 loaded code has no fetch, no process, no Bun, no modules but its own, and nothing of the Worker's secret",
    probe.status === 200 &&
      seen?.fetch === 'undefined' &&
      seen.process === 'undefined' &&
      seen.Bun === 'undefined' &&
      seen.require === 'undefined' &&
      seen.WebSocket === 'undefined' &&
      JSON.stringify(seen.env) === '["lookup","region","shout"]' &&
      seen.nodeFs !== 'ok' &&
      seen.bunSqlite !== 'ok' &&
      seen.seesSecret === false,
    probe.json,
  );
  const node0 = fleet.nodes[0]?.child?.pid as number;
  const inspected = [0, 1, 2].flatMap((n) =>
    helpers(n).map((pid) => {
      const read = (what: () => string) => {
        try {
          return what();
        } catch (error) {
          return `unreadable: ${error instanceof Error ? error.message : String(error)}`;
        }
      };
      return {
        node: n,
        environment: read(() => readFileSync(`/proc/${pid}/environ`, 'utf8')),
        network: read(() => readlinkSync(`/proc/${pid}/ns/net`)),
        nodeNetwork: read(() => readlinkSync(`/proc/${node0}/ns/net`)),
      };
    }),
  );
  // (bwrap sets the working directory's variable; nothing else is there.)
  check(
    "3 each node's helper has no environment variables and a network of its own",
    inspected.length === 3 &&
      inspected.every(
        (h) =>
          h.environment
            .split('\0')
            .filter((entry) => entry !== '' && entry !== 'PWD=/').length ===
            0 &&
          h.network !== h.nodeNetwork &&
          h.network.startsWith('net:'),
      ),
    inspected,
  );

  // ---- 4: a runaway -------------------------------------------------------------------------
  const before = helpers(0);
  const spun = await web(0, host, '/run', { code: SPIN }, 90_000);
  const after = await web(0, host, '/run', { code: SUM, input });
  check(
    '4 code that never stops ends with an error after its time; the Worker goes on, with the same helper',
    spun.status === 422 &&
      String(
        (spun.json.error as { message?: string } | undefined)?.message,
      ).includes('ran for more than') &&
      good(after) &&
      JSON.stringify(helpers(0)) === JSON.stringify(before),
    { spun: spun.json, ms: spun.ms, before, after: helpers(0) },
  );
  results.runawayMs = spun.ms;

  // ---- 5: from a Durable Object ---------------------------------------------------------------
  const inObject = await Promise.all(
    [0, 1, 2].map((node) =>
      web(node, host, '/run?object=calc', {
        code: TOOLS,
        input: ['k1'],
        tools: { k1: 1, a: 'A', b: 'B' },
      }),
    ),
  );
  check(
    '5 a Durable Object loads code the same way, through every node',
    inObject.every(
      (a) =>
        a.status === 200 &&
        same(a.json.result, { found: [1], both: ['A', 'B'], loud: 'QUIET' }),
    ),
    inObject.map((a) => a.json),
  );

  // The loaded code's calls back are answered while the object blocks: they
  // come in the answer to the object's own request to the helper, so the
  // object admits nothing for them.
  const blocked = web(0, host, '/blocked?object=gate', {
    code: TOOLS,
    input: ['k1'],
    tools: { k1: 1, a: 'A', b: 'B' },
  });
  await Bun.sleep(150);
  const mark = await web(1, host, '/mark?object=gate', {});
  const unblocked = await blocked;
  check(
    '5 inside blockConcurrencyWhile the loaded code still calls back and finishes; a request sent meanwhile is let in only afterwards',
    unblocked.status === 200 &&
      same(unblocked.json.result, {
        found: [1],
        both: ['A', 'B'],
        loud: 'QUIET',
      }) &&
      same(mark.json.order, ['blocked: start', 'blocked: end', 'mark']),
    { unblocked: unblocked.json, mark: mark.json },
  );

  // ---- 6: a helper an environment -------------------------------------------------------------
  const one = [0, 1, 2].map((n) => helpers(n).length);
  const second = await environment('second');
  const elsewhere = await Promise.all(
    [0, 1, 2].map((node) =>
      web(node, second.hostnames[0] as string, '/run', { code: SUM, input }),
    ),
  );
  const two = [0, 1, 2].map((n) => helpers(n).length);
  check(
    '6 a second environment of the Worker gets a helper of its own on each node',
    elsewhere.every(good) &&
      JSON.stringify(one) === '[1,1,1]' &&
      JSON.stringify(two) === '[2,2,2]',
    { one, two },
  );

  // ---- 7: code that waits goes on after its node is killed ---------------------------------------
  const scope = `runner:plugins$${main.id}$durable`;
  // The call never answers: the code waits on step 3 until the node is killed.
  void fetch(
    `http://127.0.0.1:${(ports[0] as number) + 100}/start?object=durable`,
    {
      method: 'POST',
      headers: { host },
      body: JSON.stringify({ code: STEPS, steps: 6, hangAt: 3 }),
      signal: AbortSignal.timeout(120_000),
    },
  ).catch(() => undefined);
  type Progress = {
    progress?: { step: number; instance: string }[];
    waiting?: number | null;
    instance?: string;
  };
  let progress: Progress = {};
  for (
    const from = Date.now();
    Date.now() - from < 30_000;
    await Bun.sleep(200)
  ) {
    progress = (await web(1, host, '/progress?object=durable'))
      .json as Progress;
    if (progress.progress?.some((p) => p.step === 3)) break;
  }
  const owner = Number(
    String(
      fleet
        .events('started')
        .filter((event) => event.scope === scope)
        .at(-1)?.session ?? 'n?',
    ).slice(1, 2),
  );
  results.waitingSnapshotBytes = progress.waiting;
  const killedAt = Date.now();
  fleet.nodes[owner]?.child?.kill(9);
  alive = alive.filter((i) => i !== owner);
  const resumed = await web(0, host, '/resume?object=durable', {}, 90_000);
  results.resumeAfterKillMs = Date.now() - killedAt;
  const finalProgress = (await web(1, host, '/progress?object=durable'))
    .json as Progress;
  const result = resumed.json.result as
    { seen?: string[]; sum?: number } | undefined;
  const firstInstance = progress.progress?.[0]?.instance;
  check(
    '7 the node is killed while loaded code waits on step 3: on another node the object reads the code back and it goes on, with the values it held',
    Number.isInteger(owner) &&
      resumed.status === 200 &&
      JSON.stringify(result?.seen) === '["v0","v1","v2","v3","v4","v5"]' &&
      result?.sum === 55 &&
      resumed.json.instance !== firstInstance,
    { owner, progress, resumed: resumed.json },
  );
  const steps = finalProgress.progress ?? [];
  check(
    '7 the steps before the kill ran once, on the first node; the step it waited on was asked again, and the rest ran on the second',
    JSON.stringify(
      steps.filter((p) => p.instance === firstInstance).map((p) => p.step),
    ) === '[0,1,2,3]' &&
      JSON.stringify(
        steps.filter((p) => p.instance !== firstInstance).map((p) => p.step),
      ) === '[3,4,5]',
    steps,
  );

  // ---- 8: a stopped environment ---------------------------------------------------------------------
  const survivor = alive[0] as number;
  const had = helpers(survivor).length;
  const stopped = await stopEnvironment(
    bucket.store,
    FLEET,
    'plugins',
    'second',
  );
  await waitForGeneration(bucket.store, FLEET, stopped.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  let left = had;
  for (
    const from = Date.now();
    Date.now() - from < 90_000 && left >= had;
    await Bun.sleep(500)
  )
    left = helpers(survivor).length;
  check(
    '8 an environment that is stopped takes its helper with it',
    had === 2 && left === 1,
    { had, left },
  );
  // ---- 9: Cloudflare's Worker Loader, in processes ---------------------------------------------------------
  // (`cloudflare:workers` is the adapter's, as a Worker's bundle has it on Cell.)
  const probeBuilt = await Bun.build({
    entrypoints: [join(ROOT, 'drills/fixtures/loader/cell-worker.ts')],
    outdir: join(fleet.dir, 'probe'),
    target: 'bun',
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
  if (!probeBuilt.success)
    throw new AggregateError(
      probeBuilt.logs,
      'bundling the loader probe failed',
    );
  const probeBundle = probeBuilt.outputs[0]?.path as string;
  const probeEnv = await createEnvironment(
    bucket.store,
    FLEET,
    'probe',
    'main',
    {
      switches: { effects: 'on' },
    },
  );
  await waitForGeneration(bucket.store, FLEET, probeEnv.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const probeDeployed = await deploy({
    store: bucket.store,
    bundle: probeBundle,
    app: probeBundle,
    deployment: 'probe',
    environment: probeEnv.route.id,
    name: 'main',
    vars: {},
  });
  if (probeDeployed.seq !== null)
    await waitForNodes(
      bucket.store,
      'probe',
      probeEnv.route.id,
      probeDeployed.seq,
      {
        timeoutMs: 60_000,
      },
    );
  const recorded = JSON.parse(
    readFileSync(join(ROOT, 'drills/fixtures/loader/cloudflare.json'), 'utf8'),
  ) as Record<string, { status: number; body: unknown }>;
  const probeHost = probeEnv.route.hostnames[0] as string;
  const probeStarted = Date.now();
  for (const route of LOADER_ROUTES) {
    const got = await web(survivor, probeHost, `/${route}`);
    if (route === 'node') results.probeFirstLoadMs = Date.now() - probeStarted;
    const wanted = recorded[route];
    check(
      `9 ${route}: as Cloudflare's Worker Loader answered`,
      got.status === wanted?.status && same(got.json, wanted?.body),
      { cell: got, cloudflare: wanted },
    );
  }
  // (On whichever node answered: an environment just arrived on one is asked on the next.)
  const running = () =>
    alive.reduce((count, node) => count + loadedWorkers(node).length, 0);
  const had9 = running();
  check(
    '9 the node runs each load in a process of its own, in its sandbox',
    had9 > LOADER_ROUTES.length &&
      alive.every((n) => helpers(n, 'workerd').length === 0),
    { had9 },
  );

  // ---- 10: a stopped environment takes its loaded Workers ----------------------------------------------------------
  const probeStopped = await stopEnvironment(
    bucket.store,
    FLEET,
    'probe',
    'main',
  );
  await waitForGeneration(bucket.store, FLEET, probeStopped.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  let left10 = had9;
  for (
    const from = Date.now();
    Date.now() - from < 90_000 && left10 > 0;
    await Bun.sleep(500)
  )
    left10 = running();
  check(
    '10 an environment that is stopped takes its loaded Workers with it',
    left10 === 0,
    { had9, left10 },
  );

  log(
    `timings: ${JSON.stringify({ firstLoadMs: results.firstLoadMs, probeFirstLoadMs: results.probeFirstLoadMs, loadAndCallMs: results.loadAndCallMs, runawayMs: results.runawayMs, resumeAfterKillMs: results.resumeAfterKillMs, waitingSnapshotBytes: results.waitingSnapshotBytes })}`,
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
  fleet.stop();
}
log(
  failures.length === 0
    ? 'loader: all checks passed'
    : `loader: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
