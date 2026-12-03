// GitSpace onto the AWS fleet in one command (deployments/01-inkibra-cell-aws/
// gitspace.ts), against a MinIO stand-in for the fleet's S3 bucket with
// AWS's layout: a node runs as aws/startup.sh runs it (`--bucket
// s3://<bucket>/fleets/aws-trial`), and the command gets the stack's outputs
// as a file. The tenant's DNS records go to real Cloudflare (inkibra.dev,
// `cell-conf-*` names, pointed at a stand-in tunnel and deleted after).
//
//   1. The command releases GitSpace's account Worker and its sandbox
//      Worker onto the fleet, its health probe passing.
//   2. The images they need (Browser Run's Chrome, Artifacts' git agent,
//      GitSpace's sandbox) are in the fleet bucket where its nodes read
//      them (fleets/aws-trial/deploy/images/), none at the bucket's root.
//   3. The tenant's hostnames have proxied CNAMEs to the fleet's tunnel.
//   4. The account Worker answers /healthz with its version, and the
//      sandbox Worker's image preflight execs in a sandbox container.
//
// usage: bun drills/gitspace-aws-deploy.ts [--base PORT] [--dir DIR] [--release DIR] [--gitspace DIR]

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { initFleet } from '../cli/environments';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { Fleet, log, REPO } from './fleet';

const { values } = parseArgs({
  options: {
    base: { type: 'string', default: '23800' },
    dir: { type: 'string', default: '/tmp/inkibra-cell/gitspace-aws-deploy' },
    release: { type: 'string', default: '/tmp/gitspace-release' },
    gitspace: { type: 'string', default: '/tmp/gitspace-build' },
    'cf-token-file': {
      type: 'string',
      default: `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cf.token`,
    },
  },
});
const BASE = Number(values.base);
const FLEET = 'aws-trial';
const DOMAIN = 'inkibra.dev';
const PREFIX = `fleets/${FLEET}/`;
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1500)}`}`,
  );
  results[what] = ok ? 'ok' : detail;
  if (!ok) failures.push(what);
}
const cfToken = readFileSync(values['cf-token-file'] as string, 'utf8').trim();
const cf = async <T>(path: string, init: RequestInit = {}) =>
  (
    (await (
      await fetch(`https://api.cloudflare.com/client/v4${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${cfToken}`,
          'content-type': 'application/json',
        },
      })
    ).json()) as { result: T }
  ).result;

const fleet = new Fleet(values.dir as string);
const bucket = await fleet.bucket('cell-aws-gitspace', BASE);
await initFleet(bucket.store, FLEET, DOMAIN);
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
// As the stack places it, celld's placeholder app under the fleet's prefix.
fleet.placeholder(bucket, PREFIX);
const PORT = BASE + 2;
const desktop = Bun.spawnSync([
  'docker',
  'info',
  '--format',
  '{{.OperatingSystem}}',
])
  .stdout.toString()
  .includes('Docker Desktop');
await fleet.start({
  name: 'a0',
  port: PORT,
  bucket,
  fleet: FLEET,
  appPort: PORT + 100,
  keyFile,
  cellsPrefix: PREFIX,
  env: desktop ? { CELLD_CONTAINER_PUBLISH: '1' } : {},
});
const APP = `http://127.0.0.1:${PORT + 100}`;

// GitSpace's platform stays on Cloudflare: a stand-in answers the tenant API its account Worker reads.
const platform = Bun.serve({
  port: BASE + 63,
  hostname: '127.0.0.1',
  fetch: (request) =>
    new URL(request.url).pathname.endsWith('/state')
      ? Response.json({
          control: { status: 'active' },
          deployment: { active: 'cell-trial', startupTimeMs: null },
        })
      : Response.json({ error: 'not in the stand-in' }, { status: 404 }),
});
// The tenant's R2 buckets (the release's bucket_name), on the MinIO stand-in.
const metadata = JSON.parse(
  readFileSync(join(values.release as string, 'metadata.json'), 'utf8'),
) as {
  bindings: { type: string; bucket_name?: string }[];
};
for (const binding of metadata.bindings)
  if (binding.type === 'r2_bucket' && binding.bucket_name !== undefined)
    Bun.spawnSync([
      'curl',
      '-s',
      '-o',
      '/dev/null',
      '--aws-sigv4',
      'aws:amz:us-east-1:s3',
      '--user',
      `${bucket.key}:${bucket.secret}`,
      '-X',
      'PUT',
      `${bucket.endpoint}/${binding.bucket_name}`,
    ]);

