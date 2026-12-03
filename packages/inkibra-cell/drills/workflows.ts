// Cloudflare Workflows on a local fleet of three nodes
// (docs/environments.md, "Workflows"): a Worker's `WorkflowEntrypoint`
// class, its instances each a cell.
//
//   1. An instance made through each node runs its steps, once each, and
//      completes; any node answers its status; what a step returned keeps
//      its types.
//   2. A step that fails is tried again after its delay; a
//      NonRetryableError is not, and the instance ends errored.
//   3. A sleep, then a wait for an event that arrives through another node.
//   4. Pause holds the next step until resume; terminate ends a run.
//   5. The node that has a waiting instance is killed: an event through
//      another node finds it, and the run goes on without repeating a step.
//   6. The node is killed while a step runs: that step runs again on
//      another node (a step is at least once), the steps before it do not.
//   7. A release lands while an instance sleeps: it goes on in the new
//      release's code, with what its finished steps returned.
//
// usage: bun drills/workflows.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { cloudflareOnCell } from '../cloudflare/plugin';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/workflows' },
    out: { type: 'string', default: '/tmp/inkibra-cell/workflows.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21740;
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

const bucket = await fleet.bucket('cell-workflows', BASE);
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

/** The Worker's bundle, as release `version`: `cloudflare:*` from the adapter. */
async function build(version: string): Promise<string> {
  const built = await Bun.build({
    entrypoints: [
      join(ROOT, 'celld-node/__tests__/fixtures/workers/orders.cell.ts'),
    ],
    outdir: join(fleet.dir, version),
    target: 'bun',
    define: { __VERSION__: JSON.stringify(version) },
    plugins: [cloudflareOnCell],
  });
  if (!built.success)
    throw new AggregateError(built.logs, 'bundling orders.cell.ts failed');
  return built.outputs[0]?.path as string;
}
const made = await createEnvironment(bucket.store, FLEET, 'orders', 'main', {
  switches: { effects: 'on' },
});
await waitForGeneration(bucket.store, FLEET, made.generation, {
  timeoutMs: 30_000,
  intervalMs: 100,
});
const host = made.route.hostnames[0] as string;
async function release(version: string) {
  const bundle = await build(version);
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: 'orders',
    environment: made.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, 'orders', made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
}

let alive = [0, 1, 2];
type Answer = { status: number; json: Record<string, unknown> };
async function web(
  node: number,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const port = ports[
      alive[(node + attempt) % alive.length] as number
    ] as number;
    const response = await fetch(`http://127.0.0.1:${port + 100}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { host },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    let json: Record<string, unknown> = {};
    try {
      json = (await response?.json()) as Record<string, unknown>;
    } catch {}
    // An environment that has just arrived on a node, or a cell that is moving, is asked again.
    if (
      (response !== undefined && response.status < 500) ||
      Date.now() - started > 60_000
    )
      return { status: response?.status ?? 0, json };
    await Bun.sleep(300);
  }
}
type Status = {
  status?: string;
  output?: Output;
  error?: { name: string; message: string };
};
type Output = {
  reserved: { date: boolean; shelves: [string, number][] | null };
  charged: { attempt: number };
  approval: { by: string } | null;
  shipped: string;
};
type Ran = { step: string; process: string; version: string };
const start = (node: number, id: string, order: Record<string, unknown>) =>
  web(node, `/orders?id=${id}`, { items: ['a', 'b'], ...order });
const status = async (node: number, id: string) =>
  (await web(node, `/status?id=${id}`)).json as Status;
const ran = async (id: string) =>
  ((await web(0, `/ran?id=${id}`)).json.ran ?? []) as Ran[];
const steps = async (id: string) => (await ran(id)).map((entry) => entry.step);
const ENDED = ['complete', 'errored', 'terminated'];
async function until(
  id: string,
  done: (status: Status) => boolean = (s) => ENDED.includes(s.status ?? ''),
  within = 60_000,
): Promise<Status> {
  let last: Status = {};
  for (
    const from = Date.now();
    Date.now() - from < within;
    await Bun.sleep(150)
  ) {
    last = await status(Math.floor(Math.random() * 3), id);
    if (done(last)) return last;
  }
  return last;
}
const owner = (id: string) =>
  Number(
    String(
      fleet
        .events('started')
        .filter(
          (event) =>
            event.scope ===
            `cf-workflow:orders$${made.route.id}$fulfilment.${id}`,
        )
        .at(-1)?.session ?? 'n?',
    ).slice(1, 2),
  );
function kill(node: number) {
  fleet.nodes[node]?.child?.kill(9);
  alive = alive.filter((i) => i !== node);
}

try {
  await release('v1');

  // ---- 1: instances -------------------------------------------------------------------
  const first = await Promise.all(
    [0, 1, 2].map((node) => start(node, `plain-${node}`, {})),
  );
  const plain = await Promise.all(
    [0, 1, 2].map((node) => until(`plain-${node}`)),
  );
  const everywhere = await Promise.all(
    [0, 1, 2].map((node) => status(node, 'plain-0')),
  );
  check(
    '1 an instance made through each node runs its steps once each and completes; every node answers its status; a Date and a Map a step returned are themselves in the next',
    first.every((answer) => answer.status === 200) &&
      plain.every(
        (s) =>
          s.status === 'complete' &&
          s.output?.shipped === 'shipped by v1' &&
          s.output.charged.attempt === 1 &&
          s.output.reserved.date &&
          JSON.stringify(s.output.reserved.shelves) === '[["a",0],["b",1]]',
      ) &&
      everywhere.every((s) => s.status === 'complete') &&
      JSON.stringify(await steps('plain-1')) === '["reserve","charge","ship"]',
    { first, plain, steps: await steps('plain-1') },
  );
  const again = await start(1, 'plain-0', {});
  const nobody = await web(2, '/status?id=nobody');
  check(
    '1 an id that is taken is refused, and an id nobody made is not an instance',
    again.status === 409 &&
      String(again.json.error).includes('already exists') &&
      nobody.status === 409 &&
      String(nobody.json.error).includes('instance does not exist'),
    { again, nobody },
  );

  // ---- 2: retries -----------------------------------------------------------------------
  await start(0, 'flaky', { failures: 2 });
  await start(1, 'declined', { decline: true });
  const flaky = await until('flaky');
  const declined = await until('declined');
  check(
    '2 a charge that fails twice is tried a third time and goes through; a declined card is not tried again, and the instance ends errored',
    flaky.status === 'complete' &&
      flaky.output?.charged.attempt === 3 &&
      JSON.stringify(await steps('flaky')) ===
        '["reserve","charge","charge","charge","ship"]' &&
      declined.status === 'errored' &&
      declined.error?.name === 'NonRetryableError' &&
      JSON.stringify(await steps('declined')) === '["reserve","charge"]',
    { flaky, declined, steps: [await steps('flaky'), await steps('declined')] },
  );

  // ---- 3: a sleep and an event ---------------------------------------------------------------
  const sleepStarted = Date.now();
  await start(0, 'approved', { settleMs: 3000, approval: true });
  const waiting = await until(
    'approved',
    (s) => s.status === 'waiting' || ENDED.includes(s.status ?? ''),
  );
  await Bun.sleep(Math.max(0, 4000 - (Date.now() - sleepStarted)));
  const before = await steps('approved');
  const sent = await web(2, '/approve?id=approved', { by: 'ann' });
  const approved = await until('approved');
  check(
    '3 an instance sleeps, then waits for an event; one sent through another node lets it finish',
    waiting.status === 'waiting' &&
      JSON.stringify(before) === '["reserve","charge"]' &&
      sent.status === 200 &&
      approved.status === 'complete' &&
      approved.output?.approval?.by === 'ann' &&
      JSON.stringify(await steps('approved')) === '["reserve","charge","ship"]',
    { waiting, before, sent, approved },
  );

  // ---- 4: pause, resume, terminate -------------------------------------------------------------
  await start(1, 'paused', { settleMs: 2000 });
  await until('paused', (s) => s.status === 'waiting');
  const pausing = await web(2, '/pause?id=paused', {});
  await Bun.sleep(3500);
  const held = await status(0, 'paused');
  const heldSteps = await steps('paused');
  await web(0, '/resume?id=paused', {});
  const resumed = await until('paused');
  await start(2, 'ended', { settleMs: 2000 });
  await until('ended', (s) => s.status === 'waiting');
  await web(0, '/terminate?id=ended', {});
  await Bun.sleep(3500);
  const ended = await status(1, 'ended');
  check(
    '4 a paused instance does not go on when its sleep ends, and does after resume; a terminated one never ships',
    pausing.status === 200 &&
      held.status === 'paused' &&
      JSON.stringify(heldSteps) === '["reserve","charge"]' &&
      resumed.status === 'complete' &&
      ended.status === 'terminated' &&
      JSON.stringify(await steps('ended')) === '["reserve","charge"]',
    { pausing, held, heldSteps, resumed, ended },
  );

  // ---- 5: the owner of a waiting instance is killed ------------------------------------------------
  await start(0, 'survivor', { approval: true });
  await until('survivor', (s) => s.status === 'waiting');
  const first5 = owner('survivor');
  const before5 = await ran('survivor');
  kill(first5);
  const killedAt = Date.now();
  // Until the fleet has noticed the node is gone, a call to its cells fails; the sender asks again.
  let sent5 = await web(0, '/approve?id=survivor', { by: 'bob' });
  for (
    const from = Date.now();
    sent5.status !== 200 && Date.now() - from < 60_000;
    await Bun.sleep(500)
  )
    sent5 = await web(0, '/approve?id=survivor', { by: 'bob' });
  results.eventAcceptedAfterKillMs = Date.now() - killedAt;
  const survivor = await until('survivor', undefined, 90_000);
  results.eventAfterKillMs = Date.now() - killedAt;
  const after5 = await ran('survivor');
  check(
    `5 the node with a waiting instance (n${first5}) is killed: an event through another node reaches it, and it finishes there without repeating a step`,
    Number.isInteger(first5) &&
      sent5.status === 200 &&
      survivor.status === 'complete' &&
      survivor.output?.approval?.by === 'bob' &&
      JSON.stringify(after5.map((entry) => entry.step)) ===
        '["reserve","charge","ship"]' &&
      after5[2]?.process !== before5[0]?.process,
    { first5, sent5, survivor, after5 },
  );
  // (The fleet runs on two nodes from here; the killed one comes back for the next kill.)
  await fleet.start({
    name: `n${first5}`,
    port: ports[first5] as number,
    bucket,
    fleet: FLEET,
    appPort: (ports[first5] as number) + 100,
    keyFile,
  });
  alive = [0, 1, 2];

  // ---- 6: the owner is killed while a step runs ------------------------------------------------------
  await start(1, 'packing', { packMs: 6000 });
  let during: string[] = [];
  for (
    const from = Date.now();
    Date.now() - from < 20_000 && !during.includes('pack');
    await Bun.sleep(100)
  )
    during = await steps('packing');
  const first6 = owner('packing');
  kill(first6);
  const killed6 = Date.now();
  const packed = await until('packing', undefined, 120_000);
  results.stepAfterKillMs = Date.now() - killed6;
  const after6 = await ran('packing');
  check(
    `6 the node (n${first6}) is killed while the pack step runs: on another node that step runs again, the two before it do not, and the instance completes`,
    Number.isInteger(first6) &&
      packed.status === 'complete' &&
      JSON.stringify(after6.map((entry) => entry.step)) ===
        '["reserve","charge","pack","pack","ship"]' &&
      after6[3]?.process !== after6[2]?.process,
    { first6, packed, after6 },
  );

  // ---- 7: a release lands while an instance sleeps -----------------------------------------------------
  await start(0, 'upgraded', { settleMs: 12_000 });
  await until('upgraded', (s) => s.status === 'waiting');
  await release('v2');
  const upgraded = await until('upgraded', undefined, 90_000);
  const after7 = await ran('upgraded');
  check(
    "7 a release lands while an instance sleeps: it wakes in the new release's code and ships there, with what the old release's steps returned",
    upgraded.status === 'complete' &&
      upgraded.output?.shipped === 'shipped by v2' &&
      upgraded.output.charged.attempt === 1 &&
      JSON.stringify(
        after7.map((entry) => `${entry.step}@${entry.version}`),
      ) === '["reserve@v1","charge@v1","ship@v2"]',
    { upgraded, after7 },
  );
  log(
    `timings: ${JSON.stringify({ eventAcceptedAfterKillMs: results.eventAcceptedAfterKillMs, eventAfterKillMs: results.eventAfterKillMs, stepAfterKillMs: results.stepAfterKillMs })}`,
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
    ? 'workflows: all checks passed'
    : `workflows: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
