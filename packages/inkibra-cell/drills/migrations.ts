// Cell storage end to end (docs/cell-migrations.md), on three celld nodes
// over one bucket. An `account` cell's storage moves through four versions
// while cells sleep, wake and are killed at different points:
//
//   1. A cell awake when a release lands is closed, migrated and reopened
//      on the new code; its housekeeping then fills the new column between
//      calls.
//   2. A cell asleep two versions behind wakes under a release that drops
//      the column the middle version's housekeeping reads: the housekeeping
//      is settled first, from the old version's artifact.
//   3. A cell put to sleep before its housekeeping finished settles it
//      before it migrates.
//   4. A migration that fails on real data is retried, then refused without
//      a restore; a later release with another migration repairs the cell.
//   5. A node killed during a migration in steps: the cell's next owner
//      finishes it.
//
// Every entry acknowledged on any version must be in its cell at the end,
// with what each migration and housekeeping task was to make of it.
//
// usage: bun drills/migrations.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { inspect } from '../cli/inspect';
import { deploy, storageStatus, waitForNodes } from '../cli/release';
import { callCell, type CallResult, Fleet, log, ROOT, waitFor } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/migrations' },
    out: { type: 'string', default: '/tmp/inkibra-cell/migrations.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const D = 'web';
const ENV = 'pilot';
const BASE = 19840;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const live = new Set(ports);
const fixtures = join(ROOT, 'celld-node/__tests__/fixtures/migrations');

type Version = 'v1' | 'v2' | 'v3' | 'v3-broken' | 'v4';
function build(entry: string, out: string, define?: Version): string {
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

type Entry = {
  id: number;
  amount: number;
  kind?: string | null;
  meta?: string | null;
  cents?: number | null;
};
type Read = { storage: string; columns: string[]; entries: Entry[] };
const scope = (key: string) => `account:${key}`;

/** A call through any live node, retried while the cell moves or migrates. */
async function call<T>(
  key: string,
  method: string,
  args: unknown[],
  within = 60_000,
): Promise<CallResult<T>> {
  const started = Date.now();
  let last: CallResult<T> = { ok: false, code: 'NONE' };
  for (let attempt = 0; Date.now() - started < within; attempt++) {
    const port = [...live][attempt % live.size] as number;
    last = await callCell<T>(port, scope(key), method, args);
    if (last.ok) return last;
    await Bun.sleep(200);
  }
  return last;
}

/** What was acknowledged, by cell: every entry must be there at the end. */
const acked = new Map<string, Map<number, { amount: number; kind: string }>>();
async function add(
  key: string,
  from: number,
  count: number,
  amount = (id: number) => id,
) {
  const mine =
    acked.get(key) ?? new Map<number, { amount: number; kind: string }>();
  acked.set(key, mine);
  for (let id = from; id < from + count; id++) {
    const kind = id % 2 === 0 ? 'even' : 'odd';
    const added = await call(key, 'add', [id, amount(id), kind]);
    if (!added.ok)
      throw new Error(`add ${key}/${id}: ${added.code} ${added.message ?? ''}`);
    mine.set(id, { amount: amount(id), kind });
  }
}

/** Puts a cell to sleep: its owner evicts it through celld's own `/evict`. */
async function sleep(key: string) {
  for (let attempt = 0; attempt < 20; attempt++) {
    for (const port of live) {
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

async function release(version: Version) {
  const deployed = await deploy({
    store: bucket.store,
    bundle: build('app.ts', `app-${version}.js`, version),
    storage: build(`storage-${version}.ts`, `storage-${version}.js`),
    deployment: D,
    environment: ENV,
    vars: {},
  });
  if (deployed.seq === null) throw new Error(`${version} was not deployed`);
  // Every node on the entry; awake cells are moved by the nodes themselves.
  const nodes = await waitForNodes(bucket.store, D, ENV, deployed.seq, {
    timeoutMs: 60_000,
    intervalMs: 300,
  });
  if (!nodes.applied)
    throw new Error(
      `${version}: the nodes did not apply entry ${deployed.seq}`,
    );
  log(`${version}: release ${deployed.release}, ledger entry ${deployed.seq}`);
  return deployed;
}

/** The entries of a cell against what was acknowledged, as its version should hold them. */
function verify(
  key: string,
  read: Read,
  expect: { storage: string; columns: string[]; kind: boolean; cents: boolean },
) {
  const mine = acked.get(key) ?? new Map();
  const problems: string[] = [];
  if (read.storage !== expect.storage)
    problems.push(`served by ${read.storage}, not ${expect.storage}`);
  if (JSON.stringify(read.columns) !== JSON.stringify(expect.columns))
    problems.push(
      `columns ${read.columns.join(',')}, not ${expect.columns.join(',')}`,
    );
  const byId = new Map(read.entries.map((e) => [e.id, e]));
  for (const [id, want] of mine) {
    const got = byId.get(id);
    if (got === undefined) problems.push(`entry ${id} is missing`);
    else if (got.amount !== want.amount)
      problems.push(`entry ${id}: amount ${got.amount}, not ${want.amount}`);
    else if (expect.kind && got.kind !== want.kind)
      problems.push(`entry ${id}: kind ${got.kind}, not ${want.kind}`);
    else if (expect.cents && got.cents !== want.amount * 100)
      problems.push(
        `entry ${id}: cents ${got.cents}, not ${want.amount * 100}`,
      );
  }
  if (byId.size !== mine.size)
    problems.push(`${byId.size} entries, ${mine.size} acknowledged`);
  return { entries: byId.size, problems: problems.slice(0, 5) };
}

const events = (kind: string, key?: string) =>
  fleet.events(kind).filter((e) => key === undefined || e.scope === scope(key));
const V3 = {
  storage: 'account-v3',
  columns: ['id', 'amount', 'kind'],
  kind: true,
  cents: false,
};

const bucket = await fleet.bucket('cell-migrations', BASE);
try {
  // v1, and cells with entries: `awake` stays in use; the others go to sleep.
  // No node yet, so nothing to wait for.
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
      name: `mig-${i}`,
      port,
      bucket,
      deployment: D,
      environment: ENV,
      env: {
        INKIBRA_CELL_STORAGE_STEP_ROWS: '5',
        INKIBRA_CELL_CATCH_UP_S: '120',
      },
    });
  log('nodes ready');
  for (const key of ['awake', 'asleep-v1', 'half-filled', 'negative'])
    await add(key, 1, 30);
  await add('negative', 31, 1, () => -5);
  await add('killed', 1, 400);
  for (const key of ['asleep-v1', 'half-filled', 'negative', 'killed'])
    await sleep(key);

  // 1. v2 lands while `awake` is in use.
  await release('v2');
  await add('awake', 31, 10);
  const filled = await waitFor(
    'awake: housekeeping filled kind',
    async () => {
      const read = await call<Read>('awake', 'read', []);
      return read.ok && read.value.entries.every((e) => e.kind !== null);
    },
    30_000,
  );
  const awake = await call<Read>('awake', 'read', []);
  if (!awake.ok) throw new Error(`read awake: ${awake.code}`);
  results.awake_when_v2_landed = {
    ...verify('awake', awake.value, {
      storage: 'account-v2',
      columns: ['id', 'amount', 'meta', 'kind'],
      kind: true,
      cents: false,
    }),
    housekeeping_filled_after_ms: filled,
    caught_up: events('storage-caught-up', 'awake').map((e) => e.outcome),
  };
  log(`1. awake: ${JSON.stringify(results.awake_when_v2_landed)}`);

  // 3 (set up). `half-filled` wakes on v2 and goes back to sleep at once: its fill has only begun.
  const woke = await call<Read>('half-filled', 'read', []);
  await sleep('half-filled');
  const unfilledAtSleep = woke.ok
    ? woke.value.entries.filter((e) => e.kind === null).length
    : -1;

  // 4. A release whose migration fails on a negative amount.
  await release('v3-broken');
  const refusedStarted = Date.now();
  // Each node that takes the cell tries three times, then refuses it until a release.
  await waitFor(
    'negative: refused until a release',
    async () => {
      await callCell<Read>(
        [...live][0] as number,
        scope('negative'),
        'read',
        [],
      );
      return events('storage-refused', 'negative').some(
        (e) => e.until_release === true,
      );
    },
    90_000,
  );
  const refusals = events('storage-refused', 'negative');
  const refusingNode = refusals.find((e) => e.until_release === true)
    ?.node as number;
  await Bun.sleep(500);
  const restoresBefore = fleet
    .events('restore')
    .filter(
      (e) => e.scope === scope('negative') && e.node === refusingNode,
    ).length;
  const fast = Date.now();
  const again = await fetch(
    `http://127.0.0.1:${(ports[refusingNode] as number) + 1}/do/${scope('negative')}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'read', args: [] }),
    },
  );
  const answer = `${again.status} ${(await again.text()).slice(0, 200)}`;
  const fastMs = Date.now() - fast;
  // The caller is told what is wrong, not "503".
  if (!answer.includes('"MIGRATION_REQUIRED"'))
    throw new Error(`a refused cell answered ${answer}`);
  await Bun.sleep(1500);
  // `cell inspect` says why the cell does not answer.
  const inspected = await inspect(
    [...live].map((port) => `127.0.0.1:${port + 1}`),
    scope('negative'),
  );
  if (
    !inspected.problems.some(
      (problem) =>
        problem.includes('could not be brought to the head') &&
        problem.includes('waits for a release'),
    )
  )
    throw new Error(
      `inspect of a refused cell did not say so: ${JSON.stringify(inspected.problems)}`,
    );
  results.failing_migration = {
    inspect: inspected.problems,
    answer,
    refused_after_ms: Date.now() - refusedStarted,
    refusals: refusals.map(
      (e) =>
        `mig-${e.node}: ${e.code}${e.until_release === true ? ' (until a release)' : ''}`,
    ),
    reason: refusals.at(-1)?.reason,
    then_refused_at_once_ms: fastMs,
    restores_on_that_node_while_refused:
      fleet
        .events('restore')
        .filter((e) => e.scope === scope('negative') && e.node === refusingNode)
        .length - restoresBefore,
    status: (await storageStatus(bucket.store, D, ENV)).census.refused,
  };
  log(
    `4. negative under the failing release: ${JSON.stringify(results.failing_migration)}`,
  );

  // 2. `asleep-v1` wakes two versions behind, under a head that drops `meta`.
  const behind = await call<Read>('asleep-v1', 'read', []);
  if (!behind.ok)
    throw new Error(`read asleep-v1: ${behind.code} ${behind.message ?? ''}`);
  results.asleep_two_versions_behind = {
    ...verify('asleep-v1', behind.value, V3),
    caught_up: events('storage-caught-up', 'asleep-v1').map((e) => e.outcome),
  };
  log(`2. asleep-v1: ${JSON.stringify(results.asleep_two_versions_behind)}`);

  // The repair: `account-v3` again, with a migration that works, in another artifact.
  await release('v3');
  const repaired = await call<Read>('negative', 'read', []);
  if (!repaired.ok)
    throw new Error(
      `read negative after the repair: ${repaired.code} ${repaired.message ?? ''}`,
    );
  results.repaired = {
    ...verify('negative', repaired.value, V3),
    caught_up: events('storage-caught-up', 'negative').map((e) => e.outcome),
  };
  log(`4. negative after the repair: ${JSON.stringify(results.repaired)}`);

  // 3. `half-filled` slept with its fill unfinished; it settles before `meta` goes.
  const half = await call<Read>('half-filled', 'read', []);
  if (!half.ok)
    throw new Error(`read half-filled: ${half.code} ${half.message ?? ''}`);
  results.slept_with_housekeeping_unfinished = {
    unfilled_when_it_slept: unfilledAtSleep,
    ...verify('half-filled', half.value, V3),
    caught_up: events('storage-caught-up', 'half-filled').map((e) => e.outcome),
  };
  log(
    `3. half-filled: ${JSON.stringify(results.slept_with_housekeeping_unfinished)}`,
  );

  // 5. v4's migration runs in steps; the node running it for `killed` is killed partway.
  await sleep('awake');
  await release('v4');
  const pending = call<Read>('killed', 'read', [], 120_000);
  await waitFor(
    'killed: its restore began',
    () =>
      fleet
        .events('restore')
        .some(
          (e) =>
            e.scope === scope('killed') &&
            (e.t_us as number) > Date.now() * 1000 - 20_000_000,
        ),
    20_000,
  );
  await Bun.sleep(1400);
  const owner = fleet
    .events('restore')
    .filter((e) => e.scope === scope('killed'))
    .at(-1)?.node as number;
  const ownerPort = ports[owner] as number;
  fleet.nodes[owner]?.child?.kill(9);
  live.delete(ownerPort);
  const killedAt = Date.now();
  log(`5. killed mig-${owner} during the migration of ${scope('killed')}`);
  const finished = await pending;
  if (!finished.ok)
    throw new Error(`read killed: ${finished.code} ${finished.message ?? ''}`);
  const catchUps = events('storage-caught-up', 'killed') as {
    node: number;
    outcome: { migrationSteps: number; from: string };
  }[];
  results.killed_mid_migration = {
    ...verify('killed', finished.value, {
      storage: 'account-v4',
      columns: ['id', 'amount', 'kind', 'cents'],
      kind: true,
      cents: true,
    }),
    killed_node: owner,
    finished_by_node: catchUps.at(-1)?.node,
    finished_after_ms: Date.now() - killedAt,
    // A whole run is 1 + ceil(400 / 5) + 1 steps; the successor ran only the rest.
    successor_migration_steps: catchUps.at(-1)?.outcome.migrationSteps,
  };
  log(`5. killed: ${JSON.stringify(results.killed_mid_migration)}`);

  // The environment's graph and the census.
  results.status = await storageStatus(bucket.store, D, ENV);

  const checks = [
    results.awake_when_v2_landed,
    results.asleep_two_versions_behind,
    results.repaired,
    results.slept_with_housekeeping_unfinished,
    results.killed_mid_migration,
  ] as { problems: string[] }[];
  const failing = results.failing_migration as {
    answer: string;
    reason?: string;
    then_refused_at_once_ms: number;
    restores_on_that_node_while_refused: number;
    status: unknown[];
  };
  const killed = results.killed_mid_migration as {
    killed_node: number;
    finished_by_node?: number;
  };
  results.pass =
    checks.every((c) => c.problems.length === 0) &&
    failing.answer.includes('"MIGRATION_REQUIRED"') &&
    (failing.reason ?? '').includes('negative amount') &&
    failing.restores_on_that_node_while_refused === 0 &&
    failing.status.length === 1 &&
    unfilledAtSleep > 0 &&
    killed.finished_by_node !== undefined &&
    killed.finished_by_node !== killed.killed_node;
} catch (error) {
  results.error =
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  log(`FAILED: ${results.error}`);
  results.pass = false;
} finally {
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  log(results.pass === true ? 'PASS' : 'FAIL');
  fleet.stop();
  process.exit(results.pass === true ? 0 : 1);
}
