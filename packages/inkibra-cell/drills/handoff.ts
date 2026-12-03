// What a planned move costs the callers of a cell (docs/warm-handoff.md).
//
// Three nodes over one bucket. CELLS cells of MIB MiB each (data that does
// not compress) take a small write every 100 ms. One node is stopped with
// SIGTERM, as a drain or a runtime roll stops it: its cells move. Measured,
// for each cell that moved: the longest a write waited, what the old owner
// uploaded to close it, and what the new owner downloaded and uploaded to
// open it. Then, still written to: every cell is put to sleep twelve times
// (its chain of epochs must get a new base and not grow without end), a
// node is killed, and a node with an empty disk takes every cell from the
// bucket alone. Every acknowledged write must be there afterwards.
//
// usage: bun drills/handoff.ts [--dir DIR] [--out FILE]   env: CELLS (4), MIB (50)

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { deploy } from '../cli/release';
import { callCell, Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/handoff' },
    out: { type: 'string', default: '/tmp/inkibra-cell/handoff.json' },
  },
});
// MODE: `move` (the whole drill); `damage` (a peer's copy is damaged before
// the switch: its proof must fail and the cell be restored from the bucket);
// `kill` (the node is killed once its peers hold their copies: they must
// not be used).
const MODE = process.env.MODE ?? 'move';
const CELLS = Number(process.env.CELLS ?? 4);
const MIB = Number(process.env.MIB ?? 50);
const NODES = 3;
const BASE = 20900;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const fleet = new Fleet(values.dir as string);
/** Extra environment for every node, as `KEY=VALUE,KEY=VALUE` (NODE_ENV_EXTRA). */
const nodeEnv: Record<string, string> = Object.fromEntries(
  (process.env.NODE_ENV_EXTRA ?? '')
    .split(',')
    .filter((pair) => pair.includes('='))
    .map((pair) => pair.split('=', 2) as [string, string]),
);
if (MODE !== 'move') nodeEnv.CELLD_PREWARM_HOLD_MS = '4000';
const results: Record<string, unknown> = {
  started: new Date().toISOString(),
  cells: CELLS,
  mib: MIB,
};
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 600)}`}`,
  );
  if (!ok) failures.push(what);
}
const scope = (i: number) => `store:c${i}`;
/** Ends a mode that stops before the whole drill. */
class Finished extends Error {}

/** Bytes under a directory (MinIO keeps an object as a directory of parts). */
function bytesUnder(dir: string): number {
  let total = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(dir, entry);
    const stat = statSync(path);
    total += stat.isDirectory() ? bytesUnder(path) : stat.size;
  }
  return total;
}

/** What the bucket holds of a cell, by epoch and level. */
function held(bucketDir: string, cell: string): Record<string, number> {
  const out: Record<string, number> = {};
  const ltx = join(bucketDir, 'cells', cell, 'ltx');
  let epochs: string[];
  try {
    epochs = readdirSync(ltx);
  } catch {
    return out;
  }
  for (const epoch of epochs) {
    if (!epoch.startsWith('e')) continue;
    for (const level of readdirSync(join(ltx, epoch)))
      out[`${epoch}/${level}`] = bytesUnder(join(ltx, epoch, level));
  }
  return out;
}

