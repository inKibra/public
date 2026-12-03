// The operator's commands for the platform's cells (cli/operate.ts), run as
// `cell ...` runs them, against a local fleet of three nodes with three
// Workers on it: `orders` (a Workflow), `jobs` (a queue, and KV) and `cron`
// (cron triggers).
//
//   1. `cell workflow trigger`, `status`, `list`: an instance is made,
//      seen, and listed with its status.
//   2. `cell workflow send-event`, `pause`, `resume`, `terminate`.
//   3. `cell kv put`, `get`, `list`, `delete`, and what the Worker wrote.
//   4. `cell cron list` and `cell cron trigger`: the schedule, and an
//      occurrence run by hand.
//   5. `cell cells list`, `queue list`, `kv namespaces`: which cells exist.
//   6. A listing needs no node; an operation with none that answers says so.
//
// usage: bun drills/operate.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { main } from '../cli/cell';
import {
  createEnvironment,
  fleetOperations,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { current, entries } from '../cli/ledger';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { cloudflareOnCell } from '../cloudflare/plugin';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/operate' },
    out: { type: 'string', default: '/tmp/inkibra-cell/operate.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21820;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1400)}`}`,
  );
  if (!ok) failures.push(what);
}

const bucket = await fleet.bucket('cell-operate', BASE);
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

const hosts: Record<string, string> = {};
/** Each deployment's `main` environment, by its id (a cell's scope names it). */
const environmentIds: Record<string, string> = {};
async function worker(
  deployment: string,
  entry: string,
  define: Record<string, string> = {},
  environment = 'main',
) {
  const built = await Bun.build({
    entrypoints: [join(ROOT, 'celld-node/__tests__/fixtures/workers', entry)],
    outdir: join(fleet.dir, deployment),
    target: 'bun',
    define,
    plugins: [cloudflareOnCell],
  });
  if (!built.success)
    throw new AggregateError(built.logs, `bundling ${entry} failed`);
  const bundle = built.outputs[0]?.path as string;
  const made = await createEnvironment(
    bucket.store,
    FLEET,
    deployment,
    environment,
    { switches: { effects: 'on' } },
  );
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment,
    environment: made.route.id,
    name: environment,
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, deployment, made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  // (`main` by its deployment's name; another by `deployment/environment`.)
  const known =
    environment === 'main' ? deployment : `${deployment}/${environment}`;
  hosts[known] = made.route.hostnames[0] as string;
  environmentIds[known] = made.route.id;
}

// The command line, as an operator types it (the store's credentials in the environment).
Object.assign(process.env, {
  AWS_ACCESS_KEY_ID: bucket.key,
  AWS_SECRET_ACCESS_KEY: bucket.secret,
  AWS_REGION: 'us-east-1',
});
const nodes = ports.map((port) => `127.0.0.1:${port + 1}`).join(',');
const cell = <T>(deployment: string, ...command: string[]) =>
  main([
    ...command,
    '--deployment',
    deployment,
    '--fleet',
    FLEET,
    '--env',
    'main',
    '--nodes',
    nodes,
    '--store',
    `s3://${bucket.bucket}`,
    '--endpoint',
    bucket.endpoint,
  ]) as Promise<T>;
const refused = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    return `answered: ${JSON.stringify(await run())}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};
async function web(
  deployment: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  for (const started = Date.now(); ; await Bun.sleep(300)) {
    const response = await fetch(
      `http://127.0.0.1:${(ports[0] as number) + 100}${path}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: { host: hosts[deployment] as string },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    ).catch(() => undefined);
    if (response !== undefined && response.status < 500)
      return (await response.json()) as Record<string, unknown>;
    if (Date.now() - started > 60_000)
      throw new Error(`${path}: ${response?.status ?? 'no answer'}`);
  }
}
async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  within = 30_000,
): Promise<T> {
  let last = await read();
  for (
    const from = Date.now();
    !done(last) && Date.now() - from < within;
    last = await read()
  )
    await Bun.sleep(200);
  return last;
}
type Status = {
  id: string;
  status: string;
  output?: { approval?: { by: string } | null; shipped?: string };
  error?: { message: string };
  sent?: string;
};

