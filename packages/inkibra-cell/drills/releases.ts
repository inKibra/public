// Releases end to end, on three celld nodes over one bucket.
//
// The nodes are given no bundle and no manifest: each follows the
// environment's state (`INKIBRA_CELL_RELEASES`, `cli/ledger.ts`) and runs its
// head, fetching bundles by content address. Under steady traffic over 40
// counter cells this deploys and rolls back releases with `bunx cell`'s own
// functions:
//
//   1. r1 (v1): the environment's first release.
//   2. r2 (v2): a deploy makes it the head; each node moves its cells to it
//      a few at a time (`INKIBRA_CELL_SWITCH_CONCURRENCY`).
//   3. a policy-only change (a namespace limit from the deploy-time
//      environment): the bundle is reused, only a manifest is written.
//   4. r4 (v3, broken): rolled back; a second rollback decided against the
//      same release changes nothing.
//   5. the ledger: its chain verifies, and every node has applied its
//      newest entry.
//   6. per-namespace limits applied live: cellsPerProcess, memoryMiB
//      (`bunx cell namespace set`), each placement fresh after every cell
//      is evicted through celld's own `/evict`.
//
// Every acknowledged hit is then read back from its cell: none may be
// missing, whatever release wrote it and however often the cell moved.
//
// usage: bun drills/releases.ts --dir DIR --out FILE [--celld PATH] [--minio PATH] [--bun PATH]

import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  readdirSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setNamespaceLimits } from '../cli/live';
import { current, verify } from '../cli/ledger';
import {
  deploy,
  healthReports,
  rollback,
  status,
  waitForNodes,
} from '../cli/release';
import { bucketStore } from '../cli/store';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/releases' },
    out: { type: 'string', default: '/tmp/inkibra-cell/releases.json' },
    celld: { type: 'string' },
    minio: { type: 'string', default: '/tmp/s9cell/bin/minio' },
    bun: { type: 'string', default: process.execPath },
    'port-base': { type: 'string', default: '19730' },
  },
});
const ROOT = resolve(import.meta.dir, '..');
const REPO = resolve(ROOT, '../..');
const CELLD = values.celld ?? join(ROOT, 'target/lab/celld');
const DIR = values.dir as string;
const BASE = Number(values['port-base']);
const MINIO_PORT = BASE;
const ENDPOINT = `http://127.0.0.1:${MINIO_PORT}`;
const BUCKET = 'cell-pilot-releases';
const KEY = 'releasesadmin';
const SECRET = 'releasessecret';
const D = 'web';
const ENV = 'pilot';
const NODES = 3;
const CELLS = 40;

rmSync(DIR, { recursive: true, force: true });
mkdirSync(DIR, { recursive: true });
const children: Bun.Subprocess[] = [];
const cleanup = () => {
  for (const child of children) child.kill(9);
};
process.on('exit', cleanup);
const log = (line: string) =>
  console.log(`${new Date().toISOString().slice(11, 23)} ${line}`);
const results: Record<string, unknown> = { started: new Date().toISOString() };

// --- the bucket ------------------------------------------------------------
const minio = Bun.spawn(
  [
    values.minio as string,
    'server',
    join(DIR, 'minio'),
    '--address',
    `127.0.0.1:${MINIO_PORT}`,
    '--console-address',
    `127.0.0.1:${MINIO_PORT + 1}`,
  ],
  {
    env: { ...process.env, MINIO_ROOT_USER: KEY, MINIO_ROOT_PASSWORD: SECRET },
    stdout: Bun.file(join(DIR, 'minio.log')),
    stderr: 'inherit',
  },
);
children.push(minio);
for (let i = 0; i < 100; i++) {
  if (
    (await fetch(`${ENDPOINT}/minio/health/live`).catch(() => null))?.ok ===
    true
  )
    break;
  await Bun.sleep(100);
}
// MinIO answers 503 for a moment after it is live.
for (let attempt = 0; ; attempt++) {
  const made = Bun.spawnSync([
    'curl',
    '-s',
    '-o',
    '/dev/null',
    '-w',
    '%{http_code}',
    '--aws-sigv4',
    'aws:amz:us-east-1:s3',
    '--user',
    `${KEY}:${SECRET}`,
    '-X',
    'PUT',
    `${ENDPOINT}/${BUCKET}`,
  ]);
  if (made.stdout.toString() === '200') break;
  if (attempt > 50) throw new Error(`create bucket: ${made.stdout}`);
  await Bun.sleep(200);
}
const aws = {
  AWS_ACCESS_KEY_ID: KEY,
  AWS_SECRET_ACCESS_KEY: SECRET,
  AWS_REGION: 'us-east-1',
};
const store = bucketStore({
  endpoint: ENDPOINT,
  bucket: BUCKET,
  region: 'us-east-1',
  accessKeyId: KEY,
  secretAccessKey: SECRET,
});

