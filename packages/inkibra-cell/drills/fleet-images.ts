// Container images on a hosted fleet's bucket layout, end to end, with a
// local MinIO as the stand-in for the AWS fleet's S3 bucket (an `s3://`
// fleet). A hosted fleet's nodes keep their cells, and read container images,
// under `fleets/<fleet>/` of the fleet's bucket (`celld --bucket
// s3://<bucket>/fleets/<fleet>`: aws/startup.sh, gcp/startup.sh); the other
// drills start their nodes at the bucket's root, so this one starts them as
// the AWS fleet does, and releases the Browser Run image (browser/Dockerfile)
// through both release paths:
//
//   1. The operator's `cell deploy --fleet` (cli/cell.ts): the image is saved
//      under `fleets/<fleet>/deploy/images/`, not the bucket's root, and a
//      node loads it from there: a browser launches.
//   2. The org service as it runs (`bun platform/server.ts --config`),
//      taking a Workers-for-Platforms upload as GitSpace's deployer sends one:
//      the probe Worker exactly as it is uploaded to Cloudflare
//      (drills/browser-cloudflare.ts), with a `browser` binding. Its image
//      goes to the same place, and a browser launches in its environment.
//   3. Nothing of the drill's is left running.
//
// Artifacts' git agent and GitSpace's sandbox image take the same path (a
// release's containers are saved by cli/containers.ts, whatever they are).
//
// usage: bun drills/fleet-images.ts [--dir DIR] [--out FILE]

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  stopEnvironment,
  waitForGeneration,
} from '../cli/environments';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { bundleProbe } from './browser-cloudflare';
import { httpProbe } from './browser-conformance';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/fleet-images' },
    out: { type: 'string', default: '/tmp/inkibra-cell/fleet-images.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'aws1';
const PREFIX = `fleets/${FLEET}/`;
const DOMAIN = 'example.dev';
/** The domain the org service names uploaded Workers under. */
const TENANTS = 'tenants.example.test';
const BASE = 21700;
const NODES = 2;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const ORG = BASE + 60;
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1500)}`}`,
  );
  if (!ok) failures.push(what);
}
const docker = (args: string[]) =>
  Bun.spawnSync(['docker', ...args])
    .stdout.toString()
    .trim();
/** The drill's containers (its nodes are i0, i1: other drills' nodes have other names). */
const mine = () =>
  docker([
    'ps',
    '--filter',
    'label=celld.cell',
    '--format',
    '{{.ID}} {{.Label "celld.node"}} {{.Label "celld.cell"}}',
  ])
    .split('\n')
    .filter((line) => /^\S+ i[0-1] /.test(line))
    .map((line) => line.split(' ')[0] as string);

// The release the operator deploys: the conformance Worker on Cell.
const built = await Bun.build({
  entrypoints: [join(ROOT, 'drills/fixtures/browser/cell-worker.ts')],
  outdir: join(fleet.dir, 'cell'),
  target: 'bun',
  define: {
    __BROWSER_DOCKERFILE__: JSON.stringify(join(ROOT, 'browser/Dockerfile')),
    __WARM_POOL__: '0',
  },
  plugins: [
    {
      name: 'cloudflare-on-cell',
      setup: (build) =>
        void build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: join(ROOT, 'cloudflare/modules/workers.ts'),
        })),
    },
  ],
});
if (!built.success) throw new AggregateError(built.logs, 'bundling failed');
const bundle = built.outputs[0]?.path as string;
// The upload GitSpace's deployer would send: the module as Cloudflare runs it.
const probeModule = await bundleProbe(join(fleet.dir, 'upload'));

