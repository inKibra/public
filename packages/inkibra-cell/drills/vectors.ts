// sqlite-vec (vec0) in a Durable Object on Cell (docs/environments.md,
// "Vector search"), on three celld nodes over one bucket. A Worker's
// `library` object asks for sqlite-vec (`sqliteVec: true`) and holds vec0
// tables: one with a metadata and an auxiliary column, one keyed by text.
// Its KNN answers (rows and distances, exactly) must be the same through
// everything the node does to a cell's database:
//
//   1. The object creates its vec0 tables (its storage's `create`), takes
//      vectors and answers KNN queries through `ctx.storage.sql`. The
//      `plain` object, which did not ask, is refused a vec0 table by the
//      guard (FTS5 it may still make).
//   2. A storage migration (v1 -> v2, adding a vec0 table filled from
//      another) of a cell that slept through the release: a recovery point
//      is taken (its content digest reads the vec0 tables), and the
//      answers are the same after it.
//   3. A checkpoint, and an export: the copies, opened with sqlite-vec,
//      give the same answers.
//   4. A fork from the checkpoint: the forked cell, seeded through its
//      tables, gives the same answers.
//   5. A restore on another node: the node holding the cell is killed;
//      `cell restore` to the checkpoint, then to the v1 recovery point,
//      runs on another node, and the answers are the checkpoint's, then
//      v1's.
//
// usage: bun drills/vectors.ts [--dir DIR] [--out FILE]

import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createCheckpoint, exportCell } from '../cli/checkpoint';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { listRecoveryPoints, restoreCells } from '../cli/migrations';
import { deploy, waitForNodes } from '../cli/release';
import { sqliteVecLibrary } from '../cli/storage';
import { keys } from '../cli/store';
import { callCell, Fleet, log, ROOT, waitFor } from './fleet';
import { knn, shared } from './fixtures/vectors/queries';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/vectors' },
    out: { type: 'string', default: '/tmp/inkibra-cell/vectors.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const FLEET = 'dev';
const D = 'web';
const BASE = 22300;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const internal = ports.map((port) => `127.0.0.1:${port + 1}`);
const fixtures = join(ROOT, 'drills/fixtures/vectors');
const vec = sqliteVecLibrary();
if (vec === undefined)
  throw new Error(
    'libcellvec is not built (cargo build -p inkibra-cell-sqlite)',
  );

const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 900)}`}`,
  );
  if (!ok) failures.push(what);
}

function build(entry: string, out: string, version?: string): string {
  const file = join(fleet.dir, out);
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(fixtures, entry),
    '--target',
    'bun',
    '--outfile',
    file,
    ...(version === undefined
      ? []
      : ['--define', `__STORAGE__=${JSON.stringify(version)}`]),
  ]);
  if (built.exitCode !== 0)
    throw new Error(`bun build ${entry}: ${built.stderr}`);
  return file;
}

const scopeOf = (cell: string, env: string, key: string) =>
  `${cell}:${D}$${env}$${key}`;
type Knn = { version: string; answers: Record<string, unknown> };

/** A request to the object (`fetch`) through any live node: its JSON, or the failure. */
async function ask<T>(
  scope: string,
  path: string,
  within = 60_000,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const started = Date.now();
  let error = 'no answer';
  for (let attempt = 0; Date.now() - started < within; attempt++) {
    const port = live[attempt % live.length] as number;
    const answer = await callCell<{ status: number; body: string }>(
      port,
      scope,
      'fetch',
      [{ url: `http://object${path}`, method: 'GET', headers: [], body: null }],
    );
    if (answer.ok) {
      const text = Buffer.from(answer.value.body, 'base64').toString('utf8');
      if (answer.value.status === 200)
        return { ok: true, value: JSON.parse(text) as T };
      error = `${answer.value.status} ${text.slice(0, 300)}`;
    } else error = `${answer.code} ${answer.message ?? ''}`;
    await Bun.sleep(250);
  }
  return { ok: false, error };
}

async function answers(
  scope: string,
  within?: number,
): Promise<Knn & { error?: string }> {
  const got = await ask<Knn>(scope, '/knn', within);
  return got.ok
    ? got.value
    : { version: 'failed', answers: {}, error: got.error };
}

