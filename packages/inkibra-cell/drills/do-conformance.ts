// Durable Object conformance: the same Worker (fixtures/do-conformance/
// worker.ts) on Cloudflare and on Cell, every check's report compared.
//
//   bun drills/do-conformance.ts --cloudflare
//       deploys the Worker as `cell-conf-do` on Cloudflare (token in
//       $CELL_SECRETS_DIR/cf.token), runs the checks against it, records the
//       reports in fixtures/do-conformance/cloudflare.json and deletes it.
//   bun drills/do-conformance.ts
//       runs the Worker on a Cell node (celld, MinIO) and compares each
//       check's report with Cloudflare's recorded one.
//
// The checks: RPC (structured values, errors, stubs, streams, Request and
// Response), ctx.exports loopback entrypoints with props, ids (idFromString,
// newUniqueId), SQL storage, transactions, key-value storage, alarms,
// blockConcurrencyWhile, WebSocket hibernation (tags, attachments,
// auto-response, close), and the request signal (enable_request_signal,
// request_signal_passthrough).

import { readFileSync, writeFileSync } from 'node:fs';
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
    /** Ports from here: runs of other drills on one machine keep apart. */
    base: { type: 'string', default: '20940' },
    cloudflare: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
    dir: { type: 'string', default: '/tmp/inkibra-cell/do-conformance' },
    /** Only these checks, comma-separated (on Cell; the others are not compared). */
    only: { type: 'string' },
  },
});
const only = (values.only as string | undefined)?.split(',');
const FIXTURE = join(ROOT, 'drills/fixtures/do-conformance');
const RECORDED = join(FIXTURE, 'cloudflare.json');
const ACCOUNT = '2ed07d2f77ecb2aa43ca99a9c970597c';
const SCRIPT = 'cell-conf-do';
/** The other Worker on Cloudflare, which the conformance Worker's service bindings reach. */
const SVC_SCRIPT = `${SCRIPT}-svc`;

type Target = { url: string; headers: Record<string, string>; ws: string };
type Reports = Record<string, unknown>;

async function get(
  target: Target,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return await fetch(`${target.url}${path}`, {
    ...init,
    headers: {
      ...target.headers,
      ...(init?.headers as Record<string, string>),
    },
  });
}

async function check(
  target: Target,
  name: string,
  run: string,
): Promise<unknown> {
  const response = await get(target, `/t/${name}?run=${run}`, {
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { status: response.status, text: text.slice(0, 500) };
  }
}

/** A client's socket, with what it heard and how it closed. */
function socket(target: Target, run: string, tags: string) {
  const heard: string[] = [];
  let closed: { code: number; reason: string } | undefined;
  const ws = new WebSocket(`${target.ws}/ws?run=${run}&tags=${tags}`, {
    headers: target.headers,
    protocols: ['cell.v1', 'cell.v0'],
  } as never);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (event) =>
    heard.push(
      typeof event.data === 'string'
        ? event.data
        : `<${(event.data as ArrayBuffer).byteLength} bytes>`,
    );
  ws.onclose = (event) => {
    closed = { code: event.code, reason: event.reason };
  };
  const open = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('the socket did not open'));
  });
  const next = async (count: number) => {
    const until = Date.now() + 10_000;
    while (heard.length < count && Date.now() < until) await Bun.sleep(20);
  };
  return { ws, heard, open, next, closed: () => closed };
}

async function runAll(target: Target): Promise<Reports> {
  const run = crypto.randomUUID().slice(0, 8);
  const reports: Reports = {};
  for (const name of [
    'rpc',
    'outputs',
    'reentry',
    'service',
    'globals',
    'callbacks',
    'pipelining',
    'streams',
    'lifecycle',
    'exports',
    'ids',
    'sql',
    'transactions',
    'kv',
    'alarms',
    'blocking',
  ].filter((name) => only === undefined || only.includes(name))) {
    reports[name] = await check(target, name, run);
    log(`${name} done`);
  }
  if (only !== undefined && !only.includes('websockets'))
    return JSON.parse(
      JSON.stringify(reports).replaceAll(run, 'RUN'),
    ) as Reports;
  // ---- WebSocket hibernation ----
  // (A workers.dev route may refuse a first upgrade while it settles.)
  const opened = async (tags: string) => {
    for (let attempt = 0; ; attempt++) {
      const made = socket(target, run, tags);
      try {
        await made.open;
        return made;
      } catch (error) {
        if (attempt === 5) throw error;
        await Bun.sleep(1000);
      }
    }
  };
  const a = await opened('blue,green');
  const b = await opened('red');
  a.ws.send('hello');
  await a.next(1);
  a.ws.send('ping');
  await a.next(2);
  a.ws.send('state');
  await a.next(3);
  a.ws.send('big');
  await a.next(4);
  a.ws.send(new Uint8Array([1, 2, 3, 4]));
  await a.next(5);
  const during = await check(target, 'sockets', run);
  b.ws.close(1000, 'bye');
  await Bun.sleep(1000);
  const afterClose = await check(target, 'sockets', run);
  a.ws.send('close');
  const until = Date.now() + 10_000;
  while (a.closed() === undefined && Date.now() < until) await Bun.sleep(20);
  reports.websockets = {
    protocol: a.ws.protocol,
    heard: a.heard,
    during,
    afterClose,
    serverClosed: a.closed() ?? null,
  };
  log('websockets done');
  // ---- the request signal ----
  const abandon = async (path: string) => {
    const controller = new AbortController();
    const pending = get(target, `${path}?run=${run}`, {
      signal: controller.signal,
    }).catch(() => 'aborted');
    await Bun.sleep(700);
    controller.abort();
    await pending;
  };
  await abandon('/slow');
  await abandon('/worker-signal');
  await Bun.sleep(4000);
  reports.signal = {
    object: await check(target, 'signal', run),
    worker: await (await get(target, `/worker-signal-state?run=${run}`)).json(),
  };
  log('signal done');
  // (Object names carry the run.)
  return JSON.parse(JSON.stringify(reports).replaceAll(run, 'RUN')) as Reports;
}

