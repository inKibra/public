// Recovery points, restore, pause, run and retire (docs/cell-migrations.md),
// on three celld nodes over one bucket. `account` cells move from storage
// v1 to v2 and on:
//
//   1. A node keeps a copy of a cell before it migrates it: for a cell
//      awake at the deploy and for one woken after it; not for one that
//      sleeps through the release.
//   2. `rollback --restore`: the head goes back to v1 and the migrated
//      cells go back to their copies. What they wrote under v2 is lost,
//      and only that. The cell that slept keeps everything.
//  2b. A cell running at the head goes back to its copy in a checkpoint,
//      or to its recovery point, in place.
//   3. `migrations run` brings every cell to the head without waiting for
//      it to be used, and the census then lists the head only.
//   4. `migrations retire` removes the old version from the graph once no
//      cell is at it.
//   5. A migration that fails on real data: after two failures a node
//      starts no more, so the cells it has not tried are not tried. A
//      release that repairs it starts them again.
//   6. `migrations pause` holds a release's migrations; `resume` lets them
//      run. With recovery points off for the environment, none is taken.
//   7. `recovery prune` removes the copies.
//
// usage: bun drills/recovery.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createCheckpoint } from '../cli/checkpoint';
import { current } from '../cli/ledger';
import { setEnvironment } from '../cli/live';
import {
  listRecoveryPoints,
  pauseMigrations,
  pointsOfRollback,
  pruneRecoveryPoints,
  restoreCells,
  resumeMigrations,
  retireVersion,
  runMigrations,
  wakeCell,
} from '../cli/migrations';
import { deploy, rollback, storageStatus, waitForNodes } from '../cli/release';
import { callCell, type CallResult, Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/recovery' },
    out: { type: 'string', default: '/tmp/inkibra-cell/recovery.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const D = 'web';
const ENV = 'pilot';
const BASE = 20640;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const internal = ports.map((port) => `127.0.0.1:${port + 1}`);
const fixtures = join(ROOT, 'celld-node/__tests__/fixtures/migrations');

const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 900)}`}`,
  );
  if (!ok) failures.push(what);
}

function build(entry: string, out: string, define?: string): string {
  const file = join(fleet.dir, out);
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(fixtures, entry),
    '--target',
    'bun',
    '--outfile',
    file,
    ...(define === undefined
      ? []
      : ['--define', `__STORAGE__=${JSON.stringify(define)}`]),
  ]);
  if (built.exitCode !== 0)
    throw new Error(`bun build ${entry}: ${built.stderr}`);
  return file;
}
type Read = {
  storage: string;
  columns: string[];
  entries: { id: number; amount: number }[];
};
const scope = (key: string) => `account:${key}`;
async function call<T>(
  key: string,
  method: string,
  args: unknown[],
  within = 60_000,
): Promise<CallResult<T>> {
  const started = Date.now();
  let last: CallResult<T> = { ok: false, code: 'NONE' };
  for (let attempt = 0; Date.now() - started < within; attempt++) {
    last = await callCell<T>(
      ports[attempt % ports.length] as number,
      scope(key),
      method,
      args,
    );
    if (last.ok) return last;
    await Bun.sleep(200);
  }
  return last;
}
async function add(
  key: string,
  from: number,
  count: number,
  amount = (id: number) => id,
) {
  for (let id = from; id < from + count; id++) {
    const added = await call(key, 'add', [id, amount(id), 'even']);
    if (!added.ok)
      throw new Error(`add ${key}/${id}: ${added.code} ${added.message ?? ''}`);
  }
}
async function read(key: string, within?: number) {
  const answer = await call<Read>(key, 'read', [], within);
  return answer.ok
    ? {
        storage: answer.value.storage,
        ids: answer.value.entries.map((e) => e.id),
      }
    : {
        storage: `failed ${answer.code}: ${answer.message ?? ''}`,
        ids: [] as number[],
      };
}
async function sleep(key: string) {
  for (let attempt = 0; attempt < 20; attempt++) {
    for (const port of ports) {
      const response = await fetch(
        `http://127.0.0.1:${port + 1}/evict/${scope(key)}`,
        { method: 'POST', signal: AbortSignal.timeout(30_000) },
      ).catch(() => null);
      const ok = response?.ok === true;
      await response?.body?.cancel();
      if (ok) return;
    }
    await Bun.sleep(250);
  }
  throw new Error(`no node evicted ${scope(key)}`);
}
async function release(
  version: string,
  storageEntry = `storage-${version}.ts`,
) {
  const deployed = await deploy({
    store: bucket.store,
    bundle: build('app.ts', `app-${version}.js`, version),
    storage: build(storageEntry, storageEntry.replace('.ts', '.js')),
    deployment: D,
    environment: ENV,
    vars: {},
  });
  if (deployed.seq === null) throw new Error(`${version} was not deployed`);
  const nodes = await waitForNodes(bucket.store, D, ENV, deployed.seq, {
    timeoutMs: 60_000,
    intervalMs: 300,
  });
  if (!nodes.applied)
    throw new Error(
      `${version}: the nodes did not apply entry ${deployed.seq}`,
    );
  return deployed;
}
const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => from + i);
const same = <T>(got: T[], want: T[]) =>
  JSON.stringify(got) === JSON.stringify(want);
