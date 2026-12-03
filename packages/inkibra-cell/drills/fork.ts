// A preview as a lazy fork (docs/environments.md, "Lazy fork"), on three
// celld nodes over one bucket. `main` holds `account` cells on storage v1;
// `pr-9` is forked from a checkpoint of it:
//
//   1. A cell of the fork, on first use, is the checkpoint's copy of the
//      same cell: what `main` wrote after the checkpoint is not in it. A
//      cell the checkpoint does not hold starts empty.
//   2. The fork's writes stay in the fork; `main` is unchanged.
//   3. A release with a storage migration, deployed to the fork only, is
//      rehearsed on the copied data: a cell first used after the deploy is
//      seeded at the checkpoint's version and migrated before its code
//      runs. `main` stays on v1.
//   4. A copy that cannot be read fails the cell's start; it is never
//      taken for a cell the checkpoint does not hold. Once it can be read,
//      the cell starts with its data.
//   5. The seed is stored like any write: after the fork is stopped and
//      started, its cells have the copy, the fork's own writes and the
//      migrated schema.
//
// usage: bun drills/fork.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createCheckpoint } from '../cli/checkpoint';
import {
  createEnvironment,
  initFleet,
  startEnvironment,
  stopEnvironment,
  waitForGeneration,
} from '../cli/environments';
import { current } from '../cli/ledger';
import { deploy, waitForNodes } from '../cli/release';
import { keys } from '../cli/store';
import { callCell, type CallResult, Fleet, log, ROOT, waitFor } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/fork' },
    out: { type: 'string', default: '/tmp/inkibra-cell/fork.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const FLEET = 'dev';
const D = 'web';
const BASE = 20040;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const fixtures = join(ROOT, 'celld-node/__tests__/fixtures/migrations');

const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 700)}`}`,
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

type Entry = { id: number; amount: number; kind?: string | null };
type Read = { storage: string; columns: string[]; entries: Entry[] };
const scope = (id: string, key: string) => `account:${D}$${id}$${key}`;

async function call<T>(
  scopeName: string,
  method: string,
  args: unknown[],
  within = 60_000,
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

async function add(id: string, key: string, from: number, count: number) {
  for (let entry = from; entry < from + count; entry++) {
    const added = await call(scope(id, key), 'add', [
      entry,
      entry,
      entry % 2 === 0 ? 'even' : 'odd',
    ]);
    if (!added.ok)
      throw new Error(
        `add ${key}/${entry}: ${added.code} ${added.message ?? ''}`,
      );
  }
}

async function read(id: string, key: string, within?: number) {
  const answer = await call<Read>(scope(id, key), 'read', [], within);
  return answer.ok
    ? {
        storage: answer.value.storage,
        columns: answer.value.columns,
        ids: answer.value.entries.map((e) => e.id),
        kinds: answer.value.entries.map((e) => e.kind ?? null),
      }
    : {
        failed: answer.code,
        ids: [] as number[],
        storage: '',
        columns: [] as string[],
        kinds: [] as (string | null)[],
      };
}

const range = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => from + i);
const sameIds = (got: number[], want: number[]) =>
  JSON.stringify(got) === JSON.stringify(want);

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
  version: string,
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
    { timeoutMs: 60_000, intervalMs: 300 },
  );
  if (!nodes.applied)
    throw new Error(`${environment.name}: the nodes did not apply ${version}`);
  return deployed.release;
}