/** The same questions, of a copy of the cell's database (opened with sqlite-vec). */
function answersOf(bytes: Uint8Array, version: 'v1' | 'v2') {
  const copy = Database.deserialize(bytes);
  copy.loadExtension(vec as string, 'sqlite3_vec_init');
  try {
    return knn(
      (sql, ...bindings) =>
        copy.query(sql).all(...bindings) as Record<string, unknown>[],
      version,
    );
  } finally {
    copy.close();
  }
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

async function settled(change: { generation: number }) {
  const waited = await waitForGeneration(
    bucket.store,
    FLEET,
    change.generation,
    { timeoutMs: 30_000, intervalMs: 100 },
  );
  if (!waited.applied)
    throw new Error(`generation ${change.generation} did not reach every node`);
}

async function release(
  environment: { id: string; name: string },
  version: 'v1' | 'v2',
) {
  const deployed = await deploy({
    store: bucket.store,
    bundle: build('app.ts', `app-${version}.js`, version),
    storage: build(`storage-${version}.ts`, `storage-${version}.js`),
    deployment: D,
    environment: environment.id,
    name: environment.name,
    vars: {},
  });
  if (deployed.seq === null)
    throw new Error(`${version} was not deployed to ${environment.name}`);
  const nodes = await waitForNodes(
    bucket.store,
    D,
    environment.id,
    deployed.seq,
    {
      timeoutMs: 60_000,
      intervalMs: 300,
    },
  );
  if (!nodes.applied)
    throw new Error(`${environment.name}: the nodes did not apply ${version}`);
}

/** Puts the cell to sleep: the node that holds it evicts it. Returns that node's index. */
async function sleep(scope: string): Promise<number> {
  for (let attempt = 0; attempt < 40; attempt++) {
    for (const [i, port] of ports.entries()) {
      if (!live.includes(port)) continue;
      const response = await fetch(
        `http://127.0.0.1:${port + 1}/evict/${scope}`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(30_000),
        },
      ).catch(() => null);
      const ok = response?.ok === true;
      await response?.body?.cancel();
      if (ok) return i;
    }
    await Bun.sleep(250);
  }
  throw new Error(`no node evicted ${scope}`);
}