/** A node's log lines for `event`, as fields. */
function logged(node: number, event: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  for (const ext of ['log', 'err']) {
    let text: string;
    try {
      text = readFileSync(join(fleet.dir, `hand-${node}.${ext}`), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.includes(`event="${event}"`)) continue;
      const fields: Record<string, string> = {};
      for (const match of line.matchAll(/(\w+)=("[^"]*"|\S+)/g))
        fields[match[1] as string] = (match[2] as string).replace(/^"|"$/g, '');
      out.push(fields);
    }
  }
  return out;
}

try {
  const bucket = await fleet.bucket('cell-handoff', BASE);
  const bucketDir = join(fleet.dir, 'minio-cell-handoff', 'cell-handoff');
  await deploy({
    store: bucket.store,
    bundle: fleet.build(
      'v1',
      false,
      join(ROOT, 'drills/fixtures/handoff-app.ts'),
    ),
    deployment: 'web',
    environment: 'pilot',
    vars: {},
  });
  for (let i = 0; i < NODES; i++)
    await fleet.start({
      name: `hand-${i}`,
      port: ports[i] as number,
      bucket,
      deployment: 'web',
      environment: 'pilot',
      env: nodeEnv,
    });

  // Fill each cell, 10 MiB a call.
  const filling = Date.now();
  await Promise.all(
    Array.from({ length: CELLS }, async (_, i) => {
      for (let done = 0; done < MIB; done += 10) {
        const filled = await callCell<number>(
          ports[i % NODES] as number,
          scope(i),
          'fill',
          [Math.min(10, MIB - done)],
        );
        if (!filled.ok)
          throw new Error(`fill ${scope(i)}: ${filled.code} ${filled.message}`);
      }
    }),
  );
  results.fillMs = Date.now() - filling;
  log(`filled ${CELLS} cells of ${MIB} MiB in ${results.fillMs} ms`);
  // A wake where the cell sleeps: no move. The cells are put to sleep;
  // each is then written to twice. The first
  // write wakes the cell on its own node, from its own file, in a new
  // epoch: what it waits beyond the second is what opening an epoch costs.
  await Bun.sleep(5000);
  for (let i = 0; i < CELLS; i++)
    for (const port of ports)
      await fetch(`http://127.0.0.1:${port + 1}/evict/${scope(i)}`, {
        method: 'POST',
      }).catch(() => null);
  await Bun.sleep(3000);
  const asleep = Object.fromEntries(
    Array.from({ length: CELLS }, (_, i) => [
      scope(i),
      held(bucketDir, scope(i)),
    ]),
  );
  const wakes: Record<string, unknown>[] = [];
  for (let i = 0; i < CELLS; i++) {
    const timed = async (id: number) => {
      const at = Date.now();
      const put = await callCell<number>(
        ports[i % NODES] as number,
        scope(i),
        'put',
        [id],
      );
      if (!put.ok) throw new Error(`wake ${scope(i)}: ${put.code}`);
      return Date.now() - at;
    };
    const firstMs = await timed(-1);
    const secondMs = await timed(-2);
    const grew: Record<string, number> = {};
    for (const [key, bytes] of Object.entries(held(bucketDir, scope(i)))) {
      const more = bytes - (asleep[scope(i)]?.[key] ?? 0);
      if (more !== 0) grew[key] = more;
    }
    wakes.push({ cell: scope(i), firstMs, secondMs, bucketGrewBy: grew });
  }
  results.wakes = wakes;
  for (const wake of wakes) log(`timings wake ${JSON.stringify(wake)}`);
  await Bun.sleep(5000);
  const before = Object.fromEntries(
    Array.from({ length: CELLS }, (_, i) => [
      scope(i),
      held(bucketDir, scope(i)),
    ]),
  );

  // Small writes to every cell, through the nodes that stay.
  let running = true;
  const acked: number[][] = Array.from({ length: CELLS }, () => []);
  const waits: { at: number; ms: number; ok: boolean; code?: string }[][] =
    Array.from({ length: CELLS }, () => []);
  const epoch = Date.now();
  // Calls also enter through the node that is about to stop, as a load
  // balancer's would until the node is taken out.
  let alive = [0, 1, 2];
  let paused = false;
  const writers = Array.from({ length: CELLS }, async (_, i) => {
    for (let id = 1; running; id++) {
      while (paused && running) await Bun.sleep(20);
      const at = Date.now();
      // One write, retried until it is acknowledged: what a caller waits.
      let attempts = 0;
      for (;;) {
        const put = await callCell<number>(
          ports[alive[(id + attempts) % alive.length] as number] as number,
          scope(i),
          'put',
          [id],
        );
        attempts++;
        if (put.ok) {
          acked[i]?.push(id);
          waits[i]?.push({ at: at - epoch, ms: Date.now() - at, ok: true });
          break;
        }
        if (!running || Date.now() - at > 120_000) {
          waits[i]?.push({
            at: at - epoch,
            ms: Date.now() - at,
            ok: false,
            code: put.code,
          });
          break;
        }
        await Bun.sleep(50);
      }
      await Bun.sleep(100);
    }
  });
  await Bun.sleep(5000);
  const quiet = waits.map((cell) => Math.max(...cell.map((w) => w.ms)));

  if (MODE !== 'move') {
    const victim = fleet.nodes[0]?.child;
    victim?.kill('SIGTERM');
    const copies = () => [1, 2].flatMap((node) => logged(node, 'prewarmed'));
    for (let t = 0; t < 100 && copies().length === 0; t++) await Bun.sleep(100);
    await Bun.sleep(300);
    const built = copies().map((copy) => copy.cell);
    check('peers built copies of the cells the node holds', built.length > 0);
    if (MODE === 'damage') {
      // One byte of each copy, in the middle of its second page.
      let damaged = 0;
      for (const node of [1, 2])
        for (const entry of readdirSync(join(fleet.dir, `hand-${node}-data`))) {
          if (!entry.startsWith('.warm-')) continue;
          const file = join(fleet.dir, `hand-${node}-data`, entry, 'db.sqlite');
          const bytes = readFileSync(file);
          bytes[6000] = (bytes[6000] ?? 0) ^ 0xff;
          writeFileSync(file, bytes);
          damaged++;
        }
      check('the drill damaged every copy', damaged === built.length, {
        damaged,
        built,
      });
      await victim?.exited;
      await Bun.sleep(10_000);
    } else {
      victim?.kill(9);
      await Bun.sleep(45_000);
    }
    running = false;
    await Promise.all(writers);
    const fallbacks = [1, 2].flatMap((node) =>
      logged(node, 'warm_handoff_fallback'),
    );
    const warm = [1, 2].flatMap((node) => logged(node, 'warm_handoff'));
    results.fallbacks = fallbacks;
    for (const fallback of fallbacks)
      log(
        `timings fallback ${JSON.stringify({ cell: fallback.cell, reason: fallback.reason })}`,
      );
    const reason = MODE === 'damage' ? 'checksum' : 'no final state';
    check(
      `no copy was served: any that was tried was refused (${reason}), and the cells were restored from the bucket`,
      warm.length === 0 &&
        fallbacks.every((fallback) => fallback.reason?.includes(reason)) &&
        // A damaged copy is on the node the cell is handed to; a killed
        // node's cells go to whichever node claims them first.
        (MODE === 'kill' ||
          built.every((cell) =>
            fallbacks.some((fallback) => fallback.cell === cell),
          )),
      { warm, fallbacks, built },
    );
    for (let i = 0; i < CELLS; i++) {
      let ids: number[] | undefined;
      for (let t = 0; t < 40 && ids === undefined; t++) {
        const read = await callCell<number[]>(
          ports[1] as number,
          scope(i),
          'ids',
          [],
        );
        if (read.ok) ids = read.value;
        else await Bun.sleep(500);
      }
      const have = new Set(ids ?? []);
      const lost = (acked[i] ?? []).filter((id) => !have.has(id));
      check(
        `${scope(i)}: all ${acked[i]?.length} acknowledged writes are there`,
        ids !== undefined && lost.length === 0,
        { lost: lost.slice(0, 10), read: ids?.length },
      );
    }
    check(
      'no write went unacknowledged',
      waits.every((cell) => cell.every((w) => w.ok)),
    );
    throw new Finished();
  }

  // The move.
  const stopAt = Date.now() - epoch;
  const stopping = Date.now();
  const stopped = fleet.nodes[0]?.child;
  stopped?.kill('SIGTERM');
  await stopped?.exited;
  results.drainMs = Date.now() - stopping;
  log(`hand-0 drained and exited in ${results.drainMs} ms`);
  await Bun.sleep(15_000);
  const movedBy = Date.now() - epoch;
  alive = [1, 2];

  const after = Object.fromEntries(
    Array.from({ length: CELLS }, (_, i) => [
      scope(i),
      held(bucketDir, scope(i)),
    ]),
  );
  const barriers = logged(0, 'eviction_durability_barrier');
  const restores = [1, 2].flatMap((node) =>
    logged(node, 'restore_plan').map((r) => ({ ...r, node: String(node) })),
  );
  const moved: Record<string, unknown>[] = [];
  for (let i = 0; i < CELLS; i++) {
    const cell = scope(i);
    const barrier = barriers.findLast((b) => b.cell === cell);
    if (barrier === undefined) continue;
    const restore = restores.findLast(
      (r) => (r as Record<string, string>).cell === cell,
    ) as Record<string, string> | undefined;
    const during = (waits[i] ?? []).filter(
      (w) => w.at >= stopAt - 200 && w.at < movedBy,
    );
    const uploaded: Record<string, number> = {};
    for (const [key, bytes] of Object.entries(after[cell] ?? {})) {
      const grew = bytes - (before[cell]?.[key] ?? 0);
      if (grew !== 0) uploaded[key] = grew;
    }
    moved.push({
      cell,
      longestWaitMs: Math.max(...during.map((w) => w.ms)),
      quietLongestMs: quiet[i],
      unacknowledged: during.filter((w) => !w.ok).length,
      close: { artifact: barrier.artifact, ms: Number(barrier.elapsed_ms) },
      open:
        restore === undefined
          ? null
          : {
              node: restore.node,
              bytes: Number(restore.bytes),
              objects: Number(restore.objects),
              levels: restore.levels,
              totalMs: Number(restore.total_us) / 1000,
              downloadMs: Number(restore.download_us) / 1000,
              applyMs: Number(restore.apply_us) / 1000,
              dbOpenMs: Number(restore.db_open_us) / 1000,
            },
      bucketGrewBy: uploaded,
    });
  }
  results.moved = moved;
  // Every cell's longest wait over the move, moved or not.
  results.longestOverMove = waits.map((cell) =>
    Math.max(
      0,
      ...cell
        .filter((w) => w.at >= stopAt - 200 && w.at < movedBy)
        .map((w) => w.ms),
    ),
  );
  log(
    `timings over the move ${JSON.stringify(results.longestOverMove)} (drain ${results.drainMs} ms)`,
  );
  for (const cell of moved) log(`timings ${JSON.stringify(cell)}`);
  check(
    'the stopped node held cells, and they moved',
    moved.length > 0,
    barriers,
  );
  // Warm handoff: the peers built their copies while the node still served,
  // and took each cell from its copy once it was proven to be the database
  // the node closed.
  const fallbacks = [1, 2].flatMap((node) =>
    logged(node, 'warm_handoff_fallback'),
  );
  results.prewarm = logged(0, 'prewarm')[0] ?? null;
  results.prewarmed = [1, 2].flatMap((node) => logged(node, 'prewarmed'));
  results.fallbacks = fallbacks;
  if (nodeEnv.CELLD_WARM_HANDOFF !== '0')
    check(
      'every cell the stopped node handed off was taken from the copy its peer had built',
      moved.length > 0 &&
        moved.every(
          (cell) =>
            (cell.open as { levels?: string } | null)?.levels === 'warm',
        ),
      { fallbacks, prewarm: results.prewarm },
    );

  // A chain does not grow without end. Every cell is put to sleep ROUNDS
  // times while it is written to, so each opens that many epochs: none
  // uploads the cell to open or to close, until the chain is due a new
  // base image (after 8 epochs, or once its changes reach half the cell).
  const ROUNDS = 12;
  let slept = 0;
  for (let round = 0; round < ROUNDS; round++) {
    // An owner puts a cell to sleep only between calls.
    paused = true;
    await Bun.sleep(300);
    for (let i = 0; i < CELLS; i++) {
      let ok = false;
      for (let attempt = 0; attempt < 20 && !ok; attempt++) {
        for (const node of alive) {
          const response = await fetch(
            `http://127.0.0.1:${(ports[node] as number) + 1}/evict/${scope(i)}`,
            { method: 'POST', signal: AbortSignal.timeout(30_000) },
          ).catch(() => null);
          ok ||= response?.ok === true;
          await response?.body?.cancel();
        }
        if (!ok) await Bun.sleep(250);
      }
      if (ok) slept++;
    }
    paused = false;
    await Bun.sleep(600);
  }
  results.slept = slept;
  await Bun.sleep(2000);
  const chains = Array.from({ length: CELLS }, (_, i) => {
    const has = held(bucketDir, scope(i));
    const epochs = [
      ...new Set(
        Object.keys(has).map((key) => Number(key.slice(1).split('/')[0])),
      ),
    ].sort((a, b) => a - b);
    // An epoch with an image: a whole-cell object at any level.
    const images = epochs.filter((e) =>
      Object.entries(has).some(
        ([key, bytes]) => key.startsWith(`e${e}/`) && bytes > MIB * 500_000,
      ),
    );
    return { cell: scope(i), epochs: epochs.length, images };
  });
  results.chains = chains;
  for (const chain of chains) log(`timings chain ${JSON.stringify(chain)}`);
  check(
    `${ROUNDS} more epochs for each cell: most upload no image, and each chain got a new base`,
    chains.every(
      (chain) =>
        chain.epochs >= ROUNDS &&
        chain.images.length >= 2 &&
        chain.images.length <= 2 + Math.ceil(chain.epochs / 4),
    ),
    chains,
  );

  // A node that holds cells is killed (SIGKILL): nothing is closed.
  const killAt = Date.now() - epoch;
  fleet.nodes[1]?.child?.kill(9);
  alive = [2];
  await Bun.sleep(45_000);
  results.afterKillLongestWaitMs = waits.map((cell) =>
    Math.max(...cell.filter((w) => w.at >= killAt - 200).map((w) => w.ms)),
  );
  log(`timings kill ${JSON.stringify(results.afterKillLongestWaitMs)}`);

  // A node that has never seen the cells takes them all: it has only the
  // bucket to build them from.
  await fleet.start({
    name: 'hand-3',
    port: BASE + 2 + NODES * 2,
    bucket,
    deployment: 'web',
    environment: 'pilot',
    env: nodeEnv,
  });
  ports.push(BASE + 2 + NODES * 2);
  alive = [2, 3];
  await Bun.sleep(3000);
  const last = fleet.nodes[2]?.child;
  last?.kill('SIGTERM');
  await last?.exited;
  alive = [3];
  await Bun.sleep(15_000);
  running = false;
  await Promise.all(writers);
  const cold = logged(3, 'restore_plan').map((r) => ({
    cell: r.cell,
    objects: Number(r.objects),
    bytes: Number(r.bytes),
    levels: r.levels,
  }));
  results.cold = cold;
  for (const restore of cold) log(`timings cold ${JSON.stringify(restore)}`);
  check(
    'a node with an empty disk restored every cell from the bucket, reading at most an image and half as much again',
    cold.length >= CELLS &&
      cold.every((restore) => restore.bytes < MIB * 1_048_576 * 1.7),
    cold,
  );

  // Every acknowledged write is there.
  for (let i = 0; i < CELLS; i++) {
    let ids: number[] | undefined;
    for (let t = 0; t < 40 && ids === undefined; t++) {
      const read = await callCell<number[]>(
        ports[3] as number,
        scope(i),
        'ids',
        [],
      );
      if (read.ok) ids = read.value;
      else await Bun.sleep(500);
    }
    const have = new Set(ids ?? []);
    const lost = (acked[i] ?? []).filter((id) => !have.has(id));
    check(
      `${scope(i)}: all ${acked[i]?.length} acknowledged writes are there`,
      ids !== undefined && lost.length === 0,
      { lost: lost.slice(0, 10), read: ids?.length },
    );
  }
  check(
    'no write went unacknowledged',
    waits.every((cell) => cell.every((w) => w.ok)),
    waits.flatMap((cell) => cell.filter((w) => !w.ok)).slice(0, 5),
  );
} catch (error) {
  if (!(error instanceof Finished))
    check(
      'the drill ran to its end',
      false,
      error instanceof Error
        ? `${error.message}\n${error.stack}`
        : String(error),
    );
} finally {
  results.failures = failures;
  results.pass = failures.length === 0;
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  log(
    failures.length === 0
      ? 'handoff: all checks passed'
      : `handoff: ${failures.length} failed`,
  );
  fleet.stop();
  process.exit(failures.length === 0 ? 0 : 1);
}
