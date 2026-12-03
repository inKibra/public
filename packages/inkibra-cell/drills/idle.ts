// An idle environment costs no process (docs/environments.md), on three
// celld nodes over one bucket. `main` is in use throughout; `pr-1` is used
// once and left:
//
//   1. Once its cells have gone to sleep and nothing has used it for the
//      idle time, each node ends pr-1's app, executors and warm pool.
//      `main`, on the same nodes, is untouched.
//   2. Its next call wakes it on that node: the cell has its data.
//   3. A request for its hostname wakes it too.
//   4. A release deployed while it is idle is noted by every node without
//      starting anything; its next use starts on that release.
//   5. A request longer than the idle time (a model's answer) is answered:
//      the environment does not rest while one of its requests is open,
//      and rests after it.
//   6. A burst at the moment it wakes (calls to its cell and requests for
//      its hostname, on every node at once) is answered whole, and no
//      process it starts dies on the way.
//
// usage: bun drills/idle.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import {
  deploy,
  healthReports,
  nudgeRelease,
  waitForNodes,
} from '../cli/release';
import { callCell, type CallResult, Fleet, log, ROOT, waitFor } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/idle' },
    out: { type: 'string', default: '/tmp/inkibra-cell/idle.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const FLEET = 'dev';
const D = 'web';
const BASE = 20440;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const IDLE_MS = 4000;

const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 600)}`}`,
  );
  if (!ok) failures.push(what);
}

const scope = (id: string, key: string) => `counter:${D}$${id}$${key}`;
async function call<T>(
  scopeName: string,
  method: string,
  args: unknown[],
  within = 30_000,
): Promise<CallResult<T>> {
  const started = Date.now();
  let last: CallResult<T> = { ok: false, code: 'NONE' };
  for (let attempt = 0; Date.now() - started < within; attempt++) {
    last = await callCell<T>(
      ports[attempt % ports.length] as number,
      scopeName,
      method,
      args,
    );
    if (last.ok) return last;
    await Bun.sleep(200);
  }
  return last;
}
type Read = { release: string; ids: number[] };