const bucket = await fleet.bucket('cell-aws-images', BASE);
await initFleet(bucket.store, FLEET, DOMAIN);
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
const desktop = docker(['info', '--format', '{{.OperatingSystem}}']).includes(
  'Docker Desktop',
);
fleet.placeholder(bucket, PREFIX);
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `i${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
    keyFile,
    cellsPrefix: PREFIX,
    env: desktop ? { CELLD_CONTAINER_PUBLISH: '1' } : {},
  });

let org: Bun.Subprocess | undefined;
try {
  // ---- 1: the operator's deploy ----------------------------------------------------
  const made = await createEnvironment(bucket.store, FLEET, 'browse', 'main', {
    switches: { effects: 'on' },
  });
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const deployStarted = Date.now();
  const deployed = Bun.spawnSync(
    [
      fleet.bun,
      join(ROOT, 'cli/cell.ts'),
      'deploy',
      '--worker',
      bundle,
      '--deployment',
      'browse',
      '--env',
      'main',
      '--fleet',
      FLEET,
      '--store',
      `s3://${bucket.bucket}`,
      '--endpoint',
      bucket.endpoint,
      '--wait',
    ],
    { env: { ...process.env, ...bucket.aws }, cwd: ROOT },
  );
  results.cliDeployMs = Date.now() - deployStarted;
  check(
    '1 `cell deploy --fleet` releases the Worker',
    deployed.exitCode === 0,
    deployed.stderr.toString().slice(-1500),
  );
  const atPrefix = await bucket.store.list(`${PREFIX}deploy/images/`);
  const atRoot = await bucket.store.list('deploy/images/');
  results.images = { atPrefix, atRoot };
  check(
    `1 its image is saved where the fleet's nodes read it (${PREFIX}deploy/images/), not at the bucket's root`,
    atPrefix.length === 1 && atRoot.length === 0,
    { atPrefix, atRoot },
  );
  const probe = httpProbe(
    `http://127.0.0.1:${(ports[0] as number) + 100}`,
    made.route.hostnames[0] as string,
  );
  for (let attempt = 0; ; attempt++) {
    const answer = await probe('limits').catch(() => undefined);
    if (answer?.status === 200) break;
    if (attempt > 120) throw new Error('the app never answered');
    await Bun.sleep(500);
  }
  const first = Date.now();
  const launched = await probe('pptrLaunch');
  results.cliLaunchMs = Date.now() - first;
  check(
    '1 a node loads the image from the fleet bucket and a browser launches',
    launched.body.title === 'cell-conf' &&
      launched.body.version === 'Chrome/152.0.7977.64',
    launched.body,
  );

  // ---- 2: the org service --------------------------------------------------------------
  const secrets = join(fleet.dir, 'org');
  mkdirSync(secrets, { recursive: true });
  const file = (name: string, value: string) => {
    writeFileSync(join(secrets, name), value, { mode: 0o600 });
    return join(secrets, name);
  };
  const token = crypto.randomUUID();
  const config = {
    listen: ORG,
    fleet: FLEET,
    store: {
      endpoint: bucket.endpoint,
      bucket: bucket.bucket,
      accessKeyIdFile: file('key', bucket.key),
      secretAccessKeyFile: file('secret', bucket.secret),
    },
    tokenFile: file('token', token),
    profile: { browser: { image: join(ROOT, 'browser/Dockerfile') } },
    // (Not under the fleet's routing domain: those names are the environments' own.)
    hostnameDomain: TENANTS,
  };
  const configFile = file('config.json', JSON.stringify(config));
  org = Bun.spawn(
    [fleet.bun, join(ROOT, 'platform/server.ts'), '--config', configFile],
    {
      cwd: ROOT,
      stdout: Bun.file(join(fleet.dir, 'org.log')),
      stderr: Bun.file(join(fleet.dir, 'org.err')),
    },
  );
  const API = `http://127.0.0.1:${ORG}/client/v4`;
  for (let attempt = 0; ; attempt++) {
    const up = await fetch(`${API}/`).catch(() => undefined);
    if (up !== undefined) break;
    if (attempt > 100) throw new Error('the org service never listened');
    await Bun.sleep(200);
  }
  const form = new FormData();
  form.append(
    'metadata',
    new Blob(
      [
        JSON.stringify({
          main_module: 'probe.js',
          compatibility_date: '2025-11-01',
          compatibility_flags: ['nodejs_compat'],
          bindings: [{ type: 'browser', name: 'BROWSER' }],
        }),
      ],
      { type: 'application/json' },
    ),
    'metadata.json',
  );
  form.append(
    'probe.js',
    new Blob([readFileSync(probeModule)], {
      type: 'application/javascript+module',
    }),
    'probe.js',
  );
  const uploadStarted = Date.now();
  const uploaded = await fetch(
    `${API}/accounts/cell/workers/dispatch/namespaces/tenants/scripts/cell-conf-browser`,
    {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(600_000),
    },
  );
  const answer = (await uploaded.json()) as {
    success: boolean;
    errors: unknown[];
  };
  results.uploadMs = Date.now() - uploadStarted;
  check(
    "2 the org service takes the probe Worker as Cloudflare's upload, with a browser binding",
    uploaded.status === 200 && answer.success === true,
    {
      status: uploaded.status,
      answer,
      err: readFileSync(join(fleet.dir, 'org.err'), 'utf8').slice(-1500),
    },
  );
  const stillOne = await bucket.store.list(`${PREFIX}deploy/images/`);
  const rootAfter = await bucket.store.list('deploy/images/');
  check(
    '2 its image is the same one, in the same place (none at the bucket root)',
    stillOne.length === 1 && rootAfter.length === 0,
    { stillOne, rootAfter },
  );
  const tenant = httpProbe(
    `http://127.0.0.1:${(ports[1] as number) + 100}`,
    `cell-conf-browser.${TENANTS}`,
  );
  for (let attempt = 0; ; attempt++) {
    const answered = await tenant('limits').catch(() => undefined);
    if (answered?.status === 200) break;
    if (attempt > 120) throw new Error('the uploaded Worker never answered');
    await Bun.sleep(500);
  }
  const fromUpload = await tenant('pptrLaunch');
  check(
    '2 the uploaded Worker launches a browser on the fleet',
    fromUpload.body.title === 'cell-conf' &&
      fromUpload.body.version === 'Chrome/152.0.7977.64',
    fromUpload.body,
  );

  // ---- 3: nothing left running ------------------------------------------------------------
  await stopEnvironment(bucket.store, FLEET, 'browse', 'main');
  await stopEnvironment(
    bucket.store,
    FLEET,
    'tenants',
    'cell-conf-browser',
  ).catch(() => {});
  let left = mine();
  for (let attempt = 0; attempt < 60 && left.length > 0; attempt++) {
    await Bun.sleep(1000);
    left = mine();
  }
  check(
    "3 the environments stopped: none of the drill's containers is left",
    left.length === 0,
    left,
  );
} catch (error) {
  failures.push(
    `drill: ${error instanceof Error ? error.stack : String(error)}`,
  );
  log(`FAIL ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  org?.kill();
  for (const id of mine()) docker(['rm', '-f', id]);
  fleet.stop();
  results.failures = failures;
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  log(
    failures.length === 0
      ? 'fleet-images drill: all checks pass'
      : `fleet-images drill: ${failures.length} failed`,
  );
  process.exit(failures.length === 0 ? 0 : 1);
}
