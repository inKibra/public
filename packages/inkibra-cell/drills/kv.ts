// Workers KV on a local fleet of three nodes (docs/environments.md, "D1, KV
// and Queues"): a Worker's `env.SESSIONS`, its namespace a cell.
//
//   1. A value written through one node is read through every other, with
//      its metadata; a read is consistent (the write is there at once).
//   2. A list is ordered, by prefix, and pages with a cursor.
//   3. Bytes come back as written, 2 MiB of them.
//   4. What Cloudflare refuses is refused, with its message.
//   5. The node that owns the namespace is killed: every acknowledged
//      write is there, through another node.
//
// usage: bun drills/kv.ts [--dir DIR] [--out FILE]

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
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/kv' },
    out: { type: 'string', default: '/tmp/inkibra-cell/kv.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21540;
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

const bucket = await fleet.bucket('cell-kv', BASE);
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

let alive = [0, 1, 2];
async function web(
  node: number,
  host: string,
  path: string,
  body?: BodyInit,
): Promise<{
  status: number;
  bytes: Uint8Array;
  json: Record<string, unknown>;
  ms: number;
}> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const port = ports[
      alive[(node + attempt) % alive.length] as number
    ] as number;
    const sent = performance.now();
    const response = await fetch(`http://127.0.0.1:${port + 100}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { host },
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    const bytes =
      response === undefined
        ? new Uint8Array()
        : new Uint8Array(await response.arrayBuffer());
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(new TextDecoder().decode(bytes)) as Record<
        string,
        unknown
      >;
    } catch {}
    // An environment that has just arrived on a node, or a cell that is moving, is asked again.
    if (
      (response !== undefined && response.status < 500) ||
      Date.now() - started > 60_000
    )
      return {
        status: response?.status ?? 0,
        bytes,
        json,
        ms: Math.round(performance.now() - sent),
      };
    await Bun.sleep(300);
  }
}

try {
  const made = await createEnvironment(
    bucket.store,
    FLEET,
    'sessions',
    'main',
    { switches: { effects: 'on' } },
  );
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const bundle = join(fleet.dir, 'sessions.js');
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(ROOT, 'celld-node/__tests__/fixtures/workers/sessions.cell.ts'),
    '--target',
    'bun',
    '--outfile',
    bundle,
  ]);
  if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: 'sessions',
    environment: made.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, 'sessions', made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  const host = made.route.hostnames[0] as string;

  // ---- 1: write on one node, read on the others --------------------------------
  const put = await web(
    0,
    host,
    '/put?key=user/ann&by=drill',
    JSON.stringify({ name: 'Ann', visits: 1 }),
  );
  const reads = await Promise.all(
    [1, 2, 0].map((node) => web(node, host, '/get?key=user/ann')),
  );
  const asJson = await web(1, host, '/json?key=user/ann');
  check(
    '1 a value written through one node is read through every other at once, with its metadata',
    put.status === 200 &&
      reads.every(
        (read) =>
          read.json.value === '{"name":"Ann","visits":1}' &&
          JSON.stringify(read.json.metadata) === '{"by":"drill"}',
      ) &&
      JSON.stringify(asJson.json.value) === '{"name":"Ann","visits":1}',
    { put: put.json, reads: reads.map((r) => r.json) },
  );
  const missing = await web(2, host, '/get?key=user/nobody');
  check(
    '1 a key that is not there is null',
    missing.status === 200 && missing.json.value === null,
    missing.json,
  );

  // ---- 2: a list ------------------------------------------------------------------
  for (const name of ['user/cat', 'user/bob', 'team/red', 'user/dan'])
    await web(1, host, `/put?key=${name}`, name);
  const page = await web(2, host, '/list?prefix=user/&limit=3');
  const rest = await web(
    0,
    host,
    `/list?prefix=user/&limit=3&cursor=${encodeURIComponent(String(page.json.cursor))}`,
  );
  const names = (answer: { json: Record<string, unknown> }) =>
    (answer.json.keys as { name: string }[] | undefined)?.map(
      (entry) => entry.name,
    );
  check(
    '2 a list is ordered, by prefix, and pages with a cursor',
    JSON.stringify(names(page)) === '["user/ann","user/bob","user/cat"]' &&
      page.json.list_complete === false &&
      JSON.stringify(names(rest)) === '["user/dan"]' &&
      rest.json.list_complete === true,
    { page: page.json, rest: rest.json },
  );
  await web(0, host, '/delete?key=user/bob');
  const afterDelete = await web(1, host, '/list?prefix=user/');
  check(
    '2 a deleted key is gone from the next list',
    JSON.stringify(names(afterDelete)) === '["user/ann","user/cat","user/dan"]',
    afterDelete.json,
  );

  // ---- 3: bytes ---------------------------------------------------------------------
  const blob = new Uint8Array(2 * 1024 * 1024).map((_, i) => (i * 7) % 256);
  const echoed = await web(2, host, '/bytes?key=blob', blob);
  check(
    '3 two megabytes of bytes come back as written',
    echoed.status === 200 &&
      echoed.bytes.length === blob.length &&
      Buffer.compare(Buffer.from(echoed.bytes), Buffer.from(blob)) === 0,
    { status: echoed.status, length: echoed.bytes.length, ms: echoed.ms },
  );
  results.twoMiBMs = echoed.ms;

  // ---- 4: refusals --------------------------------------------------------------------
  const tooLong = await web(0, host, `/put?key=${'k'.repeat(600)}`, 'x');
  const shortTtl = await web(0, host, '/put?key=short&ttl=10', 'x');
  check(
    '4 a key over 512 bytes and an expiry under a minute are refused, with why',
    tooLong.status === 400 &&
      String(tooLong.json.error).includes('512') &&
      shortTtl.status === 400 &&
      String(shortTtl.json.error).includes('60'),
    { tooLong: tooLong.json, shortTtl: shortTtl.json },
  );

  // ---- 5: the owner is killed -----------------------------------------------------------
  const times: number[] = [];
  for (let n = 0; n < 30; n++)
    times.push((await web(n, host, '/get?key=user/ann')).ms);
  times.sort((a, b) => a - b);
  results.readMs = { p50: times[15], p95: times[28] };
  const acknowledged: string[] = [];
  for (let n = 0; n < 20; n++)
    if (
      (
        await web(
          n,
          host,
          `/put?key=kept/${String(n).padStart(2, '0')}`,
          `value ${n}`,
        )
      ).status === 200
    )
      acknowledged.push(`kept/${String(n).padStart(2, '0')}`);
  const scope = `kv:sessions$${made.route.id}$sessions.0`;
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
  let after = await web(0, host, '/list?prefix=kept/');
  while (after.status !== 200 && Date.now() - killedAt < 60_000) {
    await Bun.sleep(500);
    after = await web(0, host, '/list?prefix=kept/');
  }
  results.takeoverMs = Date.now() - killedAt;
  check(
    '5 the node that owns the namespace is killed: every acknowledged write is there, through another node',
    acknowledged.length === 20 &&
      JSON.stringify(names(after)) === JSON.stringify(acknowledged),
    {
      owner,
      acknowledged: acknowledged.length,
      found: names(after)?.length,
      status: after.status,
      error: after.json.error,
    },
  );
  log(
    `timings: ${JSON.stringify({ readMs: results.readMs, twoMiBMs: results.twoMiBMs, takeoverMs: results.takeoverMs })}`,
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
    ? 'kv: all checks passed'
    : `kv: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