const everyCell = { deployment: D, environment: ENV, nodes: internal };
const points = async () =>
  (await listRecoveryPoints(bucket.store, D, ENV)).map(
    (p) => `${p.scope}@${p.version}`,
  );

const bucket = await fleet.bucket('cell-recovery', BASE);
const run = { ...everyCell, store: bucket.store, cells: bucket.store };
const NEGATIVE = ['n1', 'n2', 'n3', 'n4'];
try {
  await deploy({
    store: bucket.store,
    bundle: build('app.ts', 'app-v1.js', 'v1'),
    storage: build('storage-v1.ts', 'storage-v1.js'),
    deployment: D,
    environment: ENV,
    vars: {},
  });
  for (const [i, port] of ports.entries())
    await fleet.start({
      name: `rec-${i}`,
      port,
      bucket,
      deployment: D,
      environment: ENV,
      env: {
        INKIBRA_CELL_MIGRATION_PAUSE_WINDOW: '4',
        INKIBRA_CELL_MIGRATION_PAUSE_FAILURES: '2',
        INKIBRA_CELL_HEALTH_REPORT_S: '2',
      },
    });
  for (const key of ['a', 'b', 'c']) await add(key, 1, 10);
  for (const key of NEGATIVE)
    await add(key, 1, 3, (id) => (id === 2 ? -5 : id));
  for (const key of ['b', 'c', ...NEGATIVE]) await sleep(key);

  // ---- 1 ----------------------------------------------------------------------
  await release('v2');
  const awake = await read('a');
  const woken = await read('b');
  const taken = fleet.events('recovery-point');
  check(
    '1 a cell awake at the deploy and one woken after it are copied before they migrate; one that sleeps is not',
    awake.storage === 'account-v2' &&
      woken.storage === 'account-v2' &&
      same(await points(), ['account:a@account-v1', 'account:b@account-v1']),
    { awake, woken, points: await points() },
  );
  results.recovery_points = taken.map((e) => ({
    scope: e.scope,
    bytes: e.bytes,
    ms: e.ms,
  }));
  await add('a', 100, 5);
  await add('b', 100, 5);
  await sleep('b');

  // ---- 2 ----------------------------------------------------------------------
  const back = await rollback(bucket.store, D, ENV, {
    reason: 'the recovery drill',
  });
  await waitForNodes(bucket.store, D, ENV, back.n, {
    timeoutMs: 60_000,
    intervalMs: 300,
  });
  const toRestore = await pointsOfRollback(bucket.store, D, ENV);
  const restored = await restoreCells({
    store: bucket.store,
    deployment: D,
    environment: ENV,
    nodes: internal,
    requests: toRestore.map((point) => ({
      scope: point.scope,
      version: point.version,
    })),
  });
  const after = { a: await read('a'), b: await read('b'), c: await read('c') };
  check(
    '2 the rollback restores the cells the release migrated, and only those',
    same(restored.restored, ['account:a', 'account:b']) &&
      restored.failed.length === 0,
    restored,
  );
  check(
    '2 restored cells are as they were before the release (their writes under it are lost); the cell that slept keeps everything',
    Object.values(after).every(
      (cell) => cell.storage === 'account-v1' && same(cell.ids, range(1, 10)),
    ),
    after,
  );
  results.restore = {
    restored,
    events: fleet
      .events('storage-restored')
      .map((e) => ({ scope: e.scope, ok: e.ok, ms: e.ms })),
  };

  // ---- 2b: restoring a cell that is running, at the head -----------------------
  const checkpoint = await createCheckpoint({
    store: bucket.store,
    cells: bucket.store,
    deployment: D,
    environment: ENV,
    nodes: internal,
    only: [scope('a'), scope('c')],
  });
  await add('a', 200, 5);
  await add('c', 200, 5);
  const fromCheckpoint = await restoreCells({
    store: bucket.store,
    deployment: D,
    environment: ENV,
    nodes: internal,
    requests: [{ scope: scope('c'), checkpoint: checkpoint.id }],
  });
  const afterCheckpoint = { a: await read('a'), c: await read('c') };
  check(
    '2b a running cell goes back to its copy in a checkpoint; the cell beside it is untouched',
    same(fromCheckpoint.restored, ['account:c']) &&
      same(afterCheckpoint.c.ids, range(1, 10)) &&
      same(afterCheckpoint.a.ids, [...range(1, 10), ...range(200, 5)]),
    { fromCheckpoint, afterCheckpoint },
  );
  const fromPoint = await restoreCells({
    store: bucket.store,
    deployment: D,
    environment: ENV,
    nodes: internal,
    requests: [{ scope: scope('a'), version: 'account-v1' }],
  });
  const afterPoint = await read('a');
  const writable = await call('a', 'add', [300, 300, 'even']);
  check(
    '2b a running cell at the head goes back to its recovery point, and serves',
    same(fromPoint.restored, ['account:a']) &&
      afterPoint.storage === 'account-v1' &&
      same(afterPoint.ids, range(1, 10)) &&
      writable.ok,
    { fromPoint, afterPoint, writable },
  );
  results.restore_at_head = {
    events: fleet
      .events('storage-restored')
      .slice(-2)
      .map((e) => ({ scope: e.scope, from: e.from, ok: e.ok, ms: e.ms })),
  };

  // ---- 3 ----------------------------------------------------------------------
  for (const key of ['a', 'b', 'c']) await sleep(key).catch(() => {});
  await release('v2');
  const ran = await runMigrations(run);
  const census = (await storageStatus(bucket.store, D, ENV)).census;
  check(
    '3 `migrations run` brings every cell to the head',
    ran.cells === 7 &&
      ran.behind.length === 0 &&
      JSON.stringify(ran.at) ===
        JSON.stringify({ account: { 'account-v2': 7 } }),
    ran,
  );
  check(
    '3 the census then lists the head only',
    JSON.stringify(census.mayBeAt) === JSON.stringify({ 'account-v2': 7 }) &&
      census.moving === 0,
    census,
  );

  // ---- 4 ----------------------------------------------------------------------
  const retired = await retireVersion({
    ...run,
    type: 'account',
    version: 'account-v1',
  });
  const graph = (await current(bucket.store, D, ENV)).state.storage?.account;
  check(
    '4 the old version leaves the graph once no cell is at it',
    retired.left.length === 0 &&
      JSON.stringify(Object.keys(graph?.versions ?? {})) === '["account-v2"]' &&
      graph?.versions['account-v2']?.from.length === 0,
    { retired, graph },
  );

  // ---- 5 ----------------------------------------------------------------------
  await release('v3-broken');
  // One at a time, so what a node has seen fail is settled before the next cell asks.
  const wakeAll = async () => {
    const answers = [];
    for (const key of [...NEGATIVE, 'a', 'b', 'c'])
      answers.push(await wakeCell(internal, scope(key)));
    return answers;
  };
  const attempts = await wakeAll();
  await Bun.sleep(6000);
  const second = await wakeAll();
  const paused = fleet.events('migrations-paused');
  const failed = fleet
    .events('storage-refused')
    .filter((e) => e.code === 'MIGRATION_FAILED');
  const held = second.filter(
    (w) => !w.ok && (w.error.message ?? '').startsWith('PAUSED'),
  ).length;
  const pausedRun = await runMigrations(run);
  check(
    '5 after two failures a node starts no more migrations: the rest wait, untried',
    paused.length >= 1 &&
      failed.length <= 2 * NODES &&
      held >= 1 &&
      pausedRun.paused !== undefined,
    {
      paused: paused.map((e) => e.reason),
      failed: failed.length,
      held,
      attempts: attempts.map((w) => (w.ok ? 'ok' : w.error.code)),
      run: pausedRun.paused,
    },
  );
  await release('v3');
  const repaired = await runMigrations(run);
  check(
    '5 a release that repairs the migration starts them again',
    repaired.behind.length === 0 &&
      JSON.stringify(repaired.at) ===
        JSON.stringify({ account: { 'account-v3': 7 } }),
    repaired,
  );
  results.pause = {
    paused: paused.map((e) => ({ node: e.node, reason: e.reason })),
    failed_catch_ups: failed.length,
  };

  // ---- 6 ----------------------------------------------------------------------
  await runMigrations(run); // every cell asleep again
  const before = fleet.events('recovery-point').length;
  await pauseMigrations(bucket.store, D, ENV);
  await setEnvironment(bucket.store, D, ENV, { recoveryPoints: 'off' });
  await release('v4');
  const whilePaused = await wakeCell(internal, scope('c'));
  const heldRun = await runMigrations(run);
  await resumeMigrations(bucket.store, D, ENV);
  const state = await current(bucket.store, D, ENV);
  await waitForNodes(bucket.store, D, ENV, state.seq, {
    timeoutMs: 60_000,
    intervalMs: 300,
  });
  const resumed = await runMigrations(run);
  check(
    "6 paused, a release's migrations wait; resumed, they run",
    !whilePaused.ok &&
      (whilePaused.error.message ?? '').startsWith('PAUSED') &&
      heldRun.paused !== undefined &&
      resumed.behind.length === 0 &&
      JSON.stringify(resumed.at) ===
        JSON.stringify({ account: { 'account-v4': 7 } }),
    { whilePaused, heldRun, resumed },
  );
  check(
    '6 with recovery points off for the environment, none is taken',
    fleet.events('recovery-point').length === before,
    { before, after: fleet.events('recovery-point').length },
  );

  // ---- 7 ----------------------------------------------------------------------
  const kept = await points();
  const pruned = await pruneRecoveryPoints(bucket.store, D, ENV, {
    olderThanMs: 0,
  });
  check(
    '7 `recovery prune` removes the copies',
    kept.length > 0 &&
      pruned.removed === kept.length &&
      (await points()).length === 0,
    { kept, pruned },
  );
  results.final = {
    a: await read('a'),
    n1: await read('n1'),
    status: await storageStatus(bucket.store, D, ENV),
  };
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'recovery: all checks passed'
    : `recovery: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
