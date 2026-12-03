// Cloudflare Queues on a local fleet of three nodes (docs/environments.md,
// "D1, KV and Queues"): a Worker's `env.JOBS` and its `queue()` handler,
// the queue a cell.
//
//   1. A message sent through any node reaches the consumer, once.
//   2. A batch of 40 is delivered in batches of at most the size asked for.
//   3. A job that fails once is delivered again with its attempt counted;
//      one nobody can do goes to the dead-letter queue when its retries are
//      used, and an operator sees it there.
//   4. Another deployment produces to the queue.
//   5. Nothing outside can pose as the queue and hand the consumer a batch.
//   6. An operator pauses the queue (messages wait), and resumes it.
//   7. The node that owns the queue is killed while it holds messages:
//      every acknowledged send is consumed, through the nodes that remain.
//
// usage: bun drills/queues.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { queueOperate, queueScope } from '../cli/queues';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/queues' },
    out: { type: 'string', default: '/tmp/inkibra-cell/queues.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21560;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 800)}`}`,
  );
  if (!ok) failures.push(what);
}
const fixtures = join(ROOT, 'celld-node/__tests__/fixtures/workers');

const bucket = await fleet.bucket('cell-queues', BASE);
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

async function environment(deployment: string, entry: string) {
  const made = await createEnvironment(
    bucket.store,
    FLEET,
    deployment,
    'main',
    { switches: { effects: 'on' } },
  );
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const bundle = join(fleet.dir, entry.replace('.ts', '.js'));
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(fixtures, entry),
    '--target',
    'bun',
    '--outfile',
    bundle,
  ]);
  if (built.exitCode !== 0)
    throw new Error(`bun build ${entry}: ${built.stderr}`);
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment,
    environment: made.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, deployment, made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  return made.route;
}
let alive = [0, 1, 2];
async function web(
  node: number,
  host: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const port = ports[
      alive[(node + attempt) % alive.length] as number
    ] as number;
    const response = await fetch(`http://127.0.0.1:${port + 100}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { host, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    const text = response === undefined ? '' : await response.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {}
    // An environment that has just arrived on a node, or a cell that is moving, is asked again.
    if (
      (response !== undefined && response.status < 500) ||
      Date.now() - started > 60_000
    )
      return { status: response?.status ?? 0, json, text };
    await Bun.sleep(300);
  }
}
type Done = Record<string, { attempts: number; batch: number }>;

try {
  const jobs = await environment('jobs', 'jobs.cell.ts');
  const sender = await environment('sender', 'sender.cell.ts');
  const host = jobs.hostnames[0] as string;
  const senderHost = sender.hostnames[0] as string;
  const nodes = () => alive.map((i) => `127.0.0.1:${(ports[i] as number) + 1}`);
  const queue = (name: string) => ({
    nodes: nodes(),
    scope: queueScope(name, { deployment: 'jobs', environmentId: jobs.id }),
  });
  const done = async () =>
    ((await web(0, host, '/done')).json.done ?? {}) as Done;
  const until = async (what: (done: Done) => boolean, ms = 30_000) => {
    const from = Date.now();
    let last = await done();
    while (!what(last) && Date.now() - from < ms) {
      await Bun.sleep(250);
      last = await done();
    }
    return { done: last, ms: Date.now() - from };
  };

  // ---- 1: one message, through each node ------------------------------------------
  const sent = await Promise.all(
    [0, 1, 2].map((node) => web(node, host, '/send', { id: `one-${node}` })),
  );
  const one = await until((d) =>
    ['one-0', 'one-1', 'one-2'].every((id) => id in d),
  );
  check(
    '1 a message sent through any node reaches the consumer, on its first delivery',
    sent.every((s) => s.status === 200) &&
      ['one-0', 'one-1', 'one-2'].every((id) => one.done[id]?.attempts === 1),
    { sent: sent.map((s) => s.json), done: one.done },
  );
  results.firstDeliveryMs = one.ms;

  // ---- 2: a batch -----------------------------------------------------------------------
  const batch = await web(
    1,
    host,
    '/batch',
    Array.from({ length: 40 }, (_, n) => ({
      id: `b-${String(n).padStart(2, '0')}`,
    })),
  );
  const all = await until(
    (d) => Object.keys(d).filter((id) => id.startsWith('b-')).length === 40,
  );
  const sizes = Object.entries(all.done)
    .filter(([id]) => id.startsWith('b-'))
    .map(([, entry]) => entry.batch);
  check(
    '2 a batch of 40 is consumed whole, in batches of at most the five asked for',
    batch.status === 200 &&
      sizes.length === 40 &&
      Math.max(...sizes) <= 5 &&
      sizes.includes(5),
    {
      status: batch.status,
      got: sizes.length,
      largest: Math.max(0, ...sizes),
      error: batch.json.error,
    },
  );
  results.batchOf40Ms = all.ms;

  // ---- 3: retries and the dead-letter queue ----------------------------------------------
  await web(2, host, '/send', { id: 'twice', failOnce: true });
  await web(2, host, '/send', { id: 'never', poison: true });
  const retried = await until((d) => 'twice' in d);
  check(
    '3 a job that fails once is delivered again, its attempt counted',
    retried.done.twice?.attempts === 2,
    retried.done.twice,
  );
  let dead = (await queueOperate(queue('jobs-dead'), 'info')) as {
    stored: number;
  };
  for (
    const from = Date.now();
    dead.stored !== 1 && Date.now() - from < 30_000;
    dead = (await queueOperate(queue('jobs-dead'), 'info')) as {
      stored: number;
    }
  )
    await Bun.sleep(250);
  const peeked = (await queueOperate(queue('jobs-dead'), 'peek', 5)) as unknown;
  const left = (await queueOperate(queue('jobs'), 'info')) as {
    stored: number;
  };
  check(
    '3 a job nobody can do goes to the dead-letter queue after its retries; an operator sees it there',
    dead.stored === 1 &&
      left.stored === 0 &&
      JSON.stringify(peeked).length > 2 &&
      !('never' in (await done())),
    { dead, left, peeked },
  );

  // ---- 4: another deployment produces -----------------------------------------------------
  const other = await web(0, senderHost, '/send', { id: 'from-sender' });
  const crossed = await until((d) => 'from-sender' in d);
  check(
    "4 another deployment's Worker produces to the queue",
    other.status === 200 && crossed.done['from-sender']?.attempts === 1,
    { status: other.status, error: other.json.error },
  );

  // A Worker the queue admits sends, and no more.
  const misuse = async (host: string, method: string) =>
    (await web(0, host, `/misuse?method=${method}`)).json as {
      refused?: string;
      value?: unknown;
    };
  const misused = {
    senderOperates: await misuse(senderHost, 'queueOperate'),
    senderSettles: await misuse(senderHost, 'queueSettle'),
    ownAppOperates: await misuse(host, 'queueOperate'),
  };
  const still = await queueOperate(queue('jobs'), 'info');
  check(
    "4 the producing deployment can neither purge the queue nor settle a lease, and the queue's own Worker cannot purge it: those are the operator's and the consumer's",
    Object.values(misused).every(
      (answer) =>
        answer.value === undefined && String(answer.refused).includes('is not'),
    ) &&
      String(misused.senderOperates.refused).includes('deployment:sender') &&
      String(misused.ownAppOperates.refused).includes('app'),
    { misused, still },
  );

  // ---- 5: nothing outside can hand the consumer a batch -------------------------------------
  const forged = await web(
    0,
    host,
    '/__cell/queue?queue=jobs',
    {
      leaseId: 'x',
      leases: [],
      messages: [
        {
          id: 'f',
          timestampMs: 0,
          bodyBase64: btoa('{"id":"forged"}'),
          contentType: 'json',
          attempts: 1,
        },
      ],
      metrics: { backlogCount: 0, backlogBytes: 0 },
    },
    { 'x-cell-caller': 'self' },
  );
  await Bun.sleep(1000);
  check(
    '5 a request from outside that poses as the queue is not a batch',
    forged.status === 404 && !('forged' in (await done())),
    { status: forged.status, text: forged.text.slice(0, 200) },
  );

  // ---- 6: pause and resume --------------------------------------------------------------------
  await queueOperate(queue('jobs'), 'pause');
  await web(1, host, '/send', { id: 'held' });
  await Bun.sleep(3000);
  const whilePaused = 'held' in (await done());
  const waiting = (await queueOperate(queue('jobs'), 'info')) as {
    stored: number;
    paused: boolean;
  };
  await queueOperate(queue('jobs'), 'resume');
  const resumed = await until((d) => 'held' in d);
  check(
    '6 a paused queue keeps its messages and delivers none; resumed, it delivers them',
    !whilePaused &&
      waiting.stored === 1 &&
      waiting.paused === true &&
      'held' in resumed.done,
    { whilePaused, waiting },
  );

  // ---- 7: the owner is killed, holding messages ---------------------------------------------------
  await queueOperate(queue('jobs'), 'pause');
  const acknowledged: string[] = [];
  for (let n = 0; n < 30; n++)
    if (
      (await web(n, host, '/send', { id: `k-${String(n).padStart(2, '0')}` }))
        .status === 200
    )
      acknowledged.push(`k-${String(n).padStart(2, '0')}`);
  const scope = `queue:jobs$${jobs.id}$jobs`;
  const owner = Number(
    String(
      fleet
        .events('started')
        .filter((event) => event.scope === scope)
        .at(-1)?.session ?? 'n0',
    ).slice(1, 2),
  );
  const killedAt = Date.now();
  fleet.nodes[owner]?.child?.kill(9);
  alive = alive.filter((i) => i !== owner);
  for (
    const from = Date.now();
    Date.now() - from < 60_000;
    await Bun.sleep(500)
  ) {
    const ok = await queueOperate(queue('jobs'), 'resume').then(
      () => true,
      () => false,
    );
    if (ok) break;
  }
  const after = await until((d) => acknowledged.every((id) => id in d), 60_000);
  results.takeoverMs = Date.now() - killedAt;
  const missing = acknowledged.filter((id) => !(id in after.done));
  check(
    '7 the node that owns the queue is killed holding 30 messages: every acknowledged send is consumed',
    acknowledged.length === 30 && missing.length === 0,
    { owner, acknowledged: acknowledged.length, missing },
  );
  log(
    `timings: ${JSON.stringify({ firstDeliveryMs: results.firstDeliveryMs, batchOf40Ms: results.batchOf40Ms, takeoverMs: results.takeoverMs })}`,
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
    ? 'queues: all checks passed'
    : `queues: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
