// Paging a large cell in for a Bun executor (docs/paging.md), on three
// celld nodes over one bucket.
//
// A cell of MIB MiB (data that does not compress) is written to throughout.
// The paging threshold is lowered so that it pages, and the background fill
// slowed so that the drill can act while it runs:
//
//   1. The cell's owner is killed. The node that takes the cell pages it
//      in: it answers a read of one row with most of the file still holes,
//      in a filling process apart from the other cells.
//   2. That node is killed mid-fill. The next pages the cell in again.
//   3. A read of every byte, while the cell fills, is the whole cell (its
//      digest is the one taken where it was written). That read fetched
//      the rest: put to sleep, the cell wakes on its node from its kept
//      file, as an ordinary cell, fetching nothing.
//   4. A node joins and the last owner is killed: the cell is paged in
//      once more; put to sleep part-filled, it wakes paged again.
//   5. Left alone, its fill completes in the background, and it is an
//      ordinary cell from its next wake.
//
// Every acknowledged write must be in the cell at the end. PAGING=0 runs
// the same with paging off (the cell is restored whole each time), for the
// times to compare.
//
// usage: bun drills/paging.ts [--dir DIR] [--out FILE]   env: MIB (50), PAGING (1)

import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { inspect } from '../cli/inspect';
import { deploy } from '../cli/release';
import { callCell, type CallResult, Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/paging' },
    out: { type: 'string', default: '/tmp/inkibra-cell/paging.json' },
  },
});
const MIB = Number(process.env.MIB ?? 50);
const PAGING = process.env.PAGING !== '0';
const NODES = 3;
const BASE = 20960;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = {
  started: new Date().toISOString(),
  mib: MIB,
  paging: PAGING,
};
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 700)}`}`,
  );
  if (!ok) failures.push(what);
}
const BIG = 'store:big';
const SMALL = 'store:small';
let alive = [0, 1, 2];
/** What calls were refused with, before they were answered. */
const refusals: Record<string, number> = {};