const bucket = await fleet.bucket('cell-fork', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `n${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
  });

try {
  const main = await createEnvironment(bucket.store, FLEET, D, 'main', {
    switches: { effects: 'on' },
  });
  await settled(main);
  await release(main.route, 'v1');
  await add(main.route.id, 'a', 1, 20);
  await add(main.route.id, 'b', 1, 10);
  await add(main.route.id, 'c', 1, 5);
  // The checkpoint: `main`'s cells only, each at its own durable moment.
  const checkpoint = await createCheckpoint({
    store: bucket.store,
    cells: bucket.store,
    deployment: D,
    environment: main.route.id,
    nodes: ports.map((port) => `127.0.0.1:${port + 1}`),
    keyPrefix: `${D}$${main.route.id}$`,
  });
  check(
    "the checkpoint holds main's three cells",
    Object.keys(checkpoint.cells).length === 3 &&
      checkpoint.missing.length === 0,
    { cells: Object.keys(checkpoint.cells), missing: checkpoint.missing },
  );
  await add(main.route.id, 'a', 100, 5);

  const pr = await createEnvironment(bucket.store, FLEET, D, 'pr-9', {
    fork: { environment: main.route.id, checkpoint: checkpoint.id },
  });
  await settled(pr);
  const forkState = await current(bucket.store, D, pr.route.id);
  check(
    "the fork begins on the checkpoint's release with effects off and alarms held",
    forkState.state.head === checkpoint.release &&
      forkState.state.config.environment?.effects === 'off' &&
      forkState.state.config.environment?.paused === true,
    forkState.state.config.environment,
  );

  // ---- 1: first use ---------------------------------------------------------
  const forkA = await read(pr.route.id, 'a');
  const never = await read(pr.route.id, 'never');
  check(
    "1 a forked cell is the checkpoint's copy, without what main wrote after it",
    forkA.storage === 'account-v1' && sameIds(forkA.ids, range(1, 20)),
    forkA,
  );
  check(
    '1 a cell the checkpoint does not hold starts empty',
    never.storage === 'account-v1' && never.ids.length === 0,
    never,
  );
  const seededA = fleet
    .events('seeded')
    .filter((e) => e.scope === scope(pr.route.id, 'a'));
  check(
    "1 it was seeded once, from main's cell",
    seededA.length === 1 &&
      seededA[0]?.from === scope(main.route.id, 'a') &&
      fleet
        .events('seeded')
        .every((e) => e.scope !== scope(pr.route.id, 'never')),
    seededA,
  );

  // ---- 2: the fork's writes stay in the fork ---------------------------------
  await add(pr.route.id, 'a', 200, 5);
  const mainA = await read(main.route.id, 'a');
  const forkA2 = await read(pr.route.id, 'a');
  check(
    "2 the fork's writes are in the fork only",
    sameIds(mainA.ids, [...range(1, 20), ...range(100, 5)]) &&
      sameIds(forkA2.ids, [...range(1, 20), ...range(200, 5)]),
    { mainA, forkA2 },
  );

  // ---- 4 (before 3, while `c` is untouched): a copy that cannot be read ------
  const copyKey = `${keys.checkpoint(D, checkpoint.id)}/cells/${scope(main.route.id, 'c')}.sqlite`;
  const copy = await bucket.store.get(copyKey);
  if (copy === null) throw new Error('the checkpoint has no copy of c');
  await bucket.store.put(copyKey, new Uint8Array([1, 2, 3]));
  const unreadable = await read(pr.route.id, 'c', 4000);
  check(
    '4 a copy that does not read fails the start: the cell is not taken for empty',
    'failed' in unreadable,
    unreadable,
  );
  await bucket.store.put(copyKey, copy);
  const readable = await read(pr.route.id, 'c');
  check(
    '4 once it reads, the cell starts with its data',
    sameIds(readable.ids, range(1, 5)),
    readable,
  );

  // ---- 3: a migration rehearsed on the copy ----------------------------------
  await release(pr.route, 'v2');
  const forkB = await read(pr.route.id, 'b');
  const mainB = await read(main.route.id, 'b');
  const caughtUp = fleet
    .events('storage-caught-up')
    .filter((e) => e.scope === scope(pr.route.id, 'b'));
  check(
    '3 a cell first used after the deploy is seeded at v1 and migrated before its code runs',
    forkB.storage === 'account-v2' &&
      forkB.columns.includes('kind') &&
      sameIds(forkB.ids, range(1, 10)) &&
      caughtUp.length === 1,
    { forkB, caughtUp },
  );
  const forkA3 = await read(pr.route.id, 'a');
  check(
    "3 a cell awake at the deploy is migrated too, with the fork's writes",
    forkA3.storage === 'account-v2' &&
      sameIds(forkA3.ids, [...range(1, 20), ...range(200, 5)]),
    forkA3,
  );
  check(
    '3 main is still on v1',
    mainB.storage === 'account-v1' &&
      !mainB.columns.includes('kind') &&
      sameIds(mainB.ids, range(1, 10)),
    mainB,
  );
  await waitFor(
    "the fork's housekeeping fills kind",
    async () =>
      (await read(pr.route.id, 'b')).kinds.every((kind) => kind !== null),
    30_000,
  ).catch(() => {});
  const filled = await read(pr.route.id, 'b');
  check(
    "3 the new version's housekeeping runs on the copy",
    filled.kinds.length === 10 &&
      filled.kinds.every(
        (kind, i) => kind === ((i + 1) % 2 === 0 ? 'even' : 'odd'),
      ),
    filled,
  );

  // ---- 5: the seed is stored like any write ----------------------------------
  const seededBefore = fleet.events('seeded').length;
  await settled(await stopEnvironment(bucket.store, FLEET, D, 'pr-9'));
  await waitFor(
    'the fork stopped on every node',
    () => fleet.events('environment-stopped').length >= NODES,
    90_000,
  );
  await settled(await startEnvironment(bucket.store, FLEET, D, 'pr-9'));
  const afterA = await read(pr.route.id, 'a');
  const afterB = await read(pr.route.id, 'b');
  check(
    "5 after a stop and start the cells have the copy, the fork's writes and the migrated schema",
    afterA.storage === 'account-v2' &&
      sameIds(afterA.ids, [...range(1, 20), ...range(200, 5)]) &&
      afterB.storage === 'account-v2' &&
      sameIds(afterB.ids, range(1, 10)),
    { afterA, afterB },
  );
  check(
    '5 nothing was seeded twice',
    fleet.events('seeded').length === seededBefore,
    { before: seededBefore, after: fleet.events('seeded').length },
  );
  results.seeded = fleet
    .events('seeded')
    .map((e) => ({ scope: e.scope, from: e.from, bytes: e.bytes, ms: e.ms }));
  results.checkpoint = {
    id: checkpoint.id,
    cells: Object.keys(checkpoint.cells).length,
  };
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'fork: all checks passed'
    : `fork: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