// The stack's outputs, as `pulumi stack output --json --show-secrets` gives them, for the stand-in.
const tunnel = `cell-conf-${crypto.randomUUID().slice(0, 8)}.cfargotunnel.com`;
const outputsFile = join(fleet.dir, 'outputs.json');
writeFileSync(
  outputsFile,
  JSON.stringify({
    fleetName: FLEET,
    routingDomain: DOMAIN,
    bucket: bucket.bucket,
    endpoint: bucket.endpoint,
    region: 'us-east-1',
    tunnelHostname: tunnel,
    releaserCredentials: JSON.stringify({
      accessKeyId: bucket.key,
      secretAccessKey: bucket.secret,
      region: 'us-east-1',
      endpoint: bucket.endpoint,
      bucket: bucket.bucket,
    }),
  }),
);
const SCRIPT = 'cell-conf-gitspace-tenant';
const SANDBOX = 'cell-conf-gitspace-sandbox';
const configFile = join(fleet.dir, 'gitspace.json');
writeFileSync(
  configFile,
  JSON.stringify({
    namespace: 'gitspace',
    script: SCRIPT,
    sandboxScript: SANDBOX,
    zone: DOMAIN,
    bindings: { PLATFORM_URL: `http://127.0.0.1:${platform.port}` },
    sandboxImage: 'gitspace-sandbox:cell-trial',
    profile: {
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
          bucket: 'packs',
          region: 'us-east-1',
          accessKeyId: 'R2_KEY',
          secretAccessKey: 'R2_SECRET',
        },
        image: 'packages/inkibra-cell/artifacts/agent/Dockerfile',
      },
      browser: { image: 'packages/inkibra-cell/browser/Dockerfile' },
      ai: {
        providers: {
          cloudflare: {
            kind: 'cloudflare',
            accountId: 'acct',
            token: 'CF_AI_TOKEN',
            baseUrl: `http://127.0.0.1:${BASE + 62}/client/v4`,
          },
        },
        models: {},
        toMarkdown: 'cloudflare',
      },
      outbound: {
        hosts: [
          '*',
          new URL(bucket.endpoint).host,
          `127.0.0.1:${platform.port}`,
        ],
      },
    },
  }),
);
const secretsFile = join(fleet.dir, 'secrets.json');
writeFileSync(
  secretsFile,
  JSON.stringify({
    R2_KEY: bucket.key,
    R2_SECRET: bucket.secret,
    CF_AI_TOKEN: 'stand-in',
  }),
  { mode: 0o600 },
);
const hostOf = (script: string) => `${script}--gitspace.${DOMAIN}`;
const host = hostOf(SCRIPT);
const sandboxHost = hostOf(SANDBOX);

