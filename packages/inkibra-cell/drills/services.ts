// `service()` between deployments on one fleet (docs/environments.md,
// "Services"), on three celld nodes over one bucket. `web`'s `agent` cells
// charge `billing`'s `account` cells and ask `billing`'s app:
//
//   1. A call reaches the other deployment's environment of the same name:
//      `web/main` charges `billing/main`, `web/pr-1` charges `billing/pr-1`.
//   2. With no environment of that name, and no binding, the call fails
//      and says how to bind one.
//   3. `services bind billing --to main` sends that environment's calls to
//      `billing/main`: its cells and its app. The app sees the caller as
//      `deployment:web`, named by the node.
//   4. Rebinding moves them; unbinding returns to the same name.
//   5. A cell of `billing` cannot be called from outside as `web`: the
//      namespace's callers still hold.
//
// usage: bun drills/services.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  bindService,
  createEnvironment,
  initFleet,
  unbindService,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { callCell, type CallResult, Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/services' },
    out: { type: 'string', default: '/tmp/inkibra-cell/services.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const FLEET = 'dev';
const BASE = 20540;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const fixtures = join(ROOT, 'celld-node/__tests__/fixtures/services');

const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 700)}`}`,
  );
  if (!ok) failures.push(what);
}

async function call<T>(
  scope: string,
  method: string,
  args: unknown[],
  within = 30_000,
): Promise<CallResult<T>> {
  const started = Date.now();
  let last: CallResult<T> = { ok: false, code: 'NONE' };
  for (let attempt = 0; Date.now() - started < within; attempt++) {
    last = await callCell<T>(
      ports[attempt % ports.length] as number,
      scope,
      method,
      args,
    );
    if (last.ok) return last;
    await Bun.sleep(200);
  }
  return last;
}
function build(entry: string): string {
  const file = join(fleet.dir, entry.replace('.ts', '.js'));
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(fixtures, entry),
    '--target',
    'bun',
    '--outfile',
    file,
  ]);
  if (built.exitCode !== 0)
    throw new Error(`bun build ${entry}: ${built.stderr}`);
  return file;
}

const bucket = await fleet.bucket('cell-services', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `n${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
  });
const bundles = {
  web: build('web.ts'),
  billing: build('billing.ts'),
  billingApp: build('billing-app.ts'),
};

async function environment(deployment: 'web' | 'billing', name: string) {
  const made = await createEnvironment(bucket.store, FLEET, deployment, name, {
    switches: { effects: 'on' },
  });
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const deployed = await deploy({
    store: bucket.store,
    bundle: bundles[deployment],
    ...(deployment === 'billing' ? { app: bundles.billingApp } : {}),
    deployment,
    environment: made.route.id,
    name,
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, deployment, made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  return made.route;
}
const agent = (id: string, key: string) => `agent:web$${id}$${key}`;
const account = (id: string) => `account:billing$${id}$main`;
/** What `billing`'s environment `id` holds, read through its own app's caller (`app` is allowed; ingress is not). */
async function held(route: { hostnames: string[] }) {
  const response = await fetch(
    `http://127.0.0.1:${(ports[0] as number) + 100}/`,
    {
      headers: { host: route.hostnames[0] as string },
      signal: AbortSignal.timeout(20_000),
    },
  );
  return ((await response.json()) as { ids: number[] }).ids;
}
const applied = async (deployment: string, id: string, seq: number | null) => {
  if (seq === null) throw new Error('nothing was written');
  const nodes = await waitForNodes(bucket.store, deployment, id, seq, {
    timeoutMs: 60_000,
    intervalMs: 200,
  });
  if (!nodes.applied) throw new Error(`entry ${seq} did not reach every node`);
};

try {
  const billingMain = await environment('billing', 'main');
  const billingPr1 = await environment('billing', 'pr-1');
  const webMain = await environment('web', 'main');
  const webPr1 = await environment('web', 'pr-1');
  const webPr2 = await environment('web', 'pr-2');

  // ---- 1 ----------------------------------------------------------------------
  const fromMain = await call(agent(webMain.id, 'a'), 'charge', [1, 10]);
  const fromPr1 = await call(agent(webPr1.id, 'a'), 'charge', [2, 20]);
  const after1 = { main: await held(billingMain), pr1: await held(billingPr1) };
  check(
    "1 a call reaches the other deployment's environment of the same name",
    fromMain.ok &&
      fromPr1.ok &&
      JSON.stringify(after1) === JSON.stringify({ main: [1], pr1: [2] }),
    { fromMain, fromPr1, after1 },
  );

  // ---- 2 ----------------------------------------------------------------------
  const unbound = await call(agent(webPr2.id, 'a'), 'charge', [3, 30], 4000);
  check(
    '2 with no environment of that name and no binding, the call fails and says how to bind',
    !unbound.ok && /services bind billing/.test(unbound.message ?? ''),
    unbound,
  );

  // ---- 3 ----------------------------------------------------------------------
  await applied(
    'web',
    webPr2.id,
    (
      await bindService(bucket.store, FLEET, 'web', webPr2.id, {
        deployment: 'billing',
        name: 'main',
      })
    ).seq,
  );
  const bound = await call(agent(webPr2.id, 'a'), 'charge', [3, 30]);
  const asked = await call<{
    status: number;
    body: { caller: string; path: string; ids: number[] };
  }>(agent(webPr2.id, 'a'), 'ask', ['/status']);
  const after3 = { main: await held(billingMain), pr1: await held(billingPr1) };
  check(
    "3 a binding sends the environment's calls to the environment it names",
    bound.ok &&
      JSON.stringify(after3) === JSON.stringify({ main: [1, 3], pr1: [2] }),
    { bound, after3 },
  );
  check(
    "3 its fetch reaches that environment's app, which sees the caller as deployment:web",
    asked.ok &&
      asked.value.status === 200 &&
      asked.value.body.caller === 'deployment:web' &&
      asked.value.body.path === '/status' &&
      JSON.stringify(asked.value.body.ids) === '[1,3]',
    asked,
  );

  // ---- 4 ----------------------------------------------------------------------
  await applied(
    'web',
    webPr2.id,
    (
      await bindService(bucket.store, FLEET, 'web', webPr2.id, {
        deployment: 'billing',
        name: 'pr-1',
      })
    ).seq,
  );
  const rebound = await call(agent(webPr2.id, 'a'), 'charge', [4, 40]);
  await applied(
    'web',
    webPr2.id,
    (await unbindService(bucket.store, 'web', webPr2.id, 'billing')).seq,
  );
  const unboundAgain = await call(
    agent(webPr2.id, 'a'),
    'charge',
    [5, 50],
    4000,
  );
  const after4 = { main: await held(billingMain), pr1: await held(billingPr1) };
  check(
    '4 rebinding moves the calls; unbinding returns to the same name',
    rebound.ok &&
      !unboundAgain.ok &&
      JSON.stringify(after4) === JSON.stringify({ main: [1, 3], pr1: [2, 4] }),
    { rebound, unboundAgain, after4 },
  );

  // ---- 5 ----------------------------------------------------------------------
  const direct = await call(account(billingMain.id), 'charge', [99, 1], 4000);
  const after5 = await held(billingMain);
  check(
    "5 billing's cell cannot be called from the node's ingress: its callers still hold",
    !direct.ok && direct.code === 'CAPABILITY' && !after5.includes(99),
    { direct, after5 },
  );
  results.held = { main: after5, pr1: await held(billingPr1) };
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'services: all checks passed'
    : `services: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
