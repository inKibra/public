// GitSpace as a direct install on a local Cell fleet: the three Wrangler
// projects GitSpace's install kit builds (packages/deployment's
// `install-cli.ts build`: the account, sandbox and release-channel Workers,
// and the release's objects) deployed with `cell wrangler deploy`, as the
// kit runs `wrangler deploy` in each, with no GitSpace platform.
//
// Checks:
//   1. the kit builds the projects from a GitSpace checkout (or --kit names a build)
//   2. `cell wrangler deploy` deploys the sandbox, channel and account projects
//   3. the account answers at its install hostname and names the install's domains
//   4. its static frontend is served beside the Worker (run_worker_first)
//   5. bootstrap (signed with the account's root key) runs through its Durable Objects
//   6. the sandbox and the release channel answer nothing outside the fleet (no routes, so no
//      hostname: as on Cloudflare), and the account reaches the channel by service binding
//      (its public installer metadata names the release it was deployed with)
//   7. the sandbox Worker, a container class, runs its image preflight in a container (given
//      its own name on the fleet for the check, and none again after)
//
// usage: bun drills/gitspace-direct.ts [--gitspace DIR] [--kit DIR] [--keep] [--base PORT] [--node NAME] [--dir DIR]
//   --gitspace DIR   a clean GitSpace checkout with the kit (default /tmp/gs-kit); a detached one needs GITSPACE_SOURCE_BRANCH
//   --kit DIR        the kit's output for this drill's config, built before (skips check 1's build)

import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  initFleet,
  readRoutes,
  setOwnName,
  waitForGeneration,
} from '../cli/environments';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { fleetCellsPrefix } from '../cli/containers';
import type { UploadProfile } from '../cloudflare/upload';
import { Fleet } from './fleet';
import { hostFetch, rootKey } from './fixtures/gitspace/harness';

const ROOT = resolve(import.meta.dir, '..');
const { values } = parseArgs({
  options: {
    gitspace: { type: 'string', default: '/tmp/gs-kit' },
    kit: { type: 'string' },
    dir: { type: 'string', default: '/tmp/inkibra-cell/gitspace-direct' },
    keep: { type: 'boolean', default: false },
    base: { type: 'string', default: '24040' },
    node: { type: 'string', default: 'n0' },
  },
});
const dir = values.dir!;
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const log = (line: string) => console.log(`[gitspace-direct] ${line}`);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1500)}`}`,
  );
  results[what] = ok ? 'ok' : detail;
  if (!ok) failures.push(what);
  writeFileSync(
    join(dir, 'results.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  );
}

const FLEET = 'dev';
const BASE = Number(values.base);
const PORT = BASE + 2;
const APP = `http://127.0.0.1:${PORT + 100}`;
const HANDLE = 'acme';
const DOMAIN = 'cell.test';
const HOST = `${HANDLE}.${DOMAIN}`;
const ENV = HANDLE;
const SCRIPTS = {
  account: `gitspace-tenant-${HANDLE}`,
  sandbox: `gitspace-sandbox-${HANDLE}`,
  channel: `gitspace-channel-${HANDLE}`,
};
const BUCKETS = {
  blobs: 'acme-gitspace-blobs',
  channel: 'acme-gitspace-channel',
  packs: 'acme-gitspace-packs',
};

const fleet = new Fleet(join(dir, 'fleet'));
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    fleet.stop();
    process.exit(130);
  });