try {
  // ---- 1: the one command -------------------------------------------------------------------
  const started = Date.now();
  const deployed = Bun.spawnSync(
    [
      fleet.bun,
      join(REPO, 'deployments/01-inkibra-cell-aws/gitspace.ts'),
      '--outputs',
      outputsFile,
      '--config',
      configFile,
      '--secrets',
      secretsFile,
      '--release',
      values.release as string,
      '--gitspace',
      values.gitspace as string,
      '--dns',
      '--probe-url',
      APP,
    ],
    { cwd: REPO, env: { ...process.env, CLOUDFLARE_API_TOKEN: cfToken } },
  );
  results.deployMs = Date.now() - started;
  const said = deployed.stdout.toString();
  writeFileSync(
    join(fleet.dir, 'deploy.log'),
    `${said}\n${deployed.stderr.toString()}`,
  );
  check(
    '1 one command releases GitSpace’s account Worker and its sandbox Worker onto the fleet (health probe passing)',
    deployed.exitCode === 0 && said.includes(`"host": "${host}"`),
    {
      code: deployed.exitCode,
      out: said.slice(-800),
      err: deployed.stderr.toString().slice(-1500),
    },
  );

  // ---- 2: the images, where the fleet's nodes read them ----------------------------------------
  const atPrefix = await bucket.store.list(`${PREFIX}deploy/images/`);
  const atRoot = await bucket.store.list('deploy/images/');
  results.images = { atPrefix, atRoot };
  check(
    `2 Chrome, the git agent and GitSpace’s sandbox image are in the fleet bucket under ${PREFIX}deploy/images/, none at its root`,
    atPrefix.length >= 3 && atRoot.length === 0,
    { atPrefix, atRoot },
  );

  // ---- 3: DNS -------------------------------------------------------------------------------------
  const [zone] = await cf<{ id: string }[]>(`/zones?name=${DOMAIN}`);
  const records = await Promise.all(
    [host, sandboxHost].map(async (name) => ({
      name,
      records: await cf<
        { id: string; type: string; content: string; proxied: boolean }[]
      >(`/zones/${zone?.id}/dns_records?name=${name}`),
    })),
  );
  results.dns = records;
  check(
    '3 the tenant’s hostnames have proxied CNAMEs to the fleet’s tunnel in Cloudflare',
    records.every(
      ({ records: found }) =>
        found.length === 1 &&
        found[0]?.type === 'CNAME' &&
        found[0].content === tunnel &&
        found[0].proxied === true,
    ),
    records,
  );

  // ---- 4: it answers --------------------------------------------------------------------------------
  const health = await fetch(`${APP}/healthz`, {
    headers: { host },
    signal: AbortSignal.timeout(60_000),
  });
  const healthText = await health.text();
  check(
    '4 the account Worker answers /healthz with its version',
    health.ok && /version/i.test(healthText),
    {
      status: health.status,
      body: healthText.slice(0, 300),
    },
  );
  const preflight = await fetch(`${APP}/_image/preflight`, {
    method: 'POST',
    headers: { host: sandboxHost, 'x-gitspace-user-id': 'u-cell-conf' },
    signal: AbortSignal.timeout(600_000),
  }).catch((error: unknown) => ({
    status: 0,
    text: async () => String(error),
  }));
  const preflightBody = await preflight.text();
  check(
    '4 the sandbox Worker’s image preflight runs in a sandbox container',
    preflight.status === 200 && preflightBody.includes('"status":"ok"'),
    { status: preflight.status, body: preflightBody.slice(0, 600) },
  );
} catch (error) {
  failures.push(
    `drill: ${error instanceof Error ? error.stack : String(error)}`,
  );
  log(`FAIL ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  // The drill's DNS records go.
  const [zone] = await cf<{ id: string }[]>(`/zones?name=${DOMAIN}`).catch(
    () => [],
  );
  for (const name of [host, sandboxHost]) {
    const found = await cf<{ id: string }[]>(
      `/zones/${zone?.id}/dns_records?name=${name}`,
    ).catch(() => []);
    for (const record of found ?? [])
      await cf(`/zones/${zone?.id}/dns_records/${record.id}`, {
        method: 'DELETE',
      }).catch(() => {});
  }
  platform.stop(true);
  for (const id of Bun.spawnSync([
    'docker',
    'ps',
    '-q',
    '--filter',
    'label=celld.node=a0',
  ])
    .stdout.toString()
    .split('\n')
    .filter(Boolean))
    Bun.spawnSync(['docker', 'rm', '-f', id]);
  fleet.stop();
  results.failures = failures;
  writeFileSync(
    join(fleet.dir, 'results.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  log(
    failures.length === 0
      ? 'gitspace-aws-deploy: all checks pass'
      : `gitspace-aws-deploy: ${failures.length} failed`,
  );
  process.exit(failures.length === 0 ? 0 : 1);
}