const bucket = await fleet.bucket('cell-vectors', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `v${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
  });
let live = [...ports];

try {
  const main = await createEnvironment(bucket.store, FLEET, D, 'main', {
    switches: { effects: 'on' },
  });
  await settled(main);
  await release(main.route, 'v1');
  const lib = scopeOf('library', main.route.id, 'books');
  const plain = scopeOf('plain', main.route.id, 'p');

  // ---- 1 ----------------------------------------------------------------------
  const seeded = await ask<{ seeded: number }>(lib, '/seed?from=1&count=60');
  const v1 = await answers(lib);
  check(
    '1 the object that asked for sqlite-vec makes vec0 tables, takes vectors and answers KNN',
    seeded.ok &&
      v1.version === 'v1' &&
      v1.answers.docs === 55 &&
      v1.answers.tags === 12 &&
      Array.isArray(v1.answers['docs-0']) &&
      (v1.answers['docs-0'] as unknown[]).length === 7 &&
      (v1.answers['docs-x-0'] as unknown[]).length === 5,
    { seeded, v1 },
  );
  const refused = await ask<{ vec0: string; fts5: string }>(plain, '/');
  check(
    '1 the object that did not ask is refused a vec0 table by the guard; FTS5 it may make',
    refused.ok &&
      /not authorized/i.test(refused.value.vec0) &&
      refused.value.fts5 === 'allowed',
    refused,
  );
  results.v1 = v1.answers;

  // ---- 2: a migration ----------------------------------------------------------
  await sleep(lib);
  await release(main.route, 'v2');
  const v2 = await answers(lib);
  const points = await listRecoveryPoints(bucket.store, D, main.route.id);
  const taken = fleet.events('recovery-point').filter((e) => e.scope === lib);
  check(
    '2 the migration ran, and a recovery point was taken before it',
    v2.version === 'v2' &&
      points.some((p) => p.scope === lib && p.version === 'library-v1') &&
      taken.length === 1,
    {
      v2: v2.version,
      points,
      taken,
      errors: fleet.events('recovery-point-error'),
    },
  );
  check(
    '2 after the migration the KNN answers are the same',
    same(shared(v2.answers), shared(v1.answers)),
    { before: v1.answers['docs-0'], after: v2.answers['docs-0'] },
  );
  check(
    "2 the migration's own vec0 table answers from the copied vectors",
    Array.isArray(v2.answers['recent-0']) &&
      (v2.answers['recent-0'] as unknown[]).length === 4,
    v2.answers['recent-0'],
  );
  results.migration = { point: taken[0]?.kind, recent: v2.answers['recent-0'] };

  // ---- 3: a checkpoint and an export ---------------------------------------------
  const checkpoint = await createCheckpoint({
    store: bucket.store,
    cells: bucket.store,
    deployment: D,
    environment: main.route.id,
    nodes: internal,
    keyPrefix: `${D}$${main.route.id}$`,
    only: [lib],
  });
  const copy = await bucket.store.get(
    `${keys.checkpoint(D, checkpoint.id)}/cells/${lib}.sqlite`,
  );
  const fromCheckpoint = copy === null ? null : answersOf(copy, 'v2');
  check(
    "3 the checkpoint's copy gives the same answers",
    fromCheckpoint !== null && same(fromCheckpoint, v2.answers),
    { missing: checkpoint.missing, first: fromCheckpoint?.['docs-0'] },
  );
  const exported = await exportCell(internal, lib);
  const fromExport = exported === null ? null : answersOf(exported.bytes, 'v2');
  check(
    '3 the export gives the same answers',
    fromExport !== null && same(fromExport, v2.answers),
    { source: exported?.source, first: fromExport?.['docs-0'] },
  );

  // ---- 4: a fork -------------------------------------------------------------------
  const pr = await createEnvironment(bucket.store, FLEET, D, 'pr-1', {
    fork: { environment: main.route.id, checkpoint: checkpoint.id },
  });
  await settled(pr);
  const forked = await answers(scopeOf('library', pr.route.id, 'books'));
  const seededFork = fleet
    .events('seeded')
    .filter((e) => e.scope === scopeOf('library', pr.route.id, 'books'));
  check(
    '4 the forked cell, seeded through its tables, gives the same answers',
    seededFork.length === 1 && same(forked.answers, v2.answers),
    {
      seededFork,
      forked: forked.answers['docs-0'] ?? forked,
      errors: fleet.events('storage-error'),
    },
  );

  // ---- 5: a restore on another node --------------------------------------------------
  // What the cell writes after the checkpoint is what the restore takes away.
  await ask(lib, '/seed?from=100&count=10');
  const moved = await answers(lib);
  check(
    '5 (the cell has written since the checkpoint)',
    !same(moved.answers, v2.answers),
    moved.answers.docs,
  );
  const holder = await sleep(lib);
  fleet.nodes[holder]?.child?.kill(9);
  live = ports.filter((_, i) => i !== holder);
  const toCheckpoint = await restoreCells({
    store: bucket.store,
    deployment: D,
    environment: main.route.id,
    nodes: live.map((port) => `127.0.0.1:${port + 1}`),
    requests: [{ scope: lib, checkpoint: checkpoint.id }],
  });
  const afterCheckpoint = await answers(lib);
  const restoredBy = fleet
    .events('storage-restored')
    .filter((e) => e.scope === lib && e.ok === true);
  check(
    "5 restored to the checkpoint on another node, the cell gives the checkpoint's answers",
    toCheckpoint.restored.includes(lib) &&
      restoredBy.length === 1 &&
      restoredBy[0]?.node !== holder &&
      same(afterCheckpoint.answers, v2.answers),
    {
      toCheckpoint,
      holder,
      restoredBy,
      first: afterCheckpoint.answers['docs-0'] ?? afterCheckpoint,
    },
  );
  const toPoint = await restoreCells({
    store: bucket.store,
    deployment: D,
    environment: main.route.id,
    nodes: live.map((port) => `127.0.0.1:${port + 1}`),
    requests: [{ scope: lib, version: 'library-v1' }],
  });
  await waitFor(
    'the restore to the recovery point is answered',
    async () => (await answers(lib, 5000)).version !== 'failed',
    30_000,
  ).catch(() => {});
  const afterPoint = await answers(lib);
  check(
    "5 restored to its recovery point (the pin's digest checked), the cell gives v1's answers",
    toPoint.restored.includes(lib) &&
      same(shared(afterPoint.answers), shared(v1.answers)),
    {
      toPoint,
      pins: fleet.events('restore-from-pin').filter((e) => e.scope === lib),
      first: afterPoint.answers['docs-0'] ?? afterPoint,
    },
  );
  results.restores = fleet
    .events('storage-restored')
    .filter((e) => e.scope === lib)
    .map((e) => ({
      node: e.node,
      from: e.from,
      ok: e.ok,
      error: e.error,
      ms: e.ms,
    }));
  results.killed = holder;
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'vectors: all checks passed'
    : `vectors: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
