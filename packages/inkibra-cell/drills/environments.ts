// Environments on a shared fleet (docs/environments.md), on three celld
// nodes over one bucket. One fleet runs two environments of one deployment
// (`main` and `pr-1`), each on its own release:
//
//   1. `env create` returns once every node holds the routing table.
//   2. The same cell key in both environments is two cells: separate data,
//      separate releases, separate processes; the cell's own code sees its
//      key without the environment.
//   3. A request is routed by its hostname to the environment's own app
//      process, whose cell handles reach that environment's cells only; an
//      unknown hostname is a 404 with `Retry-After`.
//   4. A scope that names no environment of the fleet is refused.
//   5. `env stop` stops the environment's cells and app and keeps its data;
//      `env start` brings it back.
//   6. `env delete` then `env create` gives the same name and hostname with
//      a new id and no data; an alarm due on a cell of the deleted
//      environment does not fire; nothing of the old id is reachable.
//   7. `env restore` brings the deleted environment back with its data, and
//      the alarm it held fires then.
//   8. `env purge` removes a deleted environment's cells and records from
//      the bucket and nothing of another's; it cannot be restored after.
//
// usage: bun drills/environments.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  deleteEnvironment,
  initFleet,
  purgeEnvironment,
  readRoutes,
  restoreEnvironment,
  startEnvironment,
  stopEnvironment,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { callCell, type CallResult, Fleet, log, ROOT, waitFor } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/environments' },
    out: { type: 'string', default: '/tmp/inkibra-cell/environments.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const FLEET = 'dev';
const DOMAIN = 'example.dev';
const D = 'web';
const BASE = 19940;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const appPort = (port: number) => port + 100;

const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`,
  );
  if (!ok) failures.push(what);
}

const scope = (id: string, key: string) => `counter:${D}$${id}$${key}`;

/** A call through any node, retried while the cell moves or its environment arrives. */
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
type Who = { key: string; process: string; release: string };
const same = (read: unknown, release: string, expected: number[]) => {
  const got = read as Partial<Read>;
  return (
    got.release === release &&
    JSON.stringify(got.ids) === JSON.stringify(expected)
  );
};
const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => from + i);
const ids = async (id: string, key: string, within?: number) => {
  const read = await call<Read>(scope(id, key), 'read', [], within);
  return read.ok ? read.value : read;
};

/** A request for `hostname` at a node's public app port. */
async function web(port: number, hostname: string, path: string) {
  const response = await fetch(`http://127.0.0.1:${appPort(port)}${path}`, {
    headers: { host: hostname },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    body,
  };
}

/** Until every node holds `generation` (what the CLI's commands wait for). */
async function settled(change: { generation: number }) {
  const waited = await waitForGeneration(
    bucket.store,
    FLEET,
    change.generation,
    { timeoutMs: 30_000, intervalMs: 100 },
  );
  if (!waited.applied)
    throw new Error(
      `generation ${change.generation} did not reach every node: ${JSON.stringify(waited.nodes)}`,
    );
  return waited.waitedMs;
}

async function release(
  environment: { id: string; name: string },
  bundle: string,
  app: string,
) {
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app,
    deployment: D,
    environment: environment.id,
    name: environment.name,
    vars: {},
  });
  if (deployed.seq === null)
    throw new Error(`${environment.name}: nothing deployed`);
  const nodes = await waitForNodes(
    bucket.store,
    D,
    environment.id,
    deployed.seq,
    { switched: deployed.release, timeoutMs: 60_000 },
  );
  return { release: deployed.release, nodes };
}