const bucket = await fleet.bucket('cell-idle', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `n${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
    env: {
      INKIBRA_CELL_IDLE_MS: String(IDLE_MS),
      // An idle environment's state is read every 20 s: a release reaches
      // it sooner only by a nudge (check 4).
      INKIBRA_CELL_IDLE_POLL_MS: '20000',
      INKIBRA_CELL_HEALTH_REPORT_S: '2',
      CELLD_TTL_MS: '3000',
    },
  });
const app = join(fleet.dir, 'app.js');
{
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(ROOT, 'celld-node/__tests__/fixtures/environments-app.ts'),
    '--target',
    'bun',
    '--outfile',
    app,
    '--define',
    '__RELEASE__="app"',
    '--define',
    '__BROKEN__=false',
  ]);
  if (built.exitCode !== 0) throw new Error(`bun build app: ${built.stderr}`);
}

async function environment(name: string, release: string) {
  const made = await createEnvironment(bucket.store, FLEET, D, name);
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const deployed = await deploy({
    store: bucket.store,
    bundle: fleet.build(release),
    app,
    deployment: D,
    environment: made.route.id,
    name,
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, D, made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  return made.route;
}

/** What each node reports about the environment: whether it is idle there, and its processes. */
async function reports(id: string) {
  return (await healthReports(bucket.store, D, id)).map((r) => {
    const report = r as typeof r & {
      idle?: boolean;
      processes?: Record<string, { holding: number; warm: number }>;
    };
    return {
      node: report.node,
      idle: report.idle === true,
      seq: report.seq,
      processes: Object.values(report.processes ?? {}).reduce(
        (n, p) => n + p.holding + p.warm,
        0,
      ),
    };
  });
}

let busy = true;
let mainCalls = 0;
let mainFailures = 0;
try {
  const main = await environment('main', 'v1');
  const pr = await environment('pr-1', 'v1');
  const prHost = pr.hostnames[0] as string;
  // `main` stays in use for the whole drill.
  const traffic = (async () => {
    for (let id = 1; busy; id++) {
      const hit = await callCell(
        ports[id % ports.length] as number,
        scope(main.id, `m${id % 4}`),
        'hit',
        [id],
      );
      mainCalls += 1;
      if (!hit.ok) mainFailures += 1;
      await Bun.sleep(100);
    }
  })();

  for (let id = 1; id <= 5; id++) await call(scope(pr.id, 'a'), 'hit', [id]);
  const web = await fetch(
    `http://127.0.0.1:${(ports[0] as number) + 100}/read?key=a`,
    { headers: { host: prHost } },
  );
  check(
    'pr-1 is in use: its cell and its app answer',
    web.status === 200 && ((await web.json()) as Read).ids.length === 5,
  );
  const before = await reports(pr.id);
  const PR = `${D}/pr-1`;
  const of = (kind: string) =>
    fleet.events(kind).filter((e) => e.environment === PR);

  // ---- 1 ----------------------------------------------------------------------
  const idleAfter = await waitFor(
    'pr-1 idle on every node',
    async () =>
      (await reports(pr.id)).filter((r) => r.idle && r.processes === 0)
        .length === NODES,
    60_000,
  );
  const idleEvents = of('environment-idle');
  const mainReports = await reports(main.id);
  const mainIdleBefore = fleet
    .events('environment-idle')
    .filter((e) => e.environment === `${D}/main`).length;
  check(
    '1 left alone, pr-1 has no process on any node',
    idleEvents.length === NODES,
    { idleEvents, before },
  );
  check(
    '1 main is untouched',
    mainReports.every((r) => !r.idle && r.processes > 0) && mainFailures === 0,
    { mainReports, mainCalls, mainFailures },
  );

  // ---- 2 ----------------------------------------------------------------------
  const wokeAt = Date.now();
  const read = await call<Read>(scope(pr.id, 'a'), 'read', []);
  const wakeMs = Date.now() - wokeAt;
  const woke = of('environment-woke');
  check(
    '2 its next call wakes it where the cell lands, with its data',
    read.ok && read.value.ids.length === 5 && woke.length === 1,
    { read, woke },
  );

  // ---- 3 ----------------------------------------------------------------------
  const stillIdle = (await reports(pr.id))
    .filter((r) => r.idle)
    .map((r) => r.node);
  const other = ports.find((_, i) => woke[0]?.node !== i) as number;
  const webAt = Date.now();
  const again = await fetch(`http://127.0.0.1:${other + 100}/read?key=a`, {
    headers: { host: prHost },
    signal: AbortSignal.timeout(30_000),
  });
  const webMs = Date.now() - webAt;
  check(
    '3 a request for its hostname wakes it on that node',
    again.status === 200 &&
      ((await again.json()) as Read).ids.length === 5 &&
      of('environment-woke').length === 2,
    { status: again.status, woke: of('environment-woke'), stillIdle },
  );

  // ---- 4 ----------------------------------------------------------------------
  await waitFor(
    'pr-1 idle again',
    async () =>
      of('environment-idle').length === NODES + 2 &&
      (await reports(pr.id)).filter((r) => r.idle).length === NODES,
    60_000,
  );
  const headsBefore = fleet.events('release-head').length;
  const releasedAt = Date.now();
  const deployed = await deploy({
    store: bucket.store,
    bundle: fleet.build('v2'),
    app,
    deployment: D,
    environment: pr.id,
    name: 'pr-1',
    vars: {},
  });
  // One node is told; it passes the nudge to the others.
  const nudged = await nudgeRelease(
    `http://127.0.0.1:${(ports[0] as number) + 100}`,
    D,
    pr.id,
  );
  const noted = await waitForNodes(bucket.store, D, pr.id, deployed.seq ?? 0, {
    timeoutMs: 30_000,
    intervalMs: 200,
  });
  const notedMs = Date.now() - releasedAt;
  check(
    "4 a release nudge sent to one node brings the release to every node within 4 s (an idle environment's state is read every 20 s)",
    nudged && noted.applied && notedMs < 4_000,
    { nudged, notedMs },
  );
  const afterDeploy = await reports(pr.id);
  check(
    '4 a release deployed to an idle environment is noted and starts nothing',
    noted.applied &&
      afterDeploy.every(
        (r) => r.idle && r.processes === 0 && r.seq === deployed.seq,
      ) &&
      fleet.events('release-head').length === headsBefore,
    { noted, afterDeploy },
  );
  const onNew = await call<Read>(scope(pr.id, 'a'), 'read', []);
  check(
    '4 its next use starts on that release',
    onNew.ok && onNew.value.release === 'v2' && onNew.value.ids.length === 5,
    onNew,
  );

  // ---- 5 ----------------------------------------------------------------------
  await waitFor(
    'pr-1 idle before the long request',
    async () => (await reports(pr.id)).filter((r) => r.idle).length === NODES,
    60_000,
  );
  const restedBefore = of('environment-idle').length;
  const slowMs = Number(process.env.SLOW_MS ?? IDLE_MS * 3);
  const slowAt = Date.now();
  const slow = await fetch(
    `http://127.0.0.1:${(ports[0] as number) + 100}/slow?ms=${slowMs}`,
    { headers: { host: prHost }, signal: AbortSignal.timeout(slowMs + 30_000) },
  ).catch((error: unknown) => ({ status: 0, error: String(error) }));
  const slowBody =
    slow instanceof Response
      ? ((await slow.json().catch(() => null)) as { slept?: boolean } | null)
      : null;
  // Every node was idle before it: the only one awake is the one it woke.
  const restedDuring = of('environment-idle').length - restedBefore;
  check(
    `5 a request longer than the idle time (${slowMs} ms) is answered, and nothing rests under it`,
    slow.status === 200 && slowBody?.slept === true && restedDuring === 0,
    {
      status: slow.status,
      slowBody,
      restedDuring,
      error: 'error' in slow ? slow.error : undefined,
      ms: Date.now() - slowAt,
    },
  );
  await waitFor(
    'pr-1 rests after its long request',
    async () => (await reports(pr.id)).filter((r) => r.idle).length === NODES,
    60_000,
  );

  // ---- 6 ----------------------------------------------------------------------
  const burst: { round: number; failed: unknown[]; ms: number }[] = [];
  for (let round = 1; round <= 3; round++) {
    await waitFor(
      `pr-1 idle before burst ${round}`,
      async () => (await reports(pr.id)).filter((r) => r.idle).length === NODES,
      60_000,
    );
    const at = Date.now();
    const answers = await Promise.all([
      ...ports.flatMap((port, node) =>
        Array.from({ length: 4 }, (_, n) =>
          callCell(port, scope(pr.id, `b${node}${n}`), 'hit', [round]).then(
            (hit) => (hit.ok ? null : { node, kind: 'call', hit }),
          ),
        ),
      ),
      ...ports.flatMap((port, node) =>
        Array.from({ length: 4 }, () =>
          fetch(`http://127.0.0.1:${port + 100}/read?key=a`, {
            headers: { host: prHost },
            signal: AbortSignal.timeout(30_000),
          }).then(
            (r) =>
              r.status === 200 ? null : { node, kind: 'web', status: r.status },
            (error: unknown) => ({ node, kind: 'web', error: String(error) }),
          ),
        ),
      ),
    ]);
    burst.push({
      round,
      failed: answers.filter((a) => a !== null),
      ms: Date.now() - at,
    });
  }
  const died = Bun.spawnSync(['grep', '-rl', 'ECONNREFUSED', fleet.dir])
    .stdout.toString()
    .trim();
  check(
    '6 a burst on every node as it wakes is answered whole, and no process it starts dies (3 rounds)',
    burst.every((b) => b.failed.length === 0) && died === '',
    { burst, died },
  );
  results.wakeBurst = burst;

  busy = false;
  await traffic;
  const mainIdle = fleet
    .events('environment-idle')
    .filter((e) => e.environment === `${D}/main`).length;
  check(
    'main answered throughout and never rested while in use',
    mainFailures === 0 && mainCalls > 50 && mainIdle === mainIdleBefore,
    { mainCalls, mainFailures, mainIdle, mainIdleBefore },
  );
  results.idle = {
    idleMs: IDLE_MS,
    idleAfterMs: idleAfter,
    wakeByCallMs: wakeMs,
    wakeByRequestMs: webMs,
    woke: of('environment-woke').map((e) => ({ node: e.node, ms: e.ms })),
    mainCalls,
    mainFailures,
  };
} finally {
  busy = false;
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'idle: all checks passed'
    : `idle: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