async function buildWorker(
  dir: string,
  cell: boolean,
  /** The other Worker (svc.ts), not the conformance Worker. */
  other = false,
): Promise<string> {
  const entry = other
    ? cell
      ? 'svc-cell.ts'
      : 'svc.ts'
    : cell
      ? 'cell.ts'
      : 'worker.ts';
  const built = await Bun.build({
    entrypoints: [join(FIXTURE, entry)],
    target: cell ? 'bun' : 'browser',
    format: 'esm',
    ...(cell
      ? { plugins: [cloudflareOnCell] }
      : { external: ['cloudflare:workers', 'node:*'] }),
  });
  if (!built.success) throw new Error(built.logs.join('\n'));
  const file = join(
    dir,
    `${other ? 'svc' : 'conformance'}.${cell ? 'cell' : 'worker'}.js`,
  );
  writeFileSync(file, await built.outputs[0]!.text());
  return file;
}

async function cloudflare(): Promise<void> {
  const token = readFileSync(
    `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cf.token`,
    'utf8',
  ).trim();
  const api = (path: string, init?: RequestInit) =>
    fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init?.headers as Record<string, string>),
      },
    }).then(async (response) => {
      const body = (await response.json()) as {
        success: boolean;
        errors: unknown;
        result: unknown;
      };
      if (!body.success)
        throw new Error(`${path}: ${JSON.stringify(body.errors)}`);
      return body.result;
    });
  Bun.spawnSync(['mkdir', '-p', values.dir as string]);
  // The other Worker, which the conformance Worker's service bindings reach.
  const svcFile = await buildWorker(values.dir as string, false, true);
  const svcForm = new FormData();
  svcForm.append(
    'metadata',
    JSON.stringify({
      main_module: 'svc.js',
      compatibility_date: '2026-08-27',
      compatibility_flags: ['nodejs_compat'],
      bindings: [],
    }),
  );
  svcForm.append(
    'svc.js',
    new Blob([readFileSync(svcFile)], {
      type: 'application/javascript+module',
    }),
    'svc.js',
  );
  await api(`/workers/scripts/${SVC_SCRIPT}`, { method: 'PUT', body: svcForm });
  const file = await buildWorker(values.dir as string, false);
  const form = new FormData();
  form.append(
    'metadata',
    JSON.stringify({
      main_module: 'worker.js',
      compatibility_date: '2026-08-27',
      compatibility_flags: [
        'nodejs_compat',
        'enable_request_signal',
        'request_signal_passthrough',
      ],
      bindings: [
        { type: 'durable_object_namespace', name: 'CONF', class_name: 'Conf' },
        {
          type: 'durable_object_namespace',
          name: 'OTHER',
          class_name: 'Other',
        },
        { type: 'service', name: 'SVC', service: SVC_SCRIPT },
        {
          type: 'service',
          name: 'SVC_NAMED',
          service: SVC_SCRIPT,
          entrypoint: 'Named',
        },
      ],
      migrations: { new_tag: 'v1', new_sqlite_classes: ['Conf', 'Other'] },
    }),
  );
  form.append(
    'worker.js',
    new Blob([readFileSync(file)], { type: 'application/javascript+module' }),
    'worker.js',
  );
  // (A run that was kept left the script and its classes: start afresh.)
  await api(`/workers/scripts/${SCRIPT}?force=true`, {
    method: 'DELETE',
  }).catch(() => {});
  await api(`/workers/scripts/${SCRIPT}`, { method: 'PUT', body: form });
  await api(`/workers/scripts/${SCRIPT}/subdomain`, {
    method: 'POST',
    body: JSON.stringify({ enabled: true }),
    headers: { 'content-type': 'application/json' },
  });
  const url = `https://${SCRIPT}.inkibra.workers.dev`;
  // A new workers.dev route takes a moment.
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await fetch(`${url}/t/none`).catch(() => undefined);
    if ((await response?.text()) === 'no such check') break;
    await Bun.sleep(2000);
  }
  try {
    const reports = await runAll({
      url,
      headers: {},
      ws: url.replace('https:', 'wss:'),
    });
    writeFileSync(RECORDED, `${JSON.stringify(reports, null, 2)}\n`);
    log(`recorded ${RECORDED}`);
  } finally {
    if (!values.keep) {
      await api(`/workers/scripts/${SCRIPT}`, { method: 'DELETE' }).catch(
        (error) => log(`delete: ${error}`),
      );
      await api(`/workers/scripts/${SVC_SCRIPT}`, { method: 'DELETE' }).catch(
        (error) => log(`delete: ${error}`),
      );
    }
  }
}

