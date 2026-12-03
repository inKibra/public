// What an environment's code prints, on a local fleet of three nodes
// (docs/environments.md, "Logs"): each node follows its processes' output,
// answers `cell tail` with the latest lines, and writes them to the
// deployment's store every second here (five by default).
//
//   1. A handler's line on each node, and a Durable Object's on the node
//      that has it, are in the nodes' answers, each marked with where it
//      was printed.
//   2. A tail that has read them is given only what is printed after.
//   3. The lines are in the store (`cell logs`), by `--grep` too, and a
//      structured line keeps its own time.
//   4. Another environment's lines are its own.
//   5. The node that printed them is killed: the store still has them.
//
// usage: bun drills/logs.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { main } from '../cli/cell';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { type Cursors, type LogLine, storedLogs, tailOnce } from '../cli/logs';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { cloudflareOnCell } from '../cloudflare/plugin';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/logs' },
    out: { type: 'string', default: '/tmp/inkibra-cell/logs.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21900;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1500)}`}`,
  );
  if (!ok) failures.push(what);
}

const bucket = await fleet.bucket('cell-logs', BASE);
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
    env: { INKIBRA_CELL_LOG_FLUSH_MS: '1000' },
  });
Object.assign(process.env, {
  AWS_ACCESS_KEY_ID: bucket.key,
  AWS_SECRET_ACCESS_KEY: bucket.secret,
  AWS_REGION: 'us-east-1',
});

const built = await Bun.build({
  entrypoints: [
    join(ROOT, 'celld-node/__tests__/fixtures/workers/chatty.cell.ts'),
  ],
  outdir: join(fleet.dir, 'chatty'),
  target: 'bun',
  plugins: [cloudflareOnCell],
});
if (!built.success)
  throw new AggregateError(built.logs, 'bundling chatty.cell.ts failed');
const bundle = built.outputs[0]?.path as string;
async function environment(name: string) {
  const made = await createEnvironment(bucket.store, FLEET, 'chatty', name, {
    switches: { effects: 'on' },
  });
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: 'chatty',
    environment: made.route.id,
    name,
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, 'chatty', made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  return made.route;
}
let alive = [0, 1, 2];
async function web(node: number, host: string, path: string): Promise<void> {
  for (const started = Date.now(); ; await Bun.sleep(300)) {
    const response = await fetch(
      `http://127.0.0.1:${(ports[node] as number) + 100}${path}`,
      { headers: { host }, signal: AbortSignal.timeout(30_000) },
    ).catch(() => undefined);
    if (response !== undefined && response.status < 500) return;
    if (Date.now() - started > 60_000)
      throw new Error(`${path}: ${response?.status ?? 'no answer'}`);
  }
}
const nodes = () => alive.map((i) => `127.0.0.1:${(ports[i] as number) + 1}`);
const said = (lines: LogLine[], text: string) =>
  lines.filter((line) => line.line.includes(text));
async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  within = 20_000,
): Promise<T> {
  let last = await read();
  for (
    const from = Date.now();
    !done(last) && Date.now() - from < within;
    last = await read()
  )
    await Bun.sleep(300);
  return last;
}

