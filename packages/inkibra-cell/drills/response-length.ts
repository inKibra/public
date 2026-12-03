// A Worker's response that names its length keeps it on Cell (Workers keeps
// it): `content-length` reaches the client for a body of bytes, a stream
// already whole, a stream written as it is read, and a Durable Object's
// body written as it is read (pulled by the Worker in parts), on a local
// fleet of one node. GitSpace's machines check a download's length against it.
//
// usage: bun drills/response-length.ts [--dir DIR] [--out FILE]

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
    dir: { type: 'string', default: '/tmp/inkibra-cell/response-length' },
    out: { type: 'string', default: '/tmp/inkibra-cell/response-length.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21900;
const PORT = BASE + 2;
const failures: string[] = [];
const results: Record<string, unknown> = { started: new Date().toISOString() };
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` ${JSON.stringify(detail)}`}`,
  );
  results[what] = detail;
  if (!ok) failures.push(what);
}

const bucket = await fleet.bucket('cell-length', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
await fleet.start({
  name: 'n0',
  port: PORT,
  bucket,
  fleet: FLEET,
  appPort: PORT + 100,
  keyFile,
});

try {
  const bundle = join(fleet.dir, 'length.js');
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(ROOT, 'celld-node/__tests__/fixtures/workers/length.cell.ts'),
    '--target',
    'bun',
    '--outfile',
    bundle,
  ]);
  if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
  const made = await createEnvironment(bucket.store, FLEET, 'length', 'main', {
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
    deployment: 'length',
    environment: made.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, 'length', made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  const host = made.route.hostnames[0] as string;
  for (const path of ['/bytes', '/stream', '/written', '/object']) {
    // The raw response: what the node sends, before any client's framing.
    let head = '';
    for (let attempt = 0; attempt < 60; attempt++) {
      const curl = Bun.spawnSync([
        'curl',
        '-s',
        '-D',
        '-',
        '-o',
        '/dev/null',
        '-H',
        `host: ${host}`,
        `http://127.0.0.1:${PORT + 100}${path}`,
      ]);
      head = curl.stdout.toString().toLowerCase();
      if (head.startsWith('http/1.1 200')) break;
      await Bun.sleep(500);
    }
    const length = /\r\ncontent-length: (\d+)/.exec(head)?.[1];
    check(
      `${path}: the response names its length (content-length: 4096)`,
      length === '4096',
      head.trim(),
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
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'response-length: all checks passed'
    : `response-length: ${failures.length} failed`,
);
process.exit(failures.length === 0 ? 0 : 1);
