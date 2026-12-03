// `cell dev debug` on a local fleet of two nodes (docs/environments.md,
// "Debugging"): a debugger attaches to an environment's processes through a
// node's public listener, as it would through the fleet's hostname.
//
//   1. A session opens (`devDebug`): every node lists the environment's
//      processes with Bun's inspector, on both nodes.
//   2. A breakpoint in a Worker holds a request for HOLD seconds (95 by
//      default, past the delivery deadline, the stall limit and the
//      durability wait); the debugger reads a local, steps, resumes, and the
//      request answers.
//   3. The same in a Durable Object, through the other node (the node the
//      debugger reached passes the connection on, signed as a peer).
//   4. A wrong token gets 401; a protected environment is refused.
//   5. Another environment on the same nodes runs as it did: no inspector,
//      no session.
//   6. Ending the session takes the inspectors away: the processes run
//      without them, and the endpoint answers 401.
//
//   bun drills/debug.ts [--hold 95]

import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { type DebugTarget, devDebug } from '../cli/dev';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({ options: { hold: { type: 'string' } } });
const HOLD_S = Number(values.hold ?? 95);
const BASE = 23540;
const NODES = [
  { name: 'n0', port: BASE + 2, app: BASE + 100 },
  { name: 'n1', port: BASE + 4, app: BASE + 101 },
];
const fleet = new Fleet('/tmp/cell-drill-debug');
const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`,
  );
};

// A Worker with a marked line, and a Durable Object with one.
const src = join(fleet.dir, 'app');
mkdirSync(src, { recursive: true });
writeFileSync(
  join(src, 'worker.ts'),
  `import { DurableObject } from '${ROOT}/cloudflare/workers';
export class Counter extends DurableObject {
  async fetch(request: Request) {
    const where = 'OBJECT_MARK ' + new URL(request.url).search;
    const n = ((await this.ctx.storage.get<number>('n')) ?? 0) + 1;
    await this.ctx.storage.put('n', n);
    return new Response(JSON.stringify({ where, n }));
  }
}
export default {
  async fetch(request: Request, env: { COUNTER: DurableObjectNamespace }) {
    const url = new URL(request.url);
    const greeting = 'WORKER_MARK ' + url.pathname;
    if (url.pathname === '/do') return env.COUNTER.get(env.COUNTER.idFromName(url.searchParams.get('id') ?? 'one')).fetch(request);
    return new Response(greeting);
  },
};
`,
);
writeFileSync(
  join(src, 'cell.ts'),
  `import { namespace } from '${ROOT}/cell/index';