// celld's node starts from a deployment in its bucket (it names no cell class: those are the releases').
const esbuild = readdirSync(join(REPO, 'node_modules/.bun')).find((n) =>
  n.startsWith('@esbuild+linux-x64'),
);
const placeholder = Bun.spawnSync(
  [
    CELLD,
    'deploy',
    join(ROOT, 'celld-node/app'),
    '--bucket',
    `s3://${BUCKET}`,
    '--endpoint',
    ENDPOINT,
  ],
  {
    env: {
      ...process.env,
      ...aws,
      CELLD_ESBUILD: join(
        REPO,
        'node_modules/.bun',
        esbuild ?? '',
        'node_modules/@esbuild/linux-x64/bin/esbuild',
      ),
    },
  },
);
if (placeholder.exitCode !== 0)
  throw new Error(`celld deploy: ${placeholder.stderr}`);

// --- the bundles -------------------------------------------------------------
function build(release: string, broken = false): string {
  const out = join(DIR, `bundle-${release}${broken ? '-broken' : ''}.js`);
  const built = Bun.spawnSync([
    values.bun as string,
    'build',
    join(ROOT, 'celld-node/__tests__/fixtures/release-app.ts'),
    '--target',
    'bun',
    '--outfile',
    out,
    '--define',
    `__RELEASE__=${JSON.stringify(release)}`,
    '--define',
    `__BROKEN__=${broken}`,
  ]);
  if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
  return out;
}

// --- the nodes ---------------------------------------------------------------
const nodePort = (i: number) => BASE + 10 + i * 2;
const nodeEnv = (i: number) => ({
  ...process.env,
  ...aws,
  CELLD_NODE: `rel-${i}`,
  CELLD_WATCH: join(DIR, `node-${i}-data`),
  CELLD_MAX_RSS_MB: '0',
  CELLD_TTL_MS: '10000',
  CELLD_DURABILITY: 'bucket',
  INKIBRA_CELL_BUN: values.bun as string,
  INKIBRA_CELL_APP_DIR: ROOT,
  INKIBRA_CELL_BUNDLE_DIR: join(DIR, 'unused-bundle-dir'),
  INKIBRA_CELL_RUN_DIR: join(DIR, `node-${i}-run`),
  INKIBRA_CELL_CELLS_PER_EXECUTOR: '20',
  INKIBRA_CELL_RELEASES: `s3://${BUCKET}/deployments/${D}`,
  INKIBRA_CELL_RELEASES_ENDPOINT: ENDPOINT,
  INKIBRA_CELL_ENVIRONMENT: ENV,
  INKIBRA_CELL_STATE_POLL_MS: '500',
});
const nodes: (Bun.Subprocess | null)[] = [];
async function startNode(i: number) {
  mkdirSync(join(DIR, `node-${i}-data`), { recursive: true });
  mkdirSync(join(DIR, 'unused-bundle-dir'), { recursive: true });
  const run = join(DIR, `node-${i}-run`);
  rmSync(join(run, 'ready.json'), { force: true });
  const child = Bun.spawn(
    [
      'unshare',
      '--user',
      '--map-root-user',
      '--mount',
      CELLD,
      '--bucket',
      `s3://${BUCKET}`,
      '--endpoint',
      ENDPOINT,
      '--listen',
      `127.0.0.1:${nodePort(i)}`,
      '--internal-listen',
      `127.0.0.1:${nodePort(i) + 1}`,
      '--advertise',
      `127.0.0.1:${nodePort(i) + 1}`,
    ],
    {
      env: nodeEnv(i),
      stdout: Bun.file(join(DIR, `node-${i}.log`)),
      stderr: Bun.file(join(DIR, `node-${i}.err`)),
    },
  );
  children.push(child);
  nodes[i] = child;
  for (let t = 0; t < 600; t++) {
    if (
      existsSync(join(run, 'ready.json')) &&
      (await fetch(`http://127.0.0.1:${nodePort(i)}/state`).catch(
        () => null,
      )) !== null
    )
      return;
    if (child.exitCode !== null)
      throw new Error(
        `node ${i} exited (${child.exitCode}); see ${DIR}/node-${i}.err`,
      );
    await Bun.sleep(100);
  }
  throw new Error(`node ${i} not ready`);
}