try {
  // ---- the fleet: MinIO and one node ----------------------------------------
  const bucket = await fleet.bucket('cell-gitspace-direct', BASE);
  await initFleet(bucket.store, FLEET, DOMAIN);
  const key = generateFleetKey();
  await putFleetKey(bucket.store, FLEET, key.publicKey);
  const keyFile = join(fleet.dir, 'fleet.key');
  writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
  await fleet.start({
    name: values.node!,
    port: PORT,
    bucket,
    fleet: FLEET,
    appPort: PORT + 100,
    keyFile,
    env: { CELLD_CONTAINER_PUBLISH: '1' },
  });
  const makeBucket = (name: string) => {
    const made = Bun.spawnSync([
      'curl',
      '-s',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      '--aws-sigv4',
      'aws:amz:us-east-1:s3',
      '--user',
      `${bucket.key}:${bucket.secret}`,
      '-X',
      'PUT',
      `${bucket.endpoint}/${name}`,
    ]);
    if (!['200', '409'].includes(made.stdout.toString()))
      throw new Error(`bucket ${name}: ${made.stdout}`);
  };
  for (const name of Object.values(BUCKETS)) makeBucket(name);

  // ---- 1: the kit's projects ------------------------------------------------
  const root = rootKey();
  let kit = values.kit;
  if (kit === undefined) {
    const config = join(dir, 'gitspace.install.json');
    writeFileSync(
      config,
      JSON.stringify({
        handle: HANDLE,
        rootPublicKey: root.publicKey,
        domains: { account: DOMAIN, service: DOMAIN },
        scripts: SCRIPTS,
        buckets: { blobs: BUCKETS.blobs, channel: BUCKETS.channel },
        sandbox: {},
        channel: {
          endpoint: bucket.endpoint,
          accessKeyIdSecret: 'R2_KEY',
          secretAccessKeySecret: 'R2_SECRET',
        },
        wrangler: `bun ${join(ROOT, 'cli/cell.ts')} wrangler`,
      }),
    );
    kit = join(dir, 'kit');
    const built = Bun.spawnSync(
      [
        'bun',
        'packages/deployment/src/install-cli.ts',
        'build',
        '--config',
        config,
        '--out',
        kit,
      ],
      {
        cwd: values.gitspace!,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          GITSPACE_SOURCE_BRANCH:
            process.env.GITSPACE_SOURCE_BRANCH ?? 'develop',
        },
      },
    );
    check(
      '1 the kit builds the account, sandbox and channel projects',
      built.exitCode === 0,
      built.stderr.toString().slice(-1500),
    );
    if (built.exitCode !== 0) throw new Error('kit build failed');
  } else {
    // A build for another config: its account's key is not this run's (bootstrap would be refused).
    log(`using the kit's build at ${kit}`);
  }
  const install = JSON.parse(
    readFileSync(join(kit, 'install.json'), 'utf8'),
  ) as { pin: string; commit: string };
  results.kit = install;

  // The release's objects, in the channel bucket (the kit's deploy will do this; it has none yet).
  const releaseDir = join(kit, 'release');
  const channelStore = (await import('../cli/store')).bucketStore({
    endpoint: bucket.endpoint,
    bucket: BUCKETS.channel,
    region: 'us-east-1',
    accessKeyId: bucket.key,
    secretAccessKey: bucket.secret,
  });
  const walk = (under: string): string[] =>
    readdirSync(join(releaseDir, under), { withFileTypes: true }).flatMap(
      (entry) =>
        entry.isDirectory()
          ? walk(join(under, entry.name))
          : [join(under, entry.name)],
    );
  const objects = walk('');
  for (const path of objects)
    await channelStore.put(
      path,
      new Uint8Array(readFileSync(join(releaseDir, path))),
    );
  log(`published ${objects.length} release objects to ${BUCKETS.channel}`);

  // ---- 2: cell wrangler deploy ------------------------------------------------
  const profile: UploadProfile = {
    r2: {
      endpoint: bucket.endpoint,
      region: 'us-east-1',
      accessKeyId: 'R2_KEY',
      secretAccessKey: 'R2_SECRET',
    },
    artifacts: {
      origin: 'https://{hostname}',
      packs: {
        endpoint: bucket.endpoint,
        bucket: BUCKETS.packs,
        region: 'us-east-1',
        accessKeyId: 'R2_KEY',
        secretAccessKey: 'R2_SECRET',
      },
      image: join(ROOT, 'artifacts/agent/Dockerfile'),
    },
    browser: { image: join(ROOT, 'browser/Dockerfile') },
    outbound: { hosts: ['*', new URL(bucket.endpoint).host] },
  } satisfies UploadProfile;
  const profileFile = join(dir, 'profile.json');
  writeFileSync(profileFile, JSON.stringify(profile));
  const secretsFile = join(dir, 'profile-secrets.json');
  writeFileSync(
    secretsFile,
    JSON.stringify({ R2_KEY: bucket.key, R2_SECRET: bucket.secret }),
    { mode: 0o600 },
  );
  const deployed: Record<string, { environment: string; hostnames: string[] }> =
    {};
  for (const project of ['sandbox', 'channel', 'account'] as const) {
    const started = Date.now();
    const run = Bun.spawnSync(
      [
        'bun',
        join(ROOT, 'cli/cell.ts'),
        'wrangler',
        'deploy',
        '--store',
        `s3://${bucket.bucket}`,
        '--endpoint',
        bucket.endpoint,
        '--fleet',
        FLEET,
        '--env',
        ENV,
        '--profile',
        profileFile,
        '--profile-secrets',
        secretsFile,
        // The drill's node keeps its cells (and reads images) at the bucket's root.
        '--cells-prefix',
        '',
      ],
      {
        cwd: join(kit, project),
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          AWS_ACCESS_KEY_ID: bucket.key,
          AWS_SECRET_ACCESS_KEY: bucket.secret,
          AWS_REGION: 'us-east-1',
        },
      },
    );
    const out = run.stdout.toString();
    const ok = run.exitCode === 0;
    if (ok) deployed[project] = JSON.parse(out);
    check(
      `2 cell wrangler deploy: ${project} (${Math.round((Date.now() - started) / 1000)} s)`,
      ok,
      { exit: run.exitCode, stderr: run.stderr.toString().slice(-2000) },
    );
    if (!ok) throw new Error(`${project} did not deploy`);
  }
  results.deployed = deployed;

  // ---- 3, 4: the account answers ---------------------------------------------
  const account = hostFetch(APP, HOST);
  const domains = await account('/v1/domains');
  const named = domains.ok ? await domains.json() : await domains.text();
  check(
    `3 the account answers at ${HOST} and names the install's domains`,
    domains.ok &&
      JSON.stringify(named) ===
        JSON.stringify({ account: DOMAIN, service: DOMAIN }),
    { status: domains.status, named },
  );
  const page = await account('/');
  const html = await page.text();
  // The Worker runs first and answers a static path from its own assets (`assets/__account/`).
  const icon = await account('/favicon.ico');
  const iconBytes = new Uint8Array(await icon.arrayBuffer());
  const onDisk = new Uint8Array(
    readFileSync(join(kit, 'account/assets/__account/favicon.ico')),
  );
  check(
    '4 its frontend and static assets are served',
    page.ok &&
      html.includes('gitspace-domains') &&
      icon.ok &&
      Buffer.compare(iconBytes, onDisk) === 0,
    {
      page: page.status,
      icon: icon.status,
      iconBytes: iconBytes.length,
      onDisk: onDisk.length,
      head: html.slice(0, 300),
    },
  );

  // ---- 5: bootstrap -------------------------------------------------------------
  if (values.kit === undefined) {
    const { createRelayAuthorization } = (await import(
      join(values.gitspace!, 'packages/protocol/src/relay.ts')
    )) as { createRelayAuthorization(key: Uint8Array, target: string): string };
    let body = '';
    let status = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      // (Twice at most: a first bootstrap starts every object cold.)
      const bootstrap = await account('/v1/accounts/bootstrap', {
        method: 'POST',
        headers: {
          authorization: createRelayAuthorization(
            root.privateKey,
            '/v1/accounts/bootstrap',
          ),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          rootPublicKey: root.publicKey,
          handle: HANDLE,
          vaultKey: Buffer.from(
            crypto.getRandomValues(new Uint8Array(32)),
          ).toString('base64'),
        }),
      });
      status = bootstrap.status;
      body = await bootstrap.text();
      if (bootstrap.ok) break;
    }
    check(
      '5 bootstrap runs through the account’s Durable Objects',
      status === 200 && body.includes('"status":"ok"'),
      { status, body: body.slice(0, 1500) },
    );
  }

  // ---- 6: the sandbox and channel are the account's alone ----------------------
  const ownNameOf = (script: string) => `${ENV}--${script}.${DOMAIN}`;
  const outside = async (script: string) =>
    (await fetch(`${APP}/`, { headers: { host: ownNameOf(script) } })).status;
  const shut = {
    sandbox: {
      hostnames: deployed.sandbox!.hostnames,
      status: await outside(SCRIPTS.sandbox),
    },
    channel: {
      hostnames: deployed.channel!.hostnames,
      status: await outside(SCRIPTS.channel),
    },
  };
  // The account's installer metadata (public: a computer reads it before pairing) comes from its
  // release through RELEASE_CHANNEL.
  const installer = await account('/distribution/v1/install/linux-x64.txt');
  const installerText = await installer.text();
  check(
    '6 the sandbox and channel have no hostname; the account reaches the channel by service binding',
    shut.sandbox.hostnames.length === 0 &&
      shut.channel.hostnames.length === 0 &&
      shut.sandbox.status === 404 &&
      shut.channel.status === 404 &&
      installer.ok &&
      installerText.includes(install.commit),
    { shut, installer: installer.status, body: installerText.slice(0, 300) },
  );

  // ---- 7: the sandbox's container --------------------------------------------------
  // It has no hostname: for the check, its own name on the fleet, taken away again after.
  const opened = await setOwnName(
    bucket.store,
    FLEET,
    SCRIPTS.sandbox,
    ENV,
    true,
  );
  await waitForGeneration(bucket.store, FLEET, opened.generation, {
    timeoutMs: 60_000,
    intervalMs: 200,
  });
  const sandboxHost = ownNameOf(SCRIPTS.sandbox);
  const sandboxAccount = (
    Bun.JSONC.parse(
      readFileSync(join(kit, 'sandbox/wrangler.jsonc'), 'utf8'),
    ) as {
      vars: { PROVIDER_ACCOUNT_ID: string };
    }
  ).vars.PROVIDER_ACCOUNT_ID;
  const started = Date.now();
  let preflight: { status: number; text(): Promise<string> } = {
    status: 0,
    text: async () => '',
  };
  let preflightBody = '';
  // A cold container answers 409 "Container is starting" until it runs: as GitSpace's callers do, ask again.
  while (Date.now() - started < 600_000) {
    preflight = await fetch(`${APP}/_image/preflight`, {
      method: 'POST',
      // The account id the kit gave the sandbox (`PROVIDER_ACCOUNT_ID`): its only caller.
      headers: { host: sandboxHost, 'x-gitspace-user-id': sandboxAccount },
      signal: AbortSignal.timeout(600_000),
    }).catch((error: unknown) => ({
      status: 0,
      text: async () => String(error),
    }));
    preflightBody = await preflight.text();
    if (!(
      preflight.status === 409 &&
      preflightBody.includes('Container is starting')
    ))
      break;
    await Bun.sleep(5_000);
  }
  results.sandboxPreflightMs = Date.now() - started;
  const closed = await setOwnName(
    bucket.store,
    FLEET,
    SCRIPTS.sandbox,
    ENV,
    false,
  );
  await waitForGeneration(bucket.store, FLEET, closed.generation, {
    timeoutMs: 60_000,
    intervalMs: 200,
  });
  await Bun.sleep(2_000);
  results.sandboxAfterCheck = await outside(SCRIPTS.sandbox);
  check(
    '7 the sandbox runs its image preflight in a container (Bun and GitSpace’s host present)',
    preflight.status === 200 &&
      preflightBody.includes('"status":"ok"') &&
      results.sandboxAfterCheck === 404,
    {
      status: preflight.status,
      body: preflightBody.slice(0, 1500),
      afterCheck: results.sandboxAfterCheck,
    },
  );

  results.routes = (await readRoutes(bucket.store, FLEET))?.routes.environments
    .filter((entry) => entry.state !== 'deleted')
    .map((entry) => ({
      deployment: entry.deployment,
      name: entry.name,
      hostnames: entry.hostnames,
    }));
  results.cellsPrefix = fleetCellsPrefix(FLEET);
} catch (error) {
  check(
    'the drill ran to the end',
    false,
    error instanceof Error ? error.stack : String(error),
  );
} finally {
  results.finished = new Date().toISOString();
  results.failures = failures;
  writeFileSync(
    join(dir, 'results.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  log(
    failures.length === 0
      ? 'all checks passed'
      : `${failures.length} failed: ${failures.join('; ')}`,
  );
  if (!values.keep) fleet.stop();
  else
    log(`kept: the fleet at ${APP}; results in ${join(dir, 'results.json')}`);
  if (!values.keep) process.exit(failures.length === 0 ? 0 : 1);
}