/** Where two reports differ, by path. */
function differences(expected: unknown, actual: unknown, path = ''): string[] {
  if (JSON.stringify(expected) === JSON.stringify(actual)) return [];
  if (
    typeof expected === 'object' &&
    expected !== null &&
    typeof actual === 'object' &&
    actual !== null &&
    !Array.isArray(expected)
  ) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    return [...keys].flatMap((key) =>
      differences(
        (expected as Record<string, unknown>)[key],
        (actual as Record<string, unknown>)[key],
        `${path}.${key}`,
      ),
    );
  }
  return [
    `${path}: Cloudflare ${JSON.stringify(expected)} | Cell ${JSON.stringify(actual)}`,
  ];
}

async function cell(): Promise<void> {
  const recorded = JSON.parse(readFileSync(RECORDED, 'utf8')) as Reports;
  const fleet = new Fleet(values.dir as string);
  const BASE = Number(values.base);
  const port = BASE + 2;
  const bucket = await fleet.bucket('cell-conformance', BASE);
  await initFleet(bucket.store, 'dev', 'example.dev');
  const key = generateFleetKey();
  await putFleetKey(bucket.store, 'dev', key.publicKey);
  const keyFile = join(fleet.dir, 'fleet.key');
  writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
  await fleet.start({
    name: 'n0',
    port,
    bucket,
    fleet: 'dev',
    appPort: port + 100,
    keyFile,
  });
  const made = await createEnvironment(
    bucket.store,
    'dev',
    'conformance',
    'main',
    { switches: { effects: 'on' } },
  );
  await waitForGeneration(bucket.store, 'dev', made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  // The other Worker first: the deployment conformance-svc, environment main (the same name).
  const svcMade = await createEnvironment(
    bucket.store,
    'dev',
    'conformance-svc',
    'main',
    { switches: { effects: 'on' } },
  );
  await waitForGeneration(bucket.store, 'dev', svcMade.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const svcBundle = await buildWorker(fleet.dir, true, true);
  const svcDeployed = await deploy({
    store: bucket.store,
    bundle: svcBundle,
    app: svcBundle,
    deployment: 'conformance-svc',
    environment: svcMade.route.id,
    name: 'main',
    vars: {},
  });
  if (svcDeployed.seq !== null)
    await waitForNodes(
      bucket.store,
      'conformance-svc',
      svcMade.route.id,
      svcDeployed.seq,
      { timeoutMs: 60_000 },
    );
  const bundle = await buildWorker(fleet.dir, true);
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: 'conformance',
    environment: made.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(
      bucket.store,
      'conformance',
      made.route.id,
      deployed.seq,
      { timeoutMs: 60_000 },
    );
  const host = made.route.hostnames[0] as string;
  const target = {
    url: `http://127.0.0.1:${port + 100}`,
    headers: { host },
    ws: `ws://127.0.0.1:${port + 100}`,
  };
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await get(target, '/t/none').catch(() => undefined);
    if (response?.status === 404) break;
    await Bun.sleep(300);
  }
  const reports = await runAll(target);
  writeFileSync(
    join(fleet.dir, 'cell.json'),
    `${JSON.stringify(reports, null, 2)}\n`,
  );
  let failed = 0;
  for (const name of Object.keys(recorded).filter(
    (name) => only === undefined || only.includes(name),
  )) {
    const found = differences(recorded[name], reports[name], name);
    log(`${found.length === 0 ? 'ok  ' : 'FAIL'} ${name}`);
    for (const line of found) log(`     ${line}`);
    failed += found.length === 0 ? 0 : 1;
  }
  log(
    `${failed === 0 ? 'Cell matches Cloudflare' : `${failed} checks differ`} (Cell's reports: ${join(fleet.dir, 'cell.json')})`,
  );
  fleet.stop();
  process.exit(failed === 0 ? 0 : 1);
}

await (values.cloudflare ? cloudflare() : cell());
process.exit(0);