log('starting a bucket and three nodes of fleet dev');
const bucket = await fleet.bucket('cell-environments', BASE);
await initFleet(bucket.store, FLEET, DOMAIN);
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `n${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: appPort(port),
  });
const v1 = fleet.build('v1');
const v2 = fleet.build('v2');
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

try {
  // ---- 1: create ----------------------------------------------------------
  const main = await createEnvironment(bucket.store, FLEET, D, 'main', {
    protected: true,
  });
  const mainMs = await settled(main);
  const pr = await createEnvironment(bucket.store, FLEET, D, 'pr-1');
  const prMs = await settled(pr);
  check(
    '1 every node holds a new environment before `env create` returns',
    mainMs < 5000 && prMs < 5000,
    { mainMs, prMs },
  );
  const mainRelease = await release(main.route, v1, app);
  const prRelease = await release(pr.route, v2, app);
  check(
    '1 each environment has its own head',
    mainRelease.release !== prRelease.release &&
      mainRelease.nodes.applied &&
      prRelease.nodes.applied,
    { mainRelease, prRelease },
  );
  results.create = { main: main.route, pr: pr.route, mainMs, prMs };

  // ---- 2: the same key is two cells ----------------------------------------
  for (let id = 1; id <= 20; id++)
    await call(scope(main.route.id, 'shared'), 'hit', [id]);
  for (let id = 100; id <= 110; id++)
    await call(scope(pr.route.id, 'shared'), 'hit', [id]);
  const inMain = await ids(main.route.id, 'shared');
  const inPr = await ids(pr.route.id, 'shared');
  check(
    '2 the same key holds separate data in each environment',
    same(inMain, 'v1', range(1, 20)) && same(inPr, 'v2', range(100, 11)),
    { inMain, inPr },
  );
  const who = async (id: string) => {
    const seen: Who[] = [];
    for (let k = 0; k < 12; k++) {
      const answer = await call<Who>(scope(id, `k${k}`), 'whoami', []);
      if (answer.ok) seen.push(answer.value);
    }
    return seen;
  };
  const mainWho = await who(main.route.id);
  const prWho = await who(pr.route.id);
  const mainPids = new Set(mainWho.map((w) => w.process));
  const prPids = new Set(prWho.map((w) => w.process));
  check(
    '2 a cell sees its key without the environment',
    mainWho.length === 12 &&
      prWho.length === 12 &&
      [...mainWho, ...prWho].every((w, i) => w.key === `k${i % 12}`),
    { main: mainWho.map((w) => w.key), pr: prWho.map((w) => w.key) },
  );
  check(
    '2 no process holds cells of both environments',
    [...mainPids].every((pid) => !prPids.has(pid)) &&
      mainWho.every((w) => w.release === 'v1') &&
      prWho.every((w) => w.release === 'v2'),
    { main: [...mainPids], pr: [...prPids] },
  );
  results.separate = {
    inMain,
    inPr,
    mainProcesses: [...mainPids],
    prProcesses: [...prPids],
  };

  // ---- 3: hostnames --------------------------------------------------------
  const mainHost = main.route.hostnames[0] as string;
  const prHost = pr.route.hostnames[0] as string;
  const viaMain = await Promise.all(
    ports.map((port) => web(port, mainHost, '/read?key=shared')),
  );
  const viaPr = await Promise.all(
    ports.map((port) => web(port, prHost, '/read?key=shared')),
  );
  type AppRead = { app: string; release: string; ids: number[] };
  const appsMain = viaMain.map((r) => (r.body as AppRead).app);
  const appsPr = viaPr.map((r) => (r.body as AppRead).app);
  check(
    "3 each hostname reaches its environment's app and cells, on every node",
    viaMain.every(
      (r) =>
        r.status === 200 &&
        (r.body as AppRead).release === 'v1' &&
        (r.body as AppRead).ids.length === 20,
    ) &&
      viaPr.every(
        (r) =>
          r.status === 200 &&
          (r.body as AppRead).release === 'v2' &&
          (r.body as AppRead).ids.length === 11,
      ),
    { viaMain, viaPr },
  );
  check(
    '3 each environment has its own app process on each node',
    new Set([...appsMain, ...appsPr]).size === 6,
    { appsMain, appsPr },
  );
  await web(ports[0] as number, prHost, '/hit?key=from-app&id=7');
  const fromApp = {
    pr: await ids(pr.route.id, 'from-app'),
    main: await ids(main.route.id, 'from-app', 3000),
  };
  check(
    "3 an app's cell handle reaches its own environment only",
    same(fromApp.pr, 'v2', [7]) && same(fromApp.main, 'v1', []),
    fromApp,
  );
  const unknown = await web(
    ports[1] as number,
    `nothing--${D}.${DOMAIN}`,
    '/read',
  );
  check(
    '3 an unknown hostname is a 404 with Retry-After',
    unknown.status === 404 && unknown.retryAfter === '30',
    unknown,
  );
  results.hostnames = { mainHost, prHost, appsMain, appsPr, unknown };

  // ---- 4: no environment ---------------------------------------------------
  const nowhere = await call<Read>(
    scope('never-made', 'shared'),
    'read',
    [],
    3000,
  );
  const bare = await call<Read>('counter:shared', 'read', [], 3000);
  check(
    '4 a scope of no environment is refused, and the caller is told so',
    !nowhere.ok &&
      nowhere.code === 'NO_ENVIRONMENT' &&
      !bare.ok &&
      bare.code === 'NO_ENVIRONMENT',
    { nowhere, bare },
  );
  results.refused = { nowhere, bare };

  // ---- 5: stop and start ---------------------------------------------------
  const stopMs = await settled(
    await stopEnvironment(bucket.store, FLEET, D, 'pr-1'),
  );
  await waitFor(
    'pr-1 stopped on every node',
    () => fleet.events('environment-stopped').length >= NODES,
    90_000,
  );
  const stoppedWeb = await web(ports[0] as number, prHost, '/read?key=shared');
  const stoppedCall = await call<Read>(
    scope(pr.route.id, 'shared'),
    'read',
    [],
    3000,
  );
  const mainWhileStopped = await ids(main.route.id, 'shared');
  check(
    '5 a stopped environment answers 404 and runs no cell; the other is untouched',
    stoppedWeb.status === 404 &&
      !stoppedCall.ok &&
      same(mainWhileStopped, 'v1', range(1, 20)),
    { stoppedWeb, stoppedCall },
  );
  const startMs = await settled(
    await startEnvironment(bucket.store, FLEET, D, 'pr-1'),
  );
  const afterStart = await ids(pr.route.id, 'shared', 60_000);
  check(
    '5 started again, it has its data',
    same(afterStart, 'v2', range(100, 11)),
    afterStart,
  );
  results.stop = {
    stopMs,
    startMs,
    stopped: fleet.events('environment-stopped'),
  };

  // ---- 6: delete, then create again ----------------------------------------
  const armed = await call<unknown>(scope(pr.route.id, 'alarmed'), 'arm', [
    'later',
    8000,
  ]);
  const armedAt = Date.now();
  check(
    '6 an alarm is armed in the environment about to be deleted',
    armed.ok,
    armed,
  );
  const deleteMs = await settled(
    await deleteEnvironment(bucket.store, FLEET, D, 'pr-1', { yes: true }),
  );
  const again = await createEnvironment(bucket.store, FLEET, D, 'pr-1');
  const againMs = await settled(again);
  await release(again.route, v2, app);
  check(
    '6 the new environment has the same name and hostname and a new id',
    again.route.id !== pr.route.id && again.route.hostnames[0] === prHost,
    { first: pr.route.id, second: again.route.id },
  );
  const fresh = await ids(again.route.id, 'shared', 60_000);
  const freshWeb = await web(ports[2] as number, prHost, '/read?key=shared');
  check(
    '6 it starts with no data',
    same(fresh, 'v2', []) &&
      freshWeb.status === 200 &&
      (freshWeb.body as AppRead).ids.length === 0,
    { fresh, freshWeb },
  );
  // An alarm an hour off: the second environment holds a wake entry when
  // it is purged (8).
  const farOff = await call<unknown>(scope(again.route.id, 'alarmed'), 'arm', [
    'much-later',
    3_600_000,
  ]);
  check('6 the second environment arms an alarm', farOff.ok, farOff);
  await Bun.sleep(Math.max(0, armedAt + 14_000 - Date.now()));
  const old = await call<Read>(scope(pr.route.id, 'shared'), 'read', [], 3000);
  const firedWhileDeleted = fleet
    .events('alarm-fired')
    .filter((e) => e.scope === scope(pr.route.id, 'alarmed'));
  const held = fleet
    .events('alarm-held')
    .filter((e) => e.scope === scope(pr.route.id, 'alarmed')).length;
  check(
    '6 nothing of the deleted environment runs: its cells are refused and its alarm does not fire',
    !old.ok && firedWhileDeleted.length === 0,
    { old, firedWhileDeleted },
  );
  results.recreate = {
    deleteMs,
    againMs,
    first: pr.route.id,
    second: again.route.id,
    fresh,
    held,
  };

  // ---- 7: restore -----------------------------------------------------------
  await settled(
    await deleteEnvironment(bucket.store, FLEET, D, 'pr-1', { yes: true }),
  );
  const restoredAt = Date.now();
  const restoreMs = await settled(
    await restoreEnvironment(bucket.store, FLEET, D, pr.route.id),
  );
  const restored = await ids(pr.route.id, 'shared', 60_000);
  check(
    '7 the restored environment has its data',
    same(restored, 'v2', range(100, 11)),
    restored,
  );
  let fired: { name: string; at_ms: number }[] = [];
  await waitFor(
    'the held alarm fires',
    async () => {
      const answer = await call<{ name: string; at_ms: number }[]>(
        scope(pr.route.id, 'alarmed'),
        'fired',
        [],
        5000,
      );
      fired = answer.ok ? answer.value : [];
      return fired.some((f) => f.name === 'later');
    },
    90_000,
  ).catch(() => {});
  check(
    '7 the alarm it held fires after the restore, and not before',
    fired.length === 1 &&
      fired.every((f) => f.name === 'later' && f.at_ms >= restoredAt),
    { fired, restoredAt, held },
  );
  const second = await call<Read>(
    scope(again.route.id, 'shared'),
    'read',
    [],
    3000,
  );
  check('7 the deleted second environment is refused', !second.ok, second);

  // ---- 8: purge --------------------------------------------------------------
  const holds = async (id: string) => ({
    cells: new Set(
      (await bucket.store.list('cells/'))
        .map((key) => key.split('/')[1] ?? '')
        .filter((name) => name.includes(`:${D}$${id}$`)),
    ).size,
    wake: (await bucket.store.list('wake/')).filter((key) =>
      key.includes(`:${D}$${id}$`),
    ).length,
    records: (await bucket.store.list(`deployments/${D}/envs/${id}/`)).length,
  });
  const beforePurge = {
    second: await holds(again.route.id),
    first: await holds(pr.route.id),
    main: await holds(main.route.id),
  };
  let early = '';
  await purgeEnvironment(
    bucket.store,
    bucket.store,
    FLEET,
    D,
    again.route.id,
  ).catch((error: Error) => {
    early = error.message;
  });
  const purged = await purgeEnvironment(
    bucket.store,
    bucket.store,
    FLEET,
    D,
    again.route.id,
    { force: true },
  );
  const afterPurge = {
    second: await holds(again.route.id),
    first: await holds(pr.route.id),
    main: await holds(main.route.id),
  };
  check(
    '8 a deleted environment is not purged while it can be restored, unless forced',
    /can be restored/.test(early),
    early,
  );
  check(
    "8 purging removes its cells, its alarms' wake entries and its records, and nothing of another environment",
    beforePurge.second.cells > 0 &&
      beforePurge.second.wake > 0 &&
      beforePurge.second.records > 0 &&
      afterPurge.second.cells === 0 &&
      afterPurge.second.wake === 0 &&
      afterPurge.second.records === 0 &&
      JSON.stringify([
        afterPurge.first.cells,
        afterPurge.main.cells,
        afterPurge.first.records,
        afterPurge.main.records,
      ]) ===
        JSON.stringify([
          beforePurge.first.cells,
          beforePurge.main.cells,
          beforePurge.first.records,
          beforePurge.main.records,
        ]),
    { beforePurge, afterPurge },
  );
  let afterwards = '';
  await restoreEnvironment(bucket.store, FLEET, D, again.route.id).catch(
    (error: Error) => {
      afterwards = error.message;
    },
  );
  const others = {
    main: await ids(main.route.id, 'shared'),
    first: await ids(pr.route.id, 'shared'),
  };
  check(
    '8 a purged environment cannot be restored; the others still answer',
    /was purged/.test(afterwards) &&
      same(others.main, 'v1', range(1, 20)) &&
      same(others.first, 'v2', range(100, 11)),
    { afterwards, others },
  );
  const routes = (await readRoutes(bucket.store, FLEET))?.routes;
  results.restore = { restoreMs, restored, fired };
  results.purge = {
    purged: {
      cells: purged.cells,
      objects: purged.objects,
      records: purged.records,
    },
    beforePurge,
    afterPurge,
    routes,
  };
} finally {
  results.failures = failures;
  results.events = Object.fromEntries(
    [
      'environment',
      'environment-stopped',
      'app',
      'routes-error',
      'environment-error',
      'release-error',
    ].map((name) => [name, fleet.events(name).length]),
  );
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'environments: all checks passed'
    : `environments: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