/** A call through the nodes that are up, retried until it is answered. */
async function call<T>(
  scope: string,
  method: string,
  args: unknown[],
  within = 120_000,
): Promise<{ result: CallResult<T>; ms: number }> {
  const started = Date.now();
  let result: CallResult<T> = { ok: false, code: 'NONE' };
  for (let attempt = 0; Date.now() - started < within; attempt++) {
    result = await callCell<T>(
      ports[alive[attempt % alive.length] as number] as number,
      scope,
      method,
      args,
    );
    if (result.ok) break;
    refusals[result.code] = (refusals[result.code] ?? 0) + 1;
    await Bun.sleep(100);
  }
  return { result, ms: Date.now() - started };
}
/** A node's log lines for `event`, as fields. */
function logged(node: number, event: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  for (const ext of ['log', 'err']) {
    let text: string;
    try {
      text = readFileSync(join(fleet.dir, `page-${node}.${ext}`), 'utf8');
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
/** The node that runs `scope` now (its last `started`). */
function owner(scope: string): number {
  const started = fleet
    .events('started')
    .filter((event) => event.scope === scope)
    .sort((a, b) => Number(a.t_us) - Number(b.t_us))
    .at(-1);
  return Number(started?.node ?? -1);
}
const epochOf = (scope: string) =>
  Number(
    fleet
      .events('started')
      .filter((event) => event.scope === scope)
      .sort((a, b) => Number(a.t_us) - Number(b.t_us))
      .at(-1)?.epoch ?? 0,
  );
/** The share of the cell's local file that is on disk (a hole takes none). */
function onDisk(node: number, scope: string, epoch: number): number {
  try {
    const stat = statSync(
      join(
        fleet.dir,
        `page-${node}-data`,
        scope,
        'ltx',
        `e${epoch}`,
        'db.sqlite',
      ),
    );
    return stat.size === 0 ? 0 : (stat.blocks * 512) / stat.size;
  } catch {
    return -1;
  }
}
async function sleep(scope: string) {
  for (let attempt = 0; attempt < 40; attempt++) {
    for (const node of alive) {
      const response = await fetch(
        `http://127.0.0.1:${(ports[node] as number) + 1}/evict/${scope}`,
        { method: 'POST', signal: AbortSignal.timeout(30_000) },
      ).catch(() => null);
      const ok = response?.ok === true;
      await response?.body?.cancel();
      if (ok) return true;
    }
    await Bun.sleep(250);
  }
  return false;
}

try {
  const bucket = await fleet.bucket('cell-paging', BASE);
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
  const env = {
    CELLD_LTX_PAGED_MIN_MB: '1',
    CELLD_LTX_HYDRATE_MBPS: '2',
    INKIBRA_CELL_PAGING: PAGING ? '1' : '0',
    // Warm handoff is for planned moves; the drill's are kills.
    CELLD_WARM_HANDOFF: '0',
  };
  for (let i = 0; i < NODES; i++)
    await fleet.start({
      name: `page-${i}`,
      port: ports[i] as number,
      bucket,
      deployment: 'web',
      environment: 'pilot',
      env,
    });

  for (let done = 0; done < MIB; done += 10) {
    const filled = await call<number>(BIG, 'fill', [Math.min(10, MIB - done)]);
    if (!filled.result.ok) throw new Error(`fill: ${filled.result.code}`);
  }
  await call<number>(SMALL, 'put', [0]);
  log(`a cell of ${MIB} MiB, and a small one`);
  await Bun.sleep(4000);

  // What the cell holds, read where it was written: every byte of it.
  const source = await call<{ rows: number; bytes: number; digest: string }>(
    BIG,
    'scan',
    [],
  );
  if (!source.result.ok) throw new Error(`scan: ${source.result.code}`);
  const whole = source.result.value.digest;

  // Writes to both cells throughout, each retried until acknowledged.
  let running = true;
  let paused = false;
  const acked: Record<string, number[]> = { [BIG]: [], [SMALL]: [] };
  const waits: Record<string, { at: number; ms: number }[]> = {
    [BIG]: [],
    [SMALL]: [],
  };
  const writers = [BIG, SMALL].map(async (scope) => {
    for (let id = 1; running; id++) {
      while (paused && running) await Bun.sleep(20);
      const at = Date.now();
      const put = await call<number>(scope, 'put', [id]);
      if (put.result.ok) acked[scope]?.push(id);
      waits[scope]?.push({ at, ms: Date.now() - at });
      await Bun.sleep(200);
    }
  });
  await Bun.sleep(3000);

  /** Kills the big cell's owner and reads one row through the others. */
  async function takeover(step: string) {
    const from = owner(BIG);
    const killedAt = Date.now();
    fleet.nodes[from]?.child?.kill(9);
    alive = alive.filter((node) => node !== from);
    const read = await call<number>(BIG, 'row', [Math.ceil(MIB / 2)]);
    const to = owner(BIG);
    const epoch = epochOf(BIG);
    const share = onDisk(to, BIG, epoch);
    const plan = logged(to, 'restore_plan')
      .filter((entry) => entry.cell === BIG)
      .at(-1);
    const paged = fleet
      .events('paged')
      .filter((event) => event.scope === BIG && Number(event.epoch) === epoch);
    const outcome = {
      step,
      from,
      to,
      epoch,
      firstAnswerMs: read.ms,
      afterKillMs: Date.now() - killedAt,
      row: read.result.ok ? read.result.value : read.result,
      fileOnDisk: Math.round(share * 100) / 100,
      restore:
        plan === undefined
          ? null
          : {
              paged: plan.paged,
              objects: Number(plan.objects),
              bytes: Number(plan.bytes),
              totalMs: Number(plan.total_us) / 1000,
              downloadMs: Number(plan.download_us) / 1000,
              applyMs: Number(plan.apply_us) / 1000,
            },
    };
    log(`timings ${JSON.stringify(outcome)}`);
    check(
      `${step}: another node took the cell and answered a read of one row`,
      read.result.ok && read.result.value === 1_048_576 && to !== from,
      outcome,
    );
    if (PAGING) {
      check(
        `${step}: the cell was paged in, and answered with most of its file still holes`,
        plan?.paged === 'true' &&
          paged.length === 1 &&
          share >= 0 &&
          share < 0.5,
        { outcome, paged },
      );
      const filling = [
        ...new Bun.Glob('**/policy.jsonl').scanSync({
          cwd: fleet.nodes[to]?.run ?? '',
          absolute: true,
        }),
      ]
        .flatMap((file) => readFileSync(file, 'utf8').split('\n'))
        .filter(
          (line) => line.includes('"t":"filling"') && line.includes('big'),
        );
      check(
        `${step}: it runs in a filling process, apart from the other cells`,
        filling.length >= 1,
        filling.slice(-2),
      );
    }
    return outcome;
  }

  /** Every byte of the cell, read through whichever node runs it. */
  async function wholeCell(what: string) {
    const scan = await call<{ rows: number; bytes: number; digest: string }>(
      BIG,
      'scan',
      [],
    );
    check(
      what,
      scan.result.ok &&
        scan.result.value.rows === MIB &&
        scan.result.value.bytes === MIB * 1_048_576 &&
        scan.result.value.digest === whole,
      scan.result,
    );
  }
  /** Puts the big cell to sleep between writes, and reads one row. */
  async function sleepAndWake() {
    paused = true;
    await Bun.sleep(400);
    const slept = await sleep(BIG);
    paused = false;
    const woke = await call<number>(BIG, 'row', [1]);
    return slept && woke.result.ok && woke.result.value === 1_048_576;
  }
  const pagedAt = (epoch: number) =>
    fleet
      .events('paged')
      .filter((event) => event.scope === BIG && Number(event.epoch) === epoch)
      .length;

  // ---- 1: the owner is killed ---------------------------------------------------------------
  const first = await takeover('1');
  // `cell inspect`, asked of every node, the dead one too: where the cell
  // is, and that it is being paged in.
  if (PAGING) {
    const seen = await inspect(
      ports.map((port) => `127.0.0.1:${port + 1}`),
      BIG,
    );
    const at = seen.nodes.find((view) => view.running !== null);
    const open = (
      at?.replication as
        | { open?: { paged?: { pagesHere: number; pages: number } }[] }
        | undefined
    )?.open?.[0]?.paged;
    log(`inspect: ${seen.summary}`);
    check(
      '1 `cell inspect` says where the cell runs, that it is being paged in, what the bucket holds, and which node did not answer',
      seen.state === 'running' &&
        at?.node === `page-${first.to}` &&
        at.running?.epoch === first.epoch &&
        at.running.beingPagedIn === true &&
        open !== undefined &&
        open.pages > 0 &&
        (seen.store?.epochsInAll ?? 0) >= 2 &&
        seen.store?.epochs.some((epoch) => epoch.base) === true &&
        seen.unreachable.length === 1 &&
        seen.problems.some((problem) => problem.includes('did not answer')),
      { summary: seen.summary, problems: seen.problems, at, store: seen.store },
    );
  }
  // ---- 2: the node that took it is killed mid-fill -----------------------------------------
  const second = await takeover('2');
  results.takeovers = [first, second];

  if (PAGING) {
    // ---- 3: read whole while it fills; then it is an ordinary cell -----------------------
    const node = owner(BIG);
    const epoch = epochOf(BIG);
    await wholeCell(
      '3 a read of every byte, while the cell fills, is the whole cell',
    );
    const woke = await sleepAndWake();
    const next = epochOf(BIG);
    const closed = fleet
      .events('paged-closed')
      .filter((event) => event.scope === BIG && Number(event.epoch) === epoch)
      .at(-1);
    const fetchedAgain = logged(node, 'restore_plan').filter(
      (entry) => entry.cell === BIG && Number(entry.to) === next,
    );
    check(
      '3 filled by its own reads and put to sleep, the cell wakes on its node from its kept file: not paged, nothing fetched',
      woke &&
        next > epoch &&
        owner(BIG) === node &&
        closed?.filled === true &&
        pagedAt(next) === 0 &&
        fetchedAgain.length === 0,
      { woke, epoch, next, closed, paged: pagedAt(next), fetchedAgain },
    );

    // ---- 4: a node that rejoined takes it; put to sleep part-filled ----------------------
    // On this node the page service refuses the first request for every third page, as when
    // the bucket cannot be read: the read fails, the caller is told to try
    // again, and the page arrives when it is asked for again.
    const before = refusals.UNAVAILABLE ?? 0;
    await fleet.start({
      name: 'page-3',
      port: BASE + 2 + NODES * 2,
      bucket,
      deployment: 'web',
      environment: 'pilot',
      env: { ...env, INKIBRA_CELL_PAGE_FAIL_EVERY: '3' },
    });
    ports.push(BASE + 2 + NODES * 2);
    alive.push(3);
    await Bun.sleep(3000);
    const third = await takeover('4');
    (results.takeovers as unknown[]).push(third);
    const last = owner(BIG);
    const partly = epochOf(BIG);
    const again = await sleepAndWake();
    const resumed = epochOf(BIG);
    check(
      '4 put to sleep part-filled, the cell wakes on its node paged again, and answers',
      again &&
        resumed > partly &&
        owner(BIG) === last &&
        pagedAt(resumed) === 1,
      { again, partly, resumed, paged: pagedAt(resumed) },
    );

    // ---- 5: left alone, the fill completes behind the writes ------------------------------
    let filled = false;
    for (let t = 0; t < 240 && !filled; t++) {
      filled = logged(last, 'paged_hydrated').some(
        (entry) => entry.cell === BIG && Number(entry.epoch) === resumed,
      );
      if (!filled) await Bun.sleep(500);
    }
    results.fill =
      logged(last, 'paged_hydrated')
        .filter((entry) => entry.cell === BIG)
        .at(-1) ?? null;
    check(
      '5 the fill completes in the background, while the cell is written to',
      filled,
      results.fill,
    );
    const ordinary = await sleepAndWake();
    const final = epochOf(BIG);
    check(
      '5 and the cell is then an ordinary cell: put to sleep, it wakes from its kept file, not paged',
      ordinary &&
        final > resumed &&
        owner(BIG) === last &&
        pagedAt(final) === 0,
      { ordinary, resumed, final, paged: pagedAt(final) },
    );
    await wholeCell('5 every byte of it is there');
    results.refusals = refusals;
    check(
      '5 pages the node could not fetch failed their calls as UNAVAILABLE, and the calls succeeded when tried again',
      (refusals.UNAVAILABLE ?? 0) > before,
      refusals,
    );
    results.pageService = fleet
      .events('paged-closed')
      .filter((event) => event.scope === BIG)
      .map((event) => ({
        epoch: event.epoch,
        asked: event.asked,
        fetched: event.fetched,
        filled: event.filled,
      }));
  } else {
    await wholeCell('3 a read of every byte is the whole cell');
  }

  running = false;
  await Promise.all(writers);
  // `cell inspect` of a cell that rests, and of one that does not exist.
  {
    const nodes = alive.map(
      (node) => `127.0.0.1:${(ports[node] as number) + 1}`,
    );
    const slept = await sleep(SMALL);
    const resting = await inspect(nodes, SMALL);
    const nothing = await inspect(nodes, 'store:never-made');
    log(`inspect: ${resting.summary}`);
    check(
      '`cell inspect` of a resting cell says no node runs it and what the bucket holds; of a cell that was never made, that there is nothing',
      slept &&
        resting.state === 'resting' &&
        (resting.store?.epochsInAll ?? 0) >= 1 &&
        resting.nodes.every((view) => view.running === null) &&
        nothing.state === 'unknown',
      {
        resting: resting.summary,
        store: resting.store,
        nothing: nothing.summary,
      },
    );
  }
  // Every acknowledged write is there.
  for (const scope of [BIG, SMALL]) {
    const read = await call<number[]>(scope, 'ids', []);
    const have = new Set(read.result.ok ? read.result.value : []);
    const lost = (acked[scope] ?? []).filter((id) => !have.has(id));
    check(
      `${scope}: all ${acked[scope]?.length} acknowledged writes are there`,
      read.result.ok && lost.length === 0,
      { lost: lost.slice(0, 10) },
    );
    results[`${scope} longest write`] = Math.max(
      ...(waits[scope] ?? []).map((w) => w.ms),
    );
  }
} catch (error) {
  check(
    'the drill ran to its end',
    false,
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error),
  );
} finally {
  results.failures = failures;
  results.pass = failures.length === 0;
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  log(
    failures.length === 0
      ? 'paging: all checks passed'
      : `paging: ${failures.length} failed`,
  );
  fleet.stop();
  process.exit(failures.length === 0 ? 0 : 1);
}