import { worker } from '${ROOT}/cloudflare/worker';
import module, { Counter } from './worker';
const counters = namespace('counters', { callers: ['app'] });
worker(module as never, {
  bindings: { COUNTER: { $binding: 'durable-object-namespace', cell: 'counter' } },
  durableObjects: { counter: { class: Counter as never, options: { namespace: counters } } },
});
`,
);
const built = await Bun.build({
  entrypoints: [join(src, 'cell.ts')],
  outdir: join(src, 'out'),
  target: 'bun',
});
if (!built.success) throw new AggregateError(built.logs, 'bundle');
const bundle = built.outputs[0]!.path;

const bucket = await fleet.bucket('cell-debug', BASE);
await initFleet(bucket.store, 'dev', 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, 'dev', key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
for (const node of NODES)
  await fleet.start({
    name: node.name,
    port: node.port,
    bucket,
    fleet: 'dev',
    appPort: node.app,
    keyFile,
  });

/** Every inspector socket under a node's run directory, for one environment. */
const sockets = (environment: string) =>
  NODES.flatMap(({ name }) => {
    const find = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? find(join(dir, entry.name))
          : entry.name === 'inspect.sock'
            ? [join(dir, entry.name)]
            : [],
      );
    try {
      return find(join(fleet.dir, `${name}-run`)).filter((path) =>
        path.includes(environment),
      );
    } catch {
      return [];
    }
  });

/** A debugger on a target: the WebKit inspector protocol, as VS Code's Bun extension speaks it. */
async function attach(url: string, mark: string) {
  const ws = new WebSocket(url);
  let id = 0;
  const pending = new Map<
    number,
    (value: { result?: Record<string, unknown>; error?: unknown }) => void
  >();
  const scripts: { scriptId: string; url: string }[] = [];
  let onPause:
    | ((params: {
        callFrames: {
          callFrameId: string;
          functionName: string;
          location: { lineNumber: number };
        }[];
      }) => void)
    | null = null;
  const send = (method: string, params: object = {}) =>
    new Promise<{ result?: Record<string, unknown>; error?: unknown }>(
      (resolve) => {
        const n = ++id;
        pending.set(n, resolve);
        ws.send(JSON.stringify({ id: n, method, params }));
        setTimeout(
          () => pending.delete(n) && resolve({ error: `${method}: no answer` }),
          15_000,
        );
      },
    );
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id !== undefined) pending.get(message.id)?.(message);
    if (message.method === 'Debugger.scriptParsed')
      scripts.push(message.params);
    if (message.method === 'Debugger.paused') onPause?.(message.params);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  await send('Inspector.enable');
  await send('Debugger.enable');
  await send('Debugger.setBreakpointsActive', { active: true });
  await Bun.sleep(500);
  let set = false;
  for (const script of scripts) {
    const source = (
      await send('Debugger.getScriptSource', { scriptId: script.scriptId })
    ).result?.scriptSource;
    const line =
      typeof source === 'string'
        ? source.split('\n').findIndex((text) => text.includes(mark))
        : -1;
    if (line < 0) continue;
    // The line after the marker's: its local is set.
    await send('Debugger.setBreakpoint', {
      location: { scriptId: script.scriptId, lineNumber: line + 1 },
    });
    set = true;
    break;
  }
  await send('Inspector.initialized');
  return {
    set,
    send,
    paused: () =>
      new Promise<Parameters<NonNullable<typeof onPause>>[0]>((resolve) => {
        onPause = resolve;
      }),
    close: () => ws.close(),
  };
}

const results: Record<string, unknown> = {};
const stop = new AbortController();
try {
  const main = await createEnvironment(bucket.store, 'dev', 'dbg', 'main', {});
  const other = await createEnvironment(
    bucket.store,
    'dev',
    'dbg',
    'other',
    {},
  );
  const shielded = await createEnvironment(bucket.store, 'dev', 'dbg', 'prod', {
    protected: true,
  });
  await waitForGeneration(bucket.store, 'dev', shielded.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  for (const env of [main, other]) {
    const deployed = await deploy({
      store: bucket.store,
      bundle,
      app: bundle,
      deployment: 'dbg',
      environment: env.route.id,
      name: env.route.name,
      vars: {},
      fleet: 'dev',
    });
    if (deployed.seq !== null)
      await waitForNodes(bucket.store, 'dbg', env.route.id, deployed.seq, {
        timeoutMs: 60_000,
      });
  }
  const host = (env: typeof main) => env.route.hostnames[0]!;
  const get = (
    env: typeof main,
    node: (typeof NODES)[number],
    path: string,
    timeoutMs = 300_000,
  ) => {
    const started = performance.now();
    return fetch(`http://127.0.0.1:${node.app}${path}`, {
      headers: { host: host(env) },
      signal: AbortSignal.timeout(timeoutMs),
    })
      .then(async (r) => ({
        status: r.status,
        body: (await r.text()).slice(0, 200),
        ms: Math.round(performance.now() - started),
      }))
      .catch((error: Error) => ({
        status: 0,
        body: error.message,
        ms: Math.round(performance.now() - started),
      }));
  };
  const n0 = NODES[0]!;
  const n1 = NODES[1]!;
  for (const env of [main, other])
    for (const node of NODES) await get(env, node, '/warm');

  // 1. The session.
  let targets: DebugTarget[] = [];
  const debugging = devDebug({
    store: bucket.store,
    fleet: 'dev',
    deployment: 'dbg',
    environment: 'main',
    forMs: 30 * 60_000,
    baseUrl: `http://127.0.0.1:${n0.app}`,
    port: BASE + 300,
    signal: stop.signal,
    report: (listed) => {
      targets = listed;
      log(`targets: ${listed.map((t) => `${t.kind}@${t.node}`).join(', ')}`);
    },
  });
  // Requests start the environment's processes on its debugging host, on both nodes.
  const deadline = Date.now() + 90_000;
  while (
    Date.now() < deadline &&
    !(
      ['n0', 'n1'].every((node) =>
        targets.some((t) => t.node === node && t.kind === 'worker'),
      ) && targets.some((t) => t.kind === 'objects')
    )
  ) {
    for (const node of NODES) await get(main, node, '/wake', 10_000);
    await get(main, n0, '/do?id=one', 20_000);
    await get(main, n0, '/do?id=two', 20_000);
    await Bun.sleep(2_000);
  }
  check(
    "1 a session lists the environment's processes with an inspector, on both nodes",
    ['n0', 'n1'].every((node) =>
      targets.some((t) => t.node === node && t.kind === 'worker'),
    ) && targets.some((t) => t.kind === 'objects'),
    targets,
  );

  // 2. A Worker paused past every timer.
  const worker = targets.find((t) => t.kind === 'worker' && t.node === 'n0')!;
  const workerDebugger = await attach(worker.url, 'WORKER_MARK');
  {
    const paused = workerDebugger.paused();
    const request = get(main, n0, '/held-worker');
    const pause = await Promise.race([
      paused,
      Bun.sleep(20_000).then(() => null),
    ]);
    const frame = pause?.callFrames[0];
    const local =
      frame === undefined
        ? undefined
        : (
            await workerDebugger.send('Debugger.evaluateOnCallFrame', {
              callFrameId: frame.callFrameId,
              expression: 'greeting',
            })
          ).result;
    await Bun.sleep(HOLD_S * 1000);
    await workerDebugger.send('Debugger.stepOver');
    await workerDebugger.send('Debugger.resume');
    const answer = await request;
    results.worker = { set: workerDebugger.set, local, answer };
    check(
      `2 a Worker held ${HOLD_S} s at a breakpoint reads its local, steps and answers`,
      workerDebugger.set &&
        (local as { result?: { value?: string } } | undefined)?.result
          ?.value === 'WORKER_MARK /held-worker' &&
        answer.status === 200 &&
        answer.body === 'WORKER_MARK /held-worker',
      results.worker,
    );
    workerDebugger.close();
  }

  // 3. A Durable Object on the other node, its debugger through n0: a
  // debugger on every objects process, and objects asked for until one
  // runs on n1.
  const objectDebuggers = await Promise.all(
    targets
      .filter((t) => t.kind === 'objects')
      .map((t) => attach(t.url, 'OBJECT_MARK').then((d) => ({ target: t, d }))),
  );
  {
    let held: {
      id: string;
      pause: {
        target: DebugTarget;
        d: Awaited<ReturnType<typeof attach>>;
        params: { callFrames: { callFrameId: string }[] };
      };
      request: ReturnType<typeof get>;
    } | null = null;
    for (const id of [
      'one',
      'two',
      'three',
      'four',
      'five',
      'six',
      'seven',
      'eight',
    ]) {
      const paused = Promise.race(
        objectDebuggers.map(({ target, d }) =>
          d.paused().then((params) => ({ target, d, params })),
        ),
      );
      const request = get(main, n1, `/do?id=${id}&held`);
      const pause = await Promise.race([
        paused,
        Bun.sleep(20_000).then(() => null),
      ]);
      if (pause === null) break;
      if (pause.target.node === 'n1') {
        held = { id, pause, request };
        break;
      }
      await pause.d.send('Debugger.resume');
      await request;
    }
    const frame = held?.pause.params.callFrames[0];
    const local =
      held === null || frame === undefined
        ? undefined
        : (
            await held.pause.d.send('Debugger.evaluateOnCallFrame', {
              callFrameId: frame.callFrameId,
              expression: 'where',
            })
          ).result;
    if (held !== null) {
      await Bun.sleep(HOLD_S * 1000);
      await held.pause.d.send('Debugger.stepOver');
      await held.pause.d.send('Debugger.resume');
    }
    const answer = held === null ? null : await held.request;
    results.object = {
      object: held?.id,
      pausedOn: held?.pause.target.id,
      local,
      answer,
      objectTargets: objectDebuggers.map(({ target }) => target.id),
    };
    check(
      `3 a Durable Object on n1, its debugger through n0, held ${HOLD_S} s, reads its local and answers`,
      held !== null &&
        (local as { result?: { value?: string } } | undefined)?.result
          ?.value === `OBJECT_MARK ?id=${held.id}&held` &&
        answer?.status === 200,
      results.object,
    );
    for (const { d } of objectDebuggers) d.close();
  }

  // 4. Refusals.
  const wrong = await fetch(
    `http://127.0.0.1:${n0.app}/_cell/debug/dbg/${main.route.id}/targets`,
    { headers: { authorization: 'Bearer nope' } },
  );
  check('4 a wrong token gets 401', wrong.status === 401, wrong.status);
  const refused = await devDebug({
    store: bucket.store,
    fleet: 'dev',
    deployment: 'dbg',
    environment: 'prod',
    baseUrl: `http://127.0.0.1:${n0.app}`,
  }).then(
    () => 'opened',
    (error: Error) => error.message,
  );
  check(
    '4 a protected environment is refused',
    refused.includes('protected'),
    refused,
  );

  // 5. The other environment.
  check(
    '5 another environment on the same nodes has no inspector',
    sockets(other.route.id).length === 0,
    sockets(other.route.id),
  );
  const otherTargets = await fetch(
    `http://127.0.0.1:${n0.app}/_cell/debug/dbg/${other.route.id}/targets`,
    { headers: { authorization: 'Bearer nope' } },
  );
  check('5 and no session', otherTargets.status === 401, otherTargets.status);
  const otherAnswer = await get(other, n1, '/do?id=one');
  check('5 and answers as before', otherAnswer.status === 200, otherAnswer);

  // 6. The end.
  stop.abort();
  const ended = await debugging;
  const gone = Date.now() + 60_000;
  while (Date.now() < gone && sockets(main.route.id).length > 0) {
    for (const node of NODES) await get(main, node, '/after', 10_000);
    await Bun.sleep(2_000);
  }
  const after = await fetch(
    `http://127.0.0.1:${n0.app}/_cell/debug/dbg/${main.route.id}/targets`,
    { headers: { authorization: 'Bearer nope' } },
  );
  const answers = await Promise.all(
    NODES.map((node) => get(main, node, '/do?id=one')),
  );
  check(
    '6 ending the session takes the inspectors away, and the environment answers',
    ended.ended &&
      sockets(main.route.id).length === 0 &&
      after.status === 401 &&
      answers.every((a) => a.status === 200),
    { ended, sockets: sockets(main.route.id), after: after.status, answers },
  );
} catch (error) {
  check(
    'the drill ran',
    false,
    String(error instanceof Error ? error.stack : error),
  );
} finally {
  stop.abort();
  writeFileSync(
    join(fleet.dir, 'results.json'),
    JSON.stringify({ checks, results }, null, 2),
  );
  fleet.stop();
}
const failed = checks.filter((c) => !c.ok);
log(
  failed.length === 0
    ? 'debug drill: all checks passed'
    : `debug drill: ${failed.length} failed`,
);
process.exit(failed.length === 0 ? 0 : 1);