try {
  const mainEnv = await environment('main');
  const preview = await environment('pr-9');
  const host = mainEnv.hostnames[0] as string;
  const target = () => ({
    nodes: nodes(),
    deployment: 'chatty',
    environment: mainEnv.id,
  });

  // ---- 1: what was printed, and where -----------------------------------------------------
  for (const node of [0, 1, 2]) await web(node, host, `/?say=hello-${node}`);
  await web(0, host, '/object?say=from-the-object&name=one');
  const cursors: Cursors = new Map();
  const first = await until(
    () => tailOnce(target(), new Map()),
    (lines) =>
      said(lines, 'hello-').length >= 3 &&
      said(lines, 'object warned').length >= 1,
  );
  await tailOnce(target(), cursors);
  const handlers = said(first, 'handler said hello-');
  const object = said(first, 'object said from-the-object');
  check(
    "1 a handler's line from each node, and the object's from the node that has it, are in the nodes' answers: handlers marked `app`, the object `cell`, each with its node and release",
    [0, 1, 2].every((node) =>
      handlers.some(
        (line) =>
          line.line === `handler said hello-${node}` &&
          line.node.startsWith(`n${node}.`) &&
          line.source === 'app',
      ),
    ) &&
      object.length === 1 &&
      object[0]?.source === 'cell' &&
      first.every((line) => line.release.length === 12),
    { handlers, object },
  );

  // ---- 2: only what is new --------------------------------------------------------------------
  const nothing = await tailOnce(target(), cursors);
  await web(1, host, '/?say=later');
  const later = await until(
    () => tailOnce(target(), cursors),
    (lines) => lines.length > 0,
  );
  check(
    '2 a tail that has read them is given nothing again, and then only the line printed after',
    said(nothing, 'hello-').length === 0 &&
      later.length === 1 &&
      later[0]?.line === 'handler said later',
    { nothing, later },
  );

  // ---- 3: in the store ----------------------------------------------------------------------------
  const stored = await until(
    () => storedLogs(bucket.store, 'chatty', mainEnv.id, { sinceMs: 60_000 }),
    (lines) =>
      said(lines, 'later').length === 1 &&
      said(lines, 'object warned').length === 1,
  );
  const cell = (...command: string[]) =>
    main([
      ...command,
      '--deployment',
      'chatty',
      '--fleet',
      FLEET,
      '--env',
      'main',
      '--store',
      `s3://${bucket.bucket}`,
      '--endpoint',
      bucket.endpoint,
    ]) as Promise<string[]>;
  const grepped = await cell('logs', '--since', '5m', '--grep', 'object ');
  const warned = said(stored, 'object warned')[0];
  const structured =
    warned === undefined
      ? undefined
      : (JSON.parse(warned.line) as { time: number });
  check(
    "3 the same lines are in the store a second later; `cell logs --grep` gives the object's two; a structured line is kept at its own time",
    said(stored, 'handler said hello-').length === 3 &&
      grepped.length === 2 &&
      grepped.every((line) => / n\d cell /.test(line)) &&
      structured !== undefined &&
      warned?.at === structured.time,
    { stored: stored.map((line) => line.line), grepped, warned },
  );

  // ---- 4: another environment ------------------------------------------------------------------------
  await web(2, preview.hostnames[0] as string, '/?say=in-the-preview');
  const previewLines = await until(
    () => storedLogs(bucket.store, 'chatty', preview.id, { sinceMs: 60_000 }),
    (lines) => lines.length > 0,
  );
  const mainAgain = await storedLogs(bucket.store, 'chatty', mainEnv.id, {
    sinceMs: 60_000,
  });
  check(
    "4 another environment's lines are its own: the preview's are not among main's, nor main's among the preview's",
    said(previewLines, 'in-the-preview').length === 1 &&
      said(previewLines, 'hello-').length === 0 &&
      said(mainAgain, 'in-the-preview').length === 0,
    { preview: previewLines.map((line) => line.line) },
  );

  // ---- 5: the node is killed ------------------------------------------------------------------------------
  const owner = Number(object[0]?.node.slice(1, 2));
  await web(owner, host, '/?say=last-words');
  // (Its next write to the store is within a second.)
  await until(
    () => storedLogs(bucket.store, 'chatty', mainEnv.id, { sinceMs: 60_000 }),
    (lines) => said(lines, 'last-words').length === 1,
  );
  fleet.nodes[owner]?.child?.kill(9);
  alive = alive.filter((i) => i !== owner);
  const fromNodes = await tailOnce(target(), new Map());
  const fromStore = await storedLogs(bucket.store, 'chatty', mainEnv.id, {
    sinceMs: 60_000,
  });
  check(
    `5 the node that printed them (n${owner}) is killed: the nodes that remain have none of its lines, and the store has them all`,
    Number.isInteger(owner) &&
      !fromNodes.some((line) => line.node.startsWith(`n${owner}.`)) &&
      said(fromStore, 'last-words').length === 1 &&
      said(fromStore, 'object said from-the-object').length === 1 &&
      said(fromStore, `hello-${owner}`).length === 1,
    {
      owner,
      fromNodes: fromNodes.map((line) => line.line),
      fromStore: fromStore.map(
        (line) => `${line.node.split('.')[0]} ${line.line}`,
      ),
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
    ? 'logs: all checks passed'
    : `logs: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