// --- traffic -----------------------------------------------------------------
type Answer = {
  at: number;
  cell: number;
  id: number;
  release: string | null;
  error: string | null;
};
const answers: Answer[] = [];
const acked = new Map<number, number>(); // id -> cell
let nextId = 1;
let running = true;
async function call(
  cell: number,
  method: string,
  args: unknown[],
): Promise<
  | { ok: true; value: { release: string; ids?: number[] } }
  | { ok: false; code: string }
> {
  const node = Math.floor(Math.random() * NODES);
  try {
    // The node's internal port takes `/do/<scope>`, as the fault harnesses call it.
    const response = await fetch(
      `http://127.0.0.1:${nodePort(node) + 1}/do/counter:c${cell}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, args }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    const text = await response.text();
    let reply: {
      ok: boolean;
      invoked?: { value: { release: string; ids?: number[] } };
      error?: { code: string };
    };
    try {
      reply = JSON.parse(text);
    } catch {
      return { ok: false, code: `HTTP_${response.status}` };
    }
    return reply.ok && reply.invoked !== undefined
      ? { ok: true, value: reply.invoked.value }
      : { ok: false, code: reply.error?.code ?? 'UNKNOWN' };
  } catch {
    return { ok: false, code: 'CLIENT' };
  }
}
async function worker() {
  while (running) {
    const cell = Math.floor(Math.random() * CELLS);
    const id = nextId++;
    // Retry an id until it is acknowledged (idempotent), or give it up after a while.
    for (let attempt = 0; attempt < 20 && running; attempt++) {
      const result = await call(cell, 'hit', [id]);
      answers.push({
        at: Date.now(),
        cell,
        id,
        release: result.ok ? result.value.release : null,
        error: result.ok ? null : result.code,
      });
      if (result.ok) {
        acked.set(id, cell);
        break;
      }
      await Bun.sleep(100);
    }
    await Bun.sleep(20);
  }
}
/** The share of each release among answers in the last `ms`, and the errors. */
function recent(ms: number) {
  const since = Date.now() - ms;
  const window = answers.filter((a) => a.at >= since);
  const releases: Record<string, number> = {};
  const errors: Record<string, number> = {};
  for (const a of window) {
    if (a.release !== null)
      releases[a.release] = (releases[a.release] ?? 0) + 1;
    if (a.error !== null) errors[a.error] = (errors[a.error] ?? 0) + 1;
  }
  const cells: Record<string, Set<number>> = {};
  for (const a of window)
    if (a.release !== null) (cells[a.release] ??= new Set()).add(a.cell);
  return {
    answers: window.length,
    releases,
    errors,
    cellsByRelease: Object.fromEntries(
      Object.entries(cells).map(([r, s]) => [r, s.size]),
    ),
  };
}

/** After a deploy: sample which release answers until every node has applied the entry and moved its cells. */
async function switchOver(
  label: string,
  seq: number,
  release: string,
  version: string,
  timeoutMs = 120_000,
) {
  const timeline: unknown[] = [];
  const started = Date.now();
  let nodesDone: Awaited<ReturnType<typeof waitForNodes>> | null = null;
  const waiting = waitForNodes(store, D, ENV, seq, {
    switched: release,
    timeoutMs,
    intervalMs: 500,
  }).then((done) => {
    nodesDone = done;
  });
  // Answers come from the old release only until the last cell has moved.
  let allNewAfterMs: number | null = null;
  while (Date.now() - started < timeoutMs) {
    await Bun.sleep(1000);
    const sample = {
      t_s: Math.round((Date.now() - started) / 100) / 10,
      ...recent(1000),
    };
    timeline.push(sample);
    log(`${label}: ${JSON.stringify(sample)}`);
    const releases = Object.keys(sample.releases);
    if (
      allNewAfterMs === null &&
      releases.length === 1 &&
      releases[0] === version
    )
      allNewAfterMs = Date.now() - started;
    if (nodesDone !== null && allNewAfterMs !== null) break;
  }
  await waiting;
  return {
    timeline,
    all_answers_new_after_ms: allNewAfterMs,
    nodes: nodesDone,
    ms: Date.now() - started,
  };
}

async function waitFor(what: string, check: () => boolean, ms = 30_000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error(`timed out: ${what}`);
    await Bun.sleep(250);
  }
  return Date.now() - started;
}

function events(name: string) {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < NODES; i++) {
    const file = join(DIR, `node-${i}-run/events.jsonl`);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes(`"t":"${name}"`)) continue;
      out.push({ node: i, ...JSON.parse(line) });
    }
  }
  return out;
}

try {
  // 1. The first release.
  const r1 = await deploy({
    store,
    bundle: build('v1'),
    deployment: D,
    environment: ENV,
    vars: {},
  });
  log(`r1 ${r1.release}: ledger entry ${r1.seq}`);
  for (let i = 0; i < NODES; i++) await startNode(i);
  log('nodes ready');
  const workers = Array.from({ length: 16 }, () => worker());
  await Bun.sleep(8000);
  results.steady_v1 = recent(6000);

  // 2. v2 becomes the head; cells move a few at a time on each node.
  const r2 = await deploy({
    store,
    bundle: build('v2'),
    deployment: D,
    environment: ENV,
    vars: {},
  });
  if (r2.seq === null) throw new Error('r2 was not deployed');
  results.deploy_v2 = {
    release: r2.release,
    seq: r2.seq,
    previous: r2.previous,
    ...(await switchOver('v2', r2.seq, r2.release, 'v2')),
  };

  // 3. A policy-only change: the same bundle, a new manifest.
  const r3 = await deploy({
    store,
    bundle: build('v2'),
    deployment: D,
    environment: ENV,
    vars: { COUNTERS_CELLS_PER_PROCESS: '10' },
  });
  if (r3.seq === null) throw new Error('r3 was not deployed');
  const policyNodes = await waitForNodes(store, D, ENV, r3.seq, {
    switched: r3.release,
    timeoutMs: 120_000,
    intervalMs: 500,
  });
  results.policy_only = {
    release: r3.release,
    bundleUploaded: r3.bundle.uploaded,
    sameBundle: r3.bundle.sha256 === r2.bundle.sha256,
    changed: r3.changed,
    nodes: policyNodes,
    after: recent(2000),
  };

  // 4. A broken release, rolled back.
  const r4 = await deploy({
    store,
    bundle: build('v3', true),
    deployment: D,
    environment: ENV,
    vars: { COUNTERS_CELLS_PER_PROCESS: '10' },
  });
  await waitFor(
    'v3 failing',
    () => answers.some((a) => a.error === 'APPLICATION'),
    60_000,
  );
  await Bun.sleep(3000);
  const whileBroken = recent(2500);
  const rolledBackAt = Date.now();
  const back = await rollback(store, D, ENV, {
    from: r4.release,
    reason: 'v3 fails its calls',
  });
  const v3Gone = await waitFor(
    'no v3 answers',
    () => {
      const since = Date.now() - 1500;
      return (
        answers.some((a) => a.at > rolledBackAt + 500) &&
        !answers.some((a) => a.at >= since && a.error === 'APPLICATION')
      );
    },
    60_000,
  );
  // Decided again against the same release: the head has moved, so nothing changes.
  const again = await rollback(store, D, ENV, { from: r4.release }).then(
    () => 'rolled back again',
    (error: unknown) =>
      error instanceof Error ? error.message : String(error),
  );
  const backNodes = await waitForNodes(store, D, ENV, back.n, {
    switched: r3.release,
    timeoutMs: 120_000,
    intervalMs: 500,
  });
  await Bun.sleep(3000);
  results.broken_v3 = {
    release: r4.release,
    while_broken: whileBroken,
    rollback: back.transition,
    rollback_to_clean_ms: v3Gone,
    second_rollback: again,
    nodes: backNodes,
    after_rollback: recent(2500),
  };

  // 5. The ledger: one chain, and every node on its newest entry.
  const now = await current(store, D, ENV);
  const reports = await healthReports(store, D, ENV);
  results.ledger = {
    ...(await verify(store, D, ENV)),
    seq: now.seq,
    head: now.state.head,
    nodes: reports.map((r) => ({
      node: r.node,
      seq: r.seq,
      head: r.head,
      cells: r.cells,
    })),
    every_node_current:
      reports.length === NODES &&
      reports.every((r) => r.seq === now.seq && r.head === now.state.head),
  };
  log(`ledger: ${JSON.stringify(results.ledger)}`);

  // 6. Per-namespace limits, live: each set with `namespace set`, then
  // every cell recycled (evicted through celld's `/evict` on whichever node
  // owns it) and brought back, so the new placements show the limit.
  running = false;
  await Promise.all(workers);
  const stable = (await current(store, D, ENV)).state.head ?? '';
  const holding = async () => {
    await Bun.sleep(4000);
    const reports = await healthReports(store, D, ENV);
    const out = { holding: 0, cells: [] as number[], rss_mib: [] as number[] };
    for (const report of reports) {
      const entry = report.processes?.[stable];
      out.holding += entry?.holding ?? 0;
      out.cells.push(...(entry?.cells ?? []));
      out.rss_mib.push(...(entry?.rss_mib ?? []));
    }
    return out;
  };
  const recycle = async () => {
    const started = Date.now();
    let evicted = 0;
    for (let cell = 0; cell < CELLS; cell++)
      for (let node = 0; node < NODES; node++) {
        // Only the owner evicts; the others answer that they do not hold it.
        const response = await fetch(
          `http://127.0.0.1:${nodePort(node) + 1}/evict/counter:c${cell}`,
          { method: 'POST', signal: AbortSignal.timeout(30_000) },
        ).catch(() => null);
        if (response?.ok === true) evicted += 1;
        await response?.body?.cancel();
      }
    const ms = Date.now() - started;
    await Bun.sleep(1500);
    for (const cell of Array.from({ length: CELLS }, (_, c) => c))
      await call(cell, 'read', []);
    return { evicted_ms: ms, evicted };
  };
  const policyEvents = (kind: string) => {
    let n = 0;
    for (let i = 0; i < NODES; i++) {
      // Every load of a release has its own directory under `releases/`.
      const releases = join(DIR, `node-${i}-run/releases`);
      for (const dir of existsSync(releases) ? readdirSync(releases) : []) {
        const file = join(releases, dir, 'run/policy.jsonl');
        if (existsSync(file))
          n += readFileSync(file, 'utf8')
            .split('\n')
            .filter((l) => l.includes(`"t":"${kind}"`)).length;
      }
    }
    return n;
  };
  const limits: Record<string, unknown> = {};
  limits.baseline = {
    recycle: await recycle(),
    processes_holding: await holding(),
    note: 'cellsPerProcess 10 (the release manifest), 20 slots per process',
  };
  await setNamespaceLimits(store, D, ENV, 'counters', {
    'limits.cellsPerProcess': '3',
  });
  limits.cells_per_process_3 = {
    recycle: await recycle(),
    processes_holding: await holding(),
    at_least: Math.ceil(CELLS / 3),
  };
  // The memory budget: a process takes no more cells once its resident size
  // passes three quarters of it, and is killed past all of it. Set so three
  // quarters is just under a loaded process's size (and the whole is well
  // above it): processes fill up less, and none is killed.
  await setNamespaceLimits(store, D, ENV, 'counters', {
    'limits.cellsPerProcess': '20',
  });
  const wide = { recycle: await recycle(), processes_holding: await holding() };
  limits.cells_per_process_20 = wide;
  const budget =
    Math.floor(Math.min(...wide.processes_holding.rss_mib, 200) / 0.75) - 3;
  await setNamespaceLimits(store, D, ENV, 'counters', {
    'limits.memoryMiB': String(budget),
  });
  const killedBefore = policyEvents('memory-killed');
  limits.memory_budget = {
    memoryMiB: budget,
    recycle: await recycle(),
    processes_holding: await holding(),
    memory_killed: policyEvents('memory-killed') - killedBefore,
  };
  await setNamespaceLimits(store, D, ENV, 'counters', {
    'limits.memoryMiB': '4096',
  });
  limits.memory_back_to_4096 = {
    recycle: await recycle(),
    processes_holding: await holding(),
  };
  results.limits = limits;
  log(`limits: ${JSON.stringify(limits)}`);

  // 7. Every acknowledged hit is in its cell.
  let missing = 0;
  const missingIds: number[] = [];
  const byCell = new Map<number, number[]>();
  for (const [id, cell] of acked)
    byCell.set(cell, [...(byCell.get(cell) ?? []), id]);
  for (const [cell, ids] of byCell) {
    let read: Awaited<ReturnType<typeof call>> = { ok: false, code: 'NONE' };
    for (let attempt = 0; attempt < 20 && !read.ok; attempt++) {
      read = await call(cell, 'read', []);
      if (!read.ok) await Bun.sleep(250);
    }
    if (!read.ok) throw new Error(`read c${cell}: ${read.code}`);
    const present = new Set(read.value.ids ?? []);
    for (const id of ids)
      if (!present.has(id)) {
        missing++;
        missingIds.push(id);
      }
  }
  const moves = events('release-move');
  results.verification = {
    acknowledged: acked.size,
    missing,
    missing_ids: missingIds.slice(0, 20),
    answers: answers.length,
    release_moves: moves.length,
    release_moves_ok: moves.filter((m) => m.ok === true).length,
    retired: events('release-retired').length,
    errors: answers.reduce<Record<string, number>>((acc, a) => {
      if (a.error !== null) acc[a.error] = (acc[a.error] ?? 0) + 1;
      return acc;
    }, {}),
  };
  results.history = (await status(store, D, ENV, 100)).ledger.map((e) => ({
    n: e.n,
    at: e.at,
    by: e.by,
    why: e.why,
    transition: e.transition,
  }));
  const ledger = results.ledger as { every_node_current: boolean };
  const broken = results.broken_v3 as { second_rollback: string };
  results.pass =
    missing === 0 &&
    ledger.every_node_current &&
    broken.second_rollback.includes('nothing was rolled back');
  log(`verification: ${JSON.stringify(results.verification)}`);
} catch (error) {
  results.error =
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  log(`FAILED: ${results.error}`);
  results.pass = false;
} finally {
  running = false;
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  log(results.pass === true ? 'PASS' : 'FAIL');
  cleanup();
  process.exit(results.pass === true ? 0 : 1);
}