try {
  await worker('orders', 'orders.cell.ts', { __VERSION__: '"v1"' });
  await worker('jobs', 'jobs.cell.ts');
  // (A schedule that does not come round during the drill.)
  await worker('cron', 'cron.cell.ts', {
    __CRONS__: JSON.stringify(['0 0 1 1 *', '30 3 * * MON']),
  });

  // ---- 1: a workflow's instances -----------------------------------------------------
  const triggered = await cell<Status>(
    'orders',
    'workflow',
    'trigger',
    'fulfilment',
    '--id',
    'by-hand',
    '--params',
    '{"items":["a"],"approval":true}',
  );
  const named = await cell<Status>(
    'orders',
    'workflow',
    'trigger',
    'fulfilment',
    '--params',
    '{"items":["b"]}',
  );
  const waiting = await until(
    () => cell<Status>('orders', 'workflow', 'status', 'fulfilment', 'by-hand'),
    (s) => s.status === 'waiting',
  );
  const finished = await until(
    () => cell<Status>('orders', 'workflow', 'status', 'fulfilment', named.id),
    (s) => s.status === 'complete',
  );
  const list = await cell<{
    total: number;
    instances: { id: string; status: string }[];
  }>('orders', 'workflow', 'list', 'fulfilment');
  check(
    '1 `workflow trigger` makes an instance (with the id given, or one of its own), `status` follows it, and `list` shows both with their statuses',
    triggered.id === 'by-hand' &&
      waiting.status === 'waiting' &&
      finished.status === 'complete' &&
      finished.output?.shipped === 'shipped by v1' &&
      list.total === 2 &&
      list.instances.find((i) => i.id === 'by-hand')?.status === 'waiting' &&
      list.instances.find((i) => i.id === named.id)?.status === 'complete',
    { triggered, named, waiting, finished, list },
  );

  // ---- 2: managing one ------------------------------------------------------------------
  const paused = await cell<Status>(
    'orders',
    'workflow',
    'pause',
    'fulfilment',
    'by-hand',
  );
  const sent = await cell<Status>(
    'orders',
    'workflow',
    'send-event',
    'fulfilment',
    'by-hand',
    '--type',
    'approved',
    '--payload',
    '{"by":"the operator"}',
  );
  await Bun.sleep(1500);
  const held = await cell<Status>(
    'orders',
    'workflow',
    'status',
    'fulfilment',
    'by-hand',
  );
  await cell<Status>('orders', 'workflow', 'resume', 'fulfilment', 'by-hand');
  const approved = await until(
    () => cell<Status>('orders', 'workflow', 'status', 'fulfilment', 'by-hand'),
    (s) => s.status === 'complete',
  );
  await cell<Status>(
    'orders',
    'workflow',
    'trigger',
    'fulfilment',
    '--id',
    'stopped',
    '--params',
    '{"items":["c"],"approval":true}',
  );
  await until(
    () => cell<Status>('orders', 'workflow', 'status', 'fulfilment', 'stopped'),
    (s) => s.status === 'waiting',
  );
  const terminated = await cell<Status>(
    'orders',
    'workflow',
    'terminate',
    'fulfilment',
    'stopped',
  );
  const nobody = await refused(() =>
    cell('orders', 'workflow', 'status', 'fulfilment', 'nobody'),
  );
  check(
    '2 `pause` holds an instance though its event arrives (`send-event`), `resume` lets it finish with the payload sent, `terminate` ends one, and an id nobody made is refused',
    paused.status === 'paused' &&
      sent.sent === 'approved' &&
      held.status === 'paused' &&
      approved.status === 'complete' &&
      approved.output?.approval?.by === 'the operator' &&
      terminated.status === 'terminated' &&
      nobody.includes('instance does not exist'),
    { paused, sent, held, approved, terminated, nobody },
  );

  // ---- 3: KV -------------------------------------------------------------------------------
  // The Worker writes `done/<id>` for each job its queue consumer finishes.
  await web('jobs', '/send', { id: 'from-the-worker' });
  await until(
    () => web('jobs', '/done'),
    (d) => 'from-the-worker' in ((d.done ?? {}) as object),
  );
  const put = await cell<{ bytes: number }>(
    'jobs',
    'kv',
    'put',
    'done',
    'notes/one',
    'written by hand',
  );
  writeFileSync(join(fleet.dir, 'value.txt'), 'from a file\n');
  await cell(
    'jobs',
    'kv',
    'put',
    'done',
    'notes/two',
    '--file',
    join(fleet.dir, 'value.txt'),
  );
  const got = await cell<{ value: string | null }>(
    'jobs',
    'kv',
    'get',
    'done',
    'notes/one',
  );
  const everything = await cell<{ keys: string[] }>(
    'jobs',
    'kv',
    'list',
    'done',
  );
  const some = await cell<{ keys: string[] }>(
    'jobs',
    'kv',
    'list',
    'done',
    '--prefix',
    'notes/',
  );
  const read = await cell<{ value: string | null }>(
    'jobs',
    'kv',
    'get',
    'done',
    'done/from-the-worker',
  );
  await cell('jobs', 'kv', 'delete', 'done', 'notes/one');
  const gone = await cell<{ value: string | null }>(
    'jobs',
    'kv',
    'get',
    'done',
    'notes/one',
  );
  check(
    "3 `kv put` (a value, or a file), `get`, `list` (all, and by prefix) and `delete`; the Worker's own keys are there to read",
    put.bytes === 15 &&
      got.value === 'written by hand' &&
      JSON.stringify(some.keys) === '["notes/one","notes/two"]' &&
      everything.keys.includes('done/from-the-worker') &&
      everything.keys.length === 3 &&
      String(read.value).includes('attempts') &&
      gone.value === null,
    { put, got, everything, some, read, gone },
  );

  // ---- 4: cron -------------------------------------------------------------------------------
  const schedule = await cell<{ crons: string[]; next: string | null }>(
    'cron',
    'cron',
    'list',
  );
  const before = ((await web('cron', '/log')).ran as unknown[]).length;
  const ran = await cell<{ cron: string; ok: boolean }[]>(
    'cron',
    'cron',
    'trigger',
    '30 3 * * MON',
  );
  const after = (await web('cron', '/log')).ran as {
    cron: string;
    part: string;
  }[];
  const unknown = await refused(() =>
    cell('cron', 'cron', 'trigger', '* * * * *'),
  );
  // The same release in a preview environment: its config file gives a preview no expressions.
  await worker(
    'cron',
    'cron.cell.ts',
    { __CRONS__: JSON.stringify(['0 0 1 1 *', '30 3 * * MON']) },
    'pr-7',
  );
  const inPreview = (...command: string[]) =>
    main([
      ...command,
      '--deployment',
      'cron',
      '--fleet',
      FLEET,
      '--env',
      'pr-7',
      '--nodes',
      nodes,
      '--store',
      `s3://${bucket.bucket}`,
      '--endpoint',
      bucket.endpoint,
    ]);
  const preview = (await inPreview('cron', 'list')) as {
    crons: string[];
    next: string | null;
  };
  const previewRun = await refused(() => inPreview('cron', 'trigger'));
  check(
    '4 `cron list` shows the expressions and when the schedule next wakes; `cron trigger` runs one occurrence now, and refuses an expression the release does not declare; a preview environment of the same release, whose config gives it none, has no schedule',
    JSON.stringify(schedule.crons) === '["0 0 1 1 *","30 3 * * MON"]' &&
      schedule.next !== null &&
      Date.parse(schedule.next) > Date.now() &&
      before === 0 &&
      JSON.stringify(ran) === '[{"cron":"30 3 * * MON","ok":true}]' &&
      after.some(
        (entry) => entry.cron === '30 3 * * MON' && entry.part === 'handler',
      ) &&
      unknown.includes('declares no expression') &&
      JSON.stringify(preview) === '{"crons":[],"next":null}' &&
      previewRun.includes('declares no cron expressions'),
    { schedule, before, ran, after, unknown, preview, previewRun },
  );

  // ---- 5: which cells exist ---------------------------------------------------------------------
  const queues = await cell<string[]>('jobs', 'queue', 'list');
  const namespaces = await cell<string[]>('jobs', 'kv', 'namespaces');
  const instances = await cell<string[]>(
    'orders',
    'cells',
    'list',
    '--type',
    'cf-workflow',
  );
  const relisted = await cell<{
    cells: number;
    total: number;
    instances: { id: string }[];
  }>('orders', 'workflow', 'list', 'fulfilment');
  check(
    '5 `queue list`, `kv namespaces` and `cells list --type` name the cells the environment has; a cell made only by asking after an id nobody made is no instance in `workflow list`',
    queues.includes('jobs') &&
      JSON.stringify(namespaces) === '["done"]' &&
      instances.includes('fulfilment.by-hand') &&
      instances.includes('fulfilment.nobody') &&
      instances.length === 4 &&
      relisted.cells === 4 &&
      relisted.total === 3 &&
      !relisted.instances.some((instance) => instance.id === 'nobody'),
    { queues, namespaces, instances, relisted },
  );

  // ---- 6: without a node ------------------------------------------------------------------------
  const listed = await refused(() =>
    main([
      'cells',
      'list',
      '--type',
      'log',
      '--deployment',
      'cron',
      '--fleet',
      FLEET,
      '--env',
      'main',
      '--store',
      `s3://${bucket.bucket}`,
      '--endpoint',
      bucket.endpoint,
    ]),
  );
  const unreachable = await refused(() =>
    main([
      'kv',
      'get',
      'done',
      'notes/two',
      '--deployment',
      'jobs',
      '--fleet',
      FLEET,
      '--env',
      'main',
      '--nodes',
      '127.0.0.1:1',
      '--store',
      `s3://${bucket.bucket}`,
      '--endpoint',
      bucket.endpoint,
    ]),
  );
  check(
    "6 a listing reads the fleet's bucket and needs no node; an operation with no node that answers says so",
    listed === 'answered: ["log"]' && unreachable.includes('no node answered'),
    { listed, unreachable },
  );
  // ---- 7: one cell ------------------------------------------------------------------------------
  // `inspect`, `evict` and `rebalance`, as the command line runs them.
  const logScope = `log:cron$${environmentIds.cron}$log`;
  const scheduleScope = `cron:cron$${environmentIds.cron}$schedule`;
  // (No deployment or environment given: a cell's scope names its own.)
  const one = <T>(...command: string[]) =>
    main([
      ...command,
      '--fleet',
      FLEET,
      '--nodes',
      nodes,
      '--store',
      `s3://${bucket.bucket}`,
      '--endpoint',
      bucket.endpoint,
    ]) as Promise<T>;
  // (An occurrence run by hand writes to the log cell: both are awake.)
  await cell('cron', 'cron', 'trigger');
  type Seen = { state: string; summary: string };
  const cellAwake = await one<Seen>('inspect', logScope);
  const cellEvicted = await one<
    {
      outcome: string;
      ran?: { node: string };
      reason?: string;
      recorded?: boolean;
    }[]
  >('evict', logScope, scheduleScope, 'log:cron$nowhere$nothing');
  const cellAsleep = await one<Seen>('inspect', logScope);
  // What was asked of a node is in the environment's ledger.
  const evictions = (
    await entries(bucket.store, 'cron', environmentIds.cron as string, 20)
  )
    .map((entry) => entry.transition)
    .filter((transition) => transition.kind === 'operator');
  type Switch = {
    paused: boolean;
    confirmedOnNodes?: boolean;
    standing?: { reason: string } | null;
    nodes: { node: string; paused?: boolean | null }[];
  };
  const noWhy = await refused(() => one('rebalance', 'pause'));
  const balancePaused = await one<Switch>(
    'rebalance',
    'pause',
    '--reason',
    'a measurement',
  );
  const pausedTwice = await refused(() =>
    one('rebalance', 'pause', '--reason', 'again'),
  );
  const balanceStatus = await one<Switch>('rebalance', 'status');
  const balanceResumed = await one<Switch>('rebalance', 'resume');
  const resumedTwice = await refused(() => one('rebalance', 'resume'));
  const badSwitch = await refused(() => one('rebalance', 'sideways'));
  check(
    "7 `inspect` finds a running cell; `evict` puts it to sleep on its node, says why a cell whose alarm is about to fire stays awake, says of a cell nobody runs that nobody does, and leaves what it asked in the ledger; `rebalance pause` (with a reason) and `resume` are the fleet's, and every node applies them",
    cellAwake.state === 'running' &&
      cellEvicted[0]?.outcome === 'asleep' &&
      cellEvicted[0].ran !== undefined &&
      // (Refused when the schedule's alarm is about to fire.)
      (cellEvicted[1]?.outcome === 'asleep' ||
        (cellEvicted[1]?.outcome === 'refused' &&
          cellEvicted[1].reason?.includes('alarm') === true)) &&
      cellEvicted[2]?.outcome === 'not running' &&
      cellAsleep.state === 'resting' &&
      cellEvicted.every(
        (eviction) =>
          eviction.recorded === (eviction.outcome !== 'not running'),
      ) &&
      evictions.length ===
        cellEvicted.filter((eviction) => eviction.outcome !== 'not running')
          .length &&
      evictions.some(
        (transition) =>
          transition.kind === 'operator' &&
          transition.scope === logScope &&
          transition.outcome === 'asleep',
      ) &&
      noWhy.includes('say why') &&
      balancePaused.paused === true &&
      balancePaused.confirmedOnNodes === true &&
      balancePaused.nodes.length === NODES &&
      pausedTwice.includes('already paused') &&
      balanceStatus.standing?.reason === 'a measurement' &&
      balanceStatus.nodes.length === NODES &&
      balanceStatus.nodes.every((node) => node.paused === true) &&
      balanceResumed.paused === false &&
      balanceResumed.confirmedOnNodes === true &&
      resumedTwice.includes('is not paused') &&
      badSwitch.includes('rebalance pause --reason WHY | resume | status'),
    {
      awake: cellAwake.summary,
      cellEvicted,
      asleep: cellAsleep.summary,
      evictions,
      noWhy,
      balancePaused,
      pausedTwice,
      balanceStatus,
      balanceResumed,
      resumedTwice,
      badSwitch,
    },
  );
  // ---- 8: stop and start one cell ---------------------------------------------------------------
  const ask = async (scope: string) => {
    const response = await fetch(
      `http://127.0.0.1:${(ports[1] as number) + 1}/do/${scope}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'entries', args: [] }),
      },
    );
    const reply = (await response.json()) as {
      ok: boolean;
      error?: { code: string; message?: string };
    };
    return reply.ok
      ? 'answered'
      : `${reply.error?.code}: ${reply.error?.message ?? ''}`;
  };
  const fired = (since: number) =>
    fleet
      .events('alarm-fired')
      .filter(
        (event) =>
          event.scope === tickScope && Number(event.t_us) / 1000 > since,
      ).length;
  type Stopped = {
    stopped?: boolean;
    started?: boolean;
    confirmedOnNodes?: boolean;
  };
  // A deployment whose schedule comes round every minute: its schedule's
  // cell is seen to fire before it is stopped.
  await worker('tick', 'cron.cell.ts', {
    __CRONS__: JSON.stringify(['* * * * *']),
  });
  const tickScope = `cron:tick$${environmentIds.tick}$schedule`;
  const everyMinuteAt = Date.now();
  let firedBefore = 0;
  for (let t = 0; t < 80 && firedBefore === 0; t++) {
    await Bun.sleep(1000);
    firedBefore = fired(everyMinuteAt);
  }
  const stopAt = Date.now();
  const stopped = await cell<Stopped>(
    'tick',
    'stop',
    tickScope,
    '--reason',
    'the drill is looking at it',
  );
  const whileStopped = await one<{
    state: string;
    summary: string;
    problems: string[];
  }>('inspect', tickScope);
  const refusedCall = await ask(tickScope);
  // Past the next minute's turn, and a little: nothing fires.
  await Bun.sleep(65_000 - (Date.now() % 60_000) + 4000);
  const firedWhileStopped = fired(stopAt + 3000);
  const startAt = Date.now();
  const started = await cell<Stopped>('tick', 'start', tickScope);
  let firedAfter = 0;
  for (let t = 0; t < 150 && firedAfter === 0; t++) {
    await Bun.sleep(1000);
    firedAfter = fired(startAt);
  }
  const lateMs = Date.now() - startAt;
  const afterStart = await one<{ problems: string[] }>('inspect', tickScope);
  const notStopped = await refused(() => cell('tick', 'start', tickScope));
  const noReason = await refused(() => cell('cron', 'stop', logScope));
  // A stop with a time ends by itself.
  await cell(
    'cron',
    'stop',
    logScope,
    '--reason',
    'three seconds',
    '--for',
    '3s',
  );
  const briefly = await ask(logScope);
  await Bun.sleep(4500);
  const afterwards = await ask(logScope);
  results.stop = {
    firedWhileStopped,
    firedAfterStartMs: lateMs,
    refusedCall,
    briefly,
    afterwards,
  };
  check(
    '8 `stop` puts one cell to sleep on every node and its callers are told why; its alarm does not fire while it is stopped and fires once it is started; a stop given a time ends by itself; `start` of a cell that is not stopped, and `stop` without a reason, are refused',
    stopped.stopped === true &&
      stopped.confirmedOnNodes === true &&
      whileStopped.state !== 'running' &&
      whileStopped.problems[0]?.includes('the drill is looking at it') ===
        true &&
      refusedCall.startsWith('CELL_STOPPED') &&
      refusedCall.includes('the drill is looking at it') &&
      firedBefore > 0 &&
      firedWhileStopped === 0 &&
      started.started === true &&
      started.confirmedOnNodes === true &&
      firedAfter > 0 &&
      lateMs < 30_000 &&
      !afterStart.problems.some((problem) => problem.includes('stopped by')) &&
      notStopped.includes('is not stopped') &&
      noReason.includes('say why') &&
      briefly.startsWith('CELL_STOPPED') &&
      !afterwards.startsWith('CELL_STOPPED'),
    {
      stopped,
      whileStopped: whileStopped.summary,
      problems: whileStopped.problems,
      refusedCall,
      firedBefore,
      firedWhileStopped,
      started,
      firedAfter,
      lateMs,
      notStopped,
      noReason,
      briefly,
      afterwards,
    },
  );
  // ---- 9: retire, unretire, purge and reuse one cell -------------------------------------------
  type Retired = {
    retired?: boolean;
    alarmsDropped?: number;
    confirmedOnNodes?: boolean;
    retirement?: { alarms: string; purgedAt?: string };
    objects?: number;
    purged?: boolean;
  };
  type Look = { state: string; summary: string; problems: string[] };
  // The schedule's cell again: it fires every minute, until it is retired.
  const noYes = await refused(() =>
    cell('tick', 'retire', tickScope, '--reason', 'no yes'),
  );
  const nothingThere = await refused(() =>
    cell(
      'tick',
      'retire',
      `log:tick$${environmentIds.tick}$nobody`,
      '--reason',
      'x',
      '--yes',
    ),
  );
  const retireAt = Date.now();
  const retiredCell = await cell<Retired>(
    'tick',
    'retire',
    tickScope,
    '--reason',
    'the drill has finished with it',
    '--yes',
  );
  const whileRetired = await one<Look>('inspect', tickScope);
  const retiredCall = await ask(tickScope);
  await cell('tick', 'unretire', tickScope);
  // Brought back with its data, without its alarm: a minute turns and nothing fires.
  await Bun.sleep(65_000 - (Date.now() % 60_000) + 4000);
  const firedAfterRetire = fired(retireAt + 3000);
  const backAgain = await one<Look>('inspect', tickScope);

  // The log cell: what the schedule wrote there goes with a purge.
  const tickLog = `log:tick$${environmentIds.tick}$log`;
  const written = ((await web('tick', '/log')).ran as unknown[]).length;
  const purgeTooSoon = await refused(() =>
    cell('tick', 'purge', tickLog, '--yes'),
  );
  await cell(
    'tick',
    'retire',
    tickLog,
    '--reason',
    'its account closed',
    '--yes',
  );
  const reuseTooSoon = await refused(() =>
    cell('tick', 'reuse', tickLog, '--yes'),
  );
  const purgedCell = await cell<Retired>('tick', 'purge', tickLog, '--yes');
  const whilePurged = await one<Look>('inspect', tickLog);
  const purgedCall = await ask(tickLog);
  const unretireTooLate = await refused(() =>
    cell('tick', 'unretire', tickLog),
  );
  await cell('tick', 'reuse', tickLog, '--yes');
  const afterReuse = await until(
    () => web('tick', '/log'),
    (answer) => Array.isArray(answer.ran),
    60_000,
  );
  const fresh = (afterReuse.ran as unknown[]).length;
  results.retire = {
    written,
    fresh,
    retiredCell,
    purgedCell,
    firedAfterRetire,
  };
  const retireChecks = {
    noYes: noYes.includes('--yes'),
    nothingThere: nothingThere.includes('nothing to retire'),
    retired: retiredCell.retired === true,
    confirmed: retiredCell.confirmedOnNodes === true,
    alarmsMarked: retiredCell.retirement?.alarms === 'dropped',
    alarmsDropped: (retiredCell.alarmsDropped ?? 0) > 0,
    notRunning: whileRetired.state !== 'running',
    inspectSaysWhy:
      whileRetired.problems[0]?.includes('the drill has finished with it') ===
      true,
    callRefused: retiredCall.startsWith('CELL_RETIRED'),
    callSaysWhy: retiredCall.includes('the drill has finished with it'),
    nothingFired: firedAfterRetire === 0,
    backWithoutTheEntry: !backAgain.problems.some((problem) =>
      problem.includes('retired by'),
    ),
    written: written > 0,
    purgeTooSoon: purgeTooSoon.includes('is not retired'),
    reuseTooSoon: reuseTooSoon.includes('still has its data'),
    purged: purgedCell.purged === true,
    objectsRemoved: (purgedCell.objects ?? 0) > 0,
    inspectSaysPurged: whilePurged.summary.startsWith('retired and purged'),
    purgedCallRefused: purgedCall.startsWith('CELL_RETIRED'),
    purgedCallSaysSo: purgedCall.includes('its data was removed'),
    unretireTooLate: unretireTooLate.includes('was purged'),
    fresh: fresh === 0,
  };
  check(
    "9 `retire` has a cell drop its alarms and every node refuse it, with the reason; `unretire` lets it run again, without its alarm; `purge` removes a retired cell's data and the id stays refused; `reuse` gives the id to a new, empty cell; each is refused out of its order, and `retire` without --yes or of a cell that is not there",
    Object.values(retireChecks).every((passed) => passed),
    {
      failed: Object.entries(retireChecks)
        .filter(([, passed]) => !passed)
        .map(([name]) => name),
      noYes,
      nothingThere,
      retiredCell,
      whileRetired: whileRetired.summary,
      retiredCall,
      firedAfterRetire,
      backAgain: backAgain.summary,
      written,
      purgeTooSoon,
      reuseTooSoon,
      purgedCell,
      whilePurged: whilePurged.summary,
      purgedCall,
      unretireTooLate,
      fresh,
    },
  );
  // ---- 10: copy and move one cell to another environment -----------------------------------------
  // `cron`'s log cell, which the occurrences run by hand wrote to, into the
  // preview `pr-7` and then, moved, into a new one.
  type Copied = {
    copied?: boolean;
    moved?: boolean;
    destination: string;
    held: boolean;
    confirmedOnNodes: boolean;
    sourceRetired?: boolean;
    woken?: { ok?: boolean };
  };
  const ranIn = async (known: string) =>
    ((await web(known, '/log')).ran as unknown[]).length;
  const inMain = await ranIn('cron');
  const copied = await cell<Copied>(
    'cron',
    'copy',
    logScope,
    '--to-env',
    'pr-7',
  );
  const heldCall = await ask(copied.destination);
  const copyAgain = await refused(() =>
    cell('cron', 'copy', logScope, '--to-env', 'pr-7'),
  );
  const toItself = await refused(() =>
    cell('cron', 'copy', logScope, '--to-env', 'main'),
  );
  await inPreview('start', copied.destination);
  const inPr7 = await ranIn('cron/pr-7');
  const stillInMain = await ranIn('cron');
  // Moved, and started where it lands.
  await worker(
    'cron',
    'cron.cell.ts',
    { __CRONS__: JSON.stringify(['0 0 1 1 *']) },
    'pr-8',
  );
  const moved = await cell<Copied>(
    'cron',
    'move',
    logScope,
    '--to-env',
    'pr-8',
    '--start',
  );
  const inPr8 = await ranIn('cron/pr-8');
  const sourceCall = await ask(logScope);
  const source = await one<Look>('inspect', logScope);
  const moveChecks = {
    written: inMain > 0,
    copied: copied.copied === true && copied.held && copied.confirmedOnNodes,
    destination:
      copied.destination === `log:cron$${environmentIds['cron/pr-7']}$log`,
    landsStopped:
      heldCall.startsWith('CELL_STOPPED') && heldCall.includes('copied from'),
    notOverACell: copyAgain.includes('already'),
    notToItself: toItself.includes('the environment the cell is in'),
    sameRows: inPr7 === inMain,
    sourceUntouched: stillInMain === inMain,
    moved:
      moved.moved === true &&
      !moved.held &&
      moved.confirmedOnNodes &&
      moved.sourceRetired === true,
    movedRows: inPr8 === inMain,
    sourceRefused:
      sourceCall.startsWith('CELL_RETIRED') &&
      sourceCall.includes('moved to pr-8'),
    sourceKept: source.summary.startsWith('retired'),
  };
  results.copy = { inMain, inPr7, inPr8, copied, moved };
  check(
    '10 `copy` puts one cell under the same key in another environment, stopped until it is started, with the rows it had; it does not replace a cell; `move` stops the source, copies it, starts the copy and retires the source, whose callers are told where it went',
    Object.values(moveChecks).every((passed) => passed),
    {
      failed: Object.entries(moveChecks)
        .filter(([, passed]) => !passed)
        .map(([name]) => name),
      inMain,
      inPr7,
      stillInMain,
      inPr8,
      heldCall,
      copyAgain,
      toItself,
      sourceCall,
      source: source.summary,
      copied,
      moved,
    },
  );
  // ---- 11: dry runs, and the balancing switch on a node that starts later -------------------------
  // The copy in `pr-7` runs; nothing below may change it, its environment
  // or the fleet.
  const pr7 = environmentIds['cron/pr-7'] as string;
  const pr7Log = copied.destination;
  await ranIn('cron/pr-7');
  const ledgerBefore = (await current(bucket.store, 'cron', pr7)).seq;
  const mainBefore = (
    await current(bucket.store, 'cron', environmentIds.cron as string)
  ).seq;
  type Would = {
    dryRun?: boolean;
    would?: string | string[];
    outcome?: string;
  };
  const dryStop = (await inPreview(
    'stop',
    pr7Log,
    '--reason',
    'looking',
    '--dry-run',
  )) as Would;
  const dryRetire = (await inPreview(
    'retire',
    pr7Log,
    '--reason',
    'looking',
    '--dry-run',
  )) as Would;
  const dryPurge = await refused(() => inPreview('purge', pr7Log, '--dry-run'));
  const dryStart = await refused(() => inPreview('start', pr7Log, '--dry-run'));
  // (A new preview, where nothing has called the log cell.)
  await worker(
    'cron',
    'cron.cell.ts',
    { __CRONS__: JSON.stringify(['0 0 1 1 *']) },
    'pr-9',
  );
  const dryCopy = (await inPreview(
    'copy',
    pr7Log,
    '--to-env',
    'pr-9',
    '--dry-run',
  )) as Would & { destination: string };
  const dryCopyOver = await refused(() =>
    inPreview('copy', pr7Log, '--to-env', 'pr-8', '--dry-run'),
  );
  const dryMove = (await inPreview(
    'move',
    pr7Log,
    '--to-env',
    'pr-9',
    '--dry-run',
  )) as Would;
  const dryEvict = await one<Would[]>('evict', pr7Log, '--dry-run');
  const dryPause = await one<Would>(
    'rebalance',
    'pause',
    '--reason',
    'looking',
    '--dry-run',
  );
  const afterDry = await one<Look>('inspect', pr7Log);
  const destinationAfterDry = await one<Look>('inspect', dryCopy.destination);
  const switchAfterDry = await one<Switch>('rebalance', 'status');
  // Paused for real; a node that starts afterwards holds the switch.
  await one('rebalance', 'pause', '--reason', 'a node is being added');
  await fleet.start({
    name: `n${NODES}`,
    port: BASE + 2 + NODES * 2,
    bucket,
    fleet: FLEET,
    appPort: BASE + 2 + NODES * 2 + 100,
    keyFile,
  });
  const withNewNode = await until(
    () => one<Switch>('rebalance', 'status'),
    (status) =>
      status.nodes.length === NODES + 1 &&
      status.nodes.every((node) => node.paused === true),
    60_000,
  );
  const resumedAll = await one<Switch>('rebalance', 'resume');
  const operations = (await fleetOperations(bucket.store, FLEET)) as {
    action: string;
    by: string;
  }[];
  const dryChecks = {
    stop:
      dryStop.dryRun === true &&
      Array.isArray(dryStop.would) &&
      dryStop.would.length === 2,
    retire:
      dryRetire.dryRun === true &&
      Array.isArray(dryRetire.would) &&
      dryRetire.would.length === 3,
    purgeRefusedAsItWouldBe: dryPurge.includes('is not retired'),
    startRefusedAsItWouldBe: dryStart.includes('is not stopped'),
    copy:
      dryCopy.dryRun === true &&
      dryCopy.destination === `log:cron$${environmentIds['cron/pr-9']}$log`,
    copyRefusedAsItWouldBe: dryCopyOver.includes('already exists'),
    move:
      dryMove.dryRun === true &&
      Array.isArray(dryMove.would) &&
      dryMove.would.length === 4,
    evict: dryEvict[0]?.outcome === 'would be asked',
    pause: dryPause.dryRun === true,
    cellUntouched:
      afterDry.state === 'running' && afterDry.problems.length === 0,
    nothingCopied: destinationAfterDry.state === 'unknown',
    notPaused: switchAfterDry.paused === false,
    ledgersUntouched:
      (await current(bucket.store, 'cron', pr7)).seq === ledgerBefore &&
      (await current(bucket.store, 'cron', environmentIds.cron as string))
        .seq === mainBefore,
    newNodePaused:
      withNewNode.nodes.length === NODES + 1 &&
      withNewNode.nodes.every((node) => node.paused === true),
    resumed: resumedAll.confirmedOnNodes === true,
    // Check 7's pause and resume, and this one's.
    operations:
      operations.length === 4 &&
      operations.map((operation) => operation.action).join() ===
        'rebalance pause,rebalance resume,rebalance pause,rebalance resume',
  };
  results.dryRun = { dryStop, dryRetire, dryCopy, dryMove, dryEvict, dryPause };
  check(
    '11 `--dry-run` says what `stop`, `retire`, `copy`, `move`, `evict` and `rebalance pause` would do, refuses what the command would refuse, and changes nothing: the cell runs on, no ledger moves; a balancing pause holds on a node that starts after it, and each change of the switch is recorded',
    Object.values(dryChecks).every((passed) => passed),
    {
      failed: Object.entries(dryChecks)
        .filter(([, passed]) => !passed)
        .map(([name]) => name),
      dryStop,
      dryRetire,
      dryPurge,
      dryStart,
      dryCopy,
      dryCopyOver,
      dryMove,
      dryEvict,
      dryPause,
      afterDry,
      withNewNode,
      operations,
    },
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
    ? 'operate: all checks passed'
    : `operate: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
