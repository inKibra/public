// GitSpace's account Worker, unmodified, on a local Cell fleet, deployed
// the way GitSpace's platform deploys it: the release GitSpace's own
// builder made (`/tmp/gitspace-release`: worker.mjs, rregex.wasm and the
// upload metadata GitSpace's deployer writes for a tenant) uploaded as its
// deployer uploads it (the same multipart request) to the org service
// (platform/), which makes the tenant's environment and deploys it.
//
// Checks:
//   1. the upload is accepted, its health probe passes (the release answers /healthz with its version)
//   2. bootstrap (signed with the tenant's root key) runs through the account's Durable Objects
//   3. a workspace's BrowserSessionDO opens a tab in the cloud browser (Browser Run on Cell)
//  3b. a Playwright script runs in that session (browser-runner's sandbox, @cloudflare/playwright
//      connect with a persistent session); a second script finds the first's state and page
//   4. GitSpace's Artifacts code store (in a probe Worker uploaded the same way) creates a
//      project repository and forks a workspace; git clones the fork with its token
//   5. env.AI.models() lists the fleet's catalog
//   6. GitSpace's sandbox Worker (a container class) uploads, and its image preflight execs in
//      its sandbox container. The image is GitSpace's (packages/sandbox-worker/Dockerfile) as
//      `gitspace-sandbox:cell-trial`, built beforehand; on a development machine its builder stage spun in
//      Docker Desktop, so its runtime layers were built on the host with GitSpace's own
//      build-runtime steps (docs/platform.md, "The drill").
//   7. an unhealthy release is rolled back and its upload fails
//   8. a suspended tenant does not answer; resumed, it does
//  20. GitSpace's code mode (runtime-codemode.ts, in a probe Worker uploaded the same way) runs a
//      script in the Worker Loader (a sandboxed process): a tool call, a model call and images.read cross back
//
// With `--packs local` the Artifacts packs are in the drill's MinIO, not in an R2 bucket made for the run: it then
// needs no Cloudflare token.
//
// usage: bun drills/gitspace.ts [--release DIR] [--gitspace DIR] [--packs r2|local] [--keep] [--base PORT] [--node NAME] [--dir DIR]

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { generateKeyPairSync } from 'node:crypto';
import { initFleet, readRoutes } from '../cli/environments';
import { decodeRpc, encodeRpc, type RpcCarrier } from '../cloudflare/rpc';
import { objectKey } from '../cloudflare/workers';
import { cellTypeOf } from '../cloudflare/wrangler';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { setCapabilities } from '../cli/capabilities';
import type { NodeCapabilities } from '../cloudflare/capabilities/spec';
import type { UploadMetadata, UploadProfile } from '../cloudflare/upload';
import { OrgService } from '../platform/service';
import { Fleet, log, ROOT } from './fleet';
import { SPEECH_TEXT } from './fixtures/ai/speech';
import { NODE_BUILTINS, wasmModules } from './fixtures/gitspace/build';
import { relayHostname } from './fixtures/gitspace/domains';
import { serveModel } from './fixtures/gitspace/model';
import { serveWorkersAi } from './fixtures/gitspace/workers-ai';

const { values } = parseArgs({
  options: {
    release: { type: 'string', default: '/tmp/gitspace-release' },
    /** The install's domains (GitSpace's ACCOUNT_DOMAIN / SERVICE_DOMAIN, inKibra/gitspace.sh#252): a release built
     * for them answers at <tenant>.<account domain>. Unset: GitSpace's own. */
    'account-domain': { type: 'string', default: 'gitspace.sh' },
    'service-domain': { type: 'string', default: 'gssh.dev' },
    gitspace: { type: 'string', default: '/tmp/gitspace-build' },
    dir: { type: 'string', default: '/tmp/inkibra-cell/gitspace' },
    keep: { type: 'boolean', default: false },
    /** Ports from here (MinIO, the node, the org service), and the node's name: two runs side by side on one machine and one Docker. */
    base: { type: 'string', default: '22340' },
    node: { type: 'string', default: 'n0' },
    /** Where the Artifacts packs are: an R2 bucket made for the run, or the drill's MinIO. */
    packs: { type: 'string', default: 'r2' },
    // R2 takes a moment to let a deleted bucket's name be used again: a name per run.
    'packs-bucket': {
      type: 'string',
      default: `cell-conf-gitspace-${Date.now().toString(36)}`,
    },
    'cf-token-file': {
      type: 'string',
      default: `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cf.token`,
    },
    'cf-account': {
      type: 'string',
      default: '2ed07d2f77ecb2aa43ca99a9c970597c',
    },
  },
});
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1500)}`}`,
  );
  results[what] = ok ? 'ok' : detail;
  if (!ok) failures.push(what);
  // (Written as it goes, so a run kept open can be read.)
  writeFileSync(
    join(values.dir as string, 'results.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  );
}

const FLEET = 'dev';
const DOMAIN = 'cell.test';
const BASE = Number(values.base);
const PORT = BASE + 2;
const APP = `http://127.0.0.1:${PORT + 100}`;
const NAMESPACE = 'gitspace';
const TENANT = 'acme';
/** The tenant's account id, as GitSpace's platform makes one (`u-` and 32 hex digits). */
const ACCOUNT = `u-${new Bun.CryptoHasher('sha256').update(TENANT).digest('hex').slice(0, 32)}`;
const SCRIPT = `${NAMESPACE}-tenant-${TENANT}`;
// GitSpace serves an account at `<handle>.<account domain>` (its RPC checks the hostname): the fleet routes that name.
const ACCOUNT_DOMAIN = values['account-domain'] as string;
const SERVICE_DOMAIN = values['service-domain'] as string;
const HOST = `${TENANT}.${ACCOUNT_DOMAIN}`;
// The relay's hostname is GitSpace's rule (`<handle>-relay.<domain>` when the two domains are one).
const RELAY_HOST = await relayHostname(
  values.gitspace as string,
  { account: ACCOUNT_DOMAIN, service: SERVICE_DOMAIN },
  TENANT,
);
/** The sandbox Worker's hostname. */
const SANDBOX_HOST = 'gitspace-sandbox-worker.gitspace.test';
/** The probe's hostname. */
const PROBE_HOST = `${NAMESPACE}-probe.gitspace.test`;
/** The code mode probe's hostname. */
const CODEMODE_HOST = `${NAMESPACE}-codemode.gitspace.test`;
const ORG_TOKEN = crypto.randomUUID();

// One run at a time: a second would wipe the first's directory and fight for its ports.
try {
  Bun.listen({ hostname: '127.0.0.1', port: BASE + 64, socket: { data() {} } });
} catch {
  console.error(
    `drills/gitspace.ts is already running (port ${BASE + 64} is held)`,
  );
  process.exit(2);
}
const fleet = new Fleet(values.dir as string);
// A stopped drill takes its MinIO and its node with it.
// The run's packs bucket, once it exists, goes with a stopped drill too.
let removeBucket: (() => Promise<void>) | undefined;
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    fleet.stop();
    void (removeBucket?.() ?? Promise.resolve())
      .catch(() => {})
      .finally(() => process.exit(130));
  });
const LOCAL_PACKS = values.packs === 'local';
const bucket = await fleet.bucket(
  'cell-gitspace',
  BASE,
  undefined,
  LOCAL_PACKS ? '0.0.0.0' : undefined,
);
await initFleet(bucket.store, FLEET, DOMAIN);
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
await fleet.start({
  name: values.node as string,
  port: PORT,
  bucket,
  fleet: FLEET,
  appPort: PORT + 100,
  keyFile,
  env: {
    CELLD_CONTAINER_PUBLISH: '1',
    // (The node signs requests to no pack store on a local address otherwise.)
    ...(LOCAL_PACKS ? { CELLD_PACK_STORE_ALLOW_LOCAL: '1' } : {}),
  },
});

/** A bucket of the drill's MinIO (R2's stand-in for the tenant's BLOBS and DATA). */
function makeBucket(name: string) {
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
}

// The release, and the metadata GitSpace's deployer wrote for the tenant; the tenant's root key is the drill's.
const release = values.release as string;
const metadata = JSON.parse(
  readFileSync(join(release, 'metadata.json'), 'utf8'),
) as UploadMetadata & {
  bindings: {
    type: string;
    name: string;
    text?: string;
    bucket_name?: string;
  }[];
};
const root = generateKeyPairSync('ed25519').privateKey.export({
  format: 'jwk',
}) as { d: string; x: string };
const rootPrivate = new Uint8Array(Buffer.from(root.d, 'base64url'));
const rootPublic = Buffer.from(root.x, 'base64url').toString('base64');
// GitSpace's platform stays on Cloudflare (docs/platform.md): a stand-in answers the tenant API its account Worker
// reads (`/__platform/tenants/<tenant>/state`: the account is active), at the PLATFORM_URL the platform gives it.
const platformSeen: string[] = [];
const platformStandIn = Bun.serve({
  port: BASE + 63,
  hostname: '127.0.0.1',
  fetch(request) {
    const url = new URL(request.url);
    platformSeen.push(`${request.method} ${url.pathname}`);
    if (request.headers.get('authorization') !== 'Bearer tenant-token-acme')
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (url.pathname === `/__platform/tenants/${TENANT}/state`)
      return Response.json({
        control: { status: 'active' },
        deployment: { active: 'cell-trial-47ee322', startupTimeMs: null },
      });
    return Response.json({ error: 'not in the stand-in' }, { status: 404 });
  },
});
for (const binding of metadata.bindings) {
  if (binding.name === 'ACCOUNT_ID') binding.text = ACCOUNT;
  if (binding.type === 'artifacts')
    (binding as { namespace?: string }).namespace = `gsp-${ACCOUNT}`;
  if (binding.name === 'PLATFORM_URL')
    binding.text = `http://127.0.0.1:${platformStandIn.port}`;
  if (binding.name === 'AUTH_PUBLIC_KEY') binding.text = rootPublic;
  if (binding.name === 'ACCOUNT_URL') binding.text = `https://${HOST}`;
  if (binding.name === 'RELAY_URL') binding.text = `https://${RELAY_HOST}`;
  // (A release from before #252 names neither.)
  if (binding.name === 'ACCOUNT_DOMAIN') binding.text = ACCOUNT_DOMAIN;
  if (binding.name === 'SERVICE_DOMAIN') binding.text = SERVICE_DOMAIN;
}
for (const binding of metadata.bindings)
  if (binding.type === 'r2_bucket') makeBucket(binding.bucket_name as string);
const manifest = JSON.parse(
  readFileSync(join(release, 'worker.manifest.json'), 'utf8'),
) as { modules: { name: string; type: 'esm' | 'wasm' }[] };

// R2's S3 credentials for an API token: its id, and its value's SHA-256 (the Artifacts packs' bucket).
const cfToken = LOCAL_PACKS
  ? ''
  : readFileSync(values['cf-token-file'] as string, 'utf8').trim();
const verified = LOCAL_PACKS
  ? undefined
  : ((await (
      await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
        headers: { authorization: `Bearer ${cfToken}` },
      })
    ).json()) as { result: { id: string } });

// GitSpace's sandbox image, built from its own Dockerfile beforehand (`gitspace-sandbox:cell-trial`): the deploy builds this on it.
const sandboxDockerfile = join(fleet.dir, 'sandbox', 'Dockerfile');
mkdirSync(join(fleet.dir, 'sandbox'), { recursive: true });
writeFileSync(sandboxDockerfile, 'FROM gitspace-sandbox:cell-trial\n');
// The Artifacts packs' R2 bucket: made for the run, emptied and removed after it.
const R2_API = `https://api.cloudflare.com/client/v4/accounts/${values['cf-account']}/r2/buckets`;
const packsBucket = values['packs-bucket'] as string;
/** The packs' store, as the node reaches it. */
const packsStore =
  verified === undefined
    ? {
        endpoint: bucket.endpoint,
        region: 'us-east-1',
        accessKeyId: bucket.key,
        secretAccessKey: bucket.secret,
      }
    : {
        endpoint: `https://${values['cf-account']}.r2.cloudflarestorage.com`,
        region: 'auto',
        accessKeyId: verified.result.id,
        secretAccessKey: new Bun.CryptoHasher('sha256')
          .update(cfToken)
          .digest('hex'),
      };
if (LOCAL_PACKS) makeBucket(packsBucket);
else
  await fetch(R2_API, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cfToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: packsBucket }),
  });
const packsClient = () =>
  new Bun.S3Client({ ...packsStore, bucket: packsBucket });
// (A new R2 bucket takes a moment to take writes.)
for (let attempt = 0; attempt < 60; attempt++) {
  const probe = packsClient().file('cell-drill-ready');
  if (
    await probe.write('ready').then(
      () => true,
      () => false,
    )
  ) {
    await probe.delete().catch(() => {});
    break;
  }
  await Bun.sleep(1000);
}
const removePacks = async () => {
  // (The drill's MinIO goes with the drill.)
  if (LOCAL_PACKS) return;
  const packs = packsClient();
  // A stopping node may still be writing its last packs: empty it and delete it until R2 agrees it is empty.
  for (let attempt = 0; attempt < 10; attempt++) {
    for (;;) {
      const listed = await packs.list({ maxKeys: 1000 });
      const keys = (listed.contents ?? []).map((entry) => entry.key);
      if (keys.length === 0) break;
      await Promise.all(keys.map((key) => packs.delete(key)));
    }
    const deleted = await fetch(`${R2_API}/${packsBucket}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${cfToken}` },
    });
    if (deleted.ok || deleted.status === 404) return;
    await Bun.sleep(2000);
  }
  log(`packs bucket ${packsBucket} is left behind: delete it by hand`);
};
removeBucket = removePacks;
// A mail server's stand-in: GitSpace's watchdog mail goes out over SMTP.
const mailed: { from: string; to: string[]; data: string }[] = [];
type MailSession = {
  buffer: string;
  from: string;
  to: string[];
  data: string[] | undefined;
};
const smtp = Bun.listen<MailSession>({
  hostname: '127.0.0.1',
  port: BASE + 65,
  socket: {
    open(socket) {
      socket.data = { buffer: '', from: '', to: [], data: undefined };
      socket.write('220 drill ESMTP\r\n');
    },
    data(socket, chunk) {
      const session = socket.data;
      session.buffer += chunk.toString();
      for (
        let end = session.buffer.indexOf('\r\n');
        end !== -1;
        end = session.buffer.indexOf('\r\n')
      ) {
        const line = session.buffer.slice(0, end);
        session.buffer = session.buffer.slice(end + 2);
        if (session.data !== undefined) {
          if (line === '.') {
            mailed.push({
              from: session.from,
              to: session.to,
              data: session.data.join('\r\n'),
            });
            session.data = undefined;
            socket.write('250 queued\r\n');
          } else session.data.push(line);
          continue;
        }
        const verb = line.split(' ')[0];
        if (verb === 'EHLO') socket.write('250-drill\r\n250 AUTH PLAIN\r\n');
        else if (verb === 'AUTH')
          socket.write(
            Buffer.from(line.split(' ')[2] ?? '', 'base64').toString() ===
              '\u0000mailer\u0000smtp-password'
              ? '235 ok\r\n'
              : '535 no\r\n',
          );
        else if (verb === 'MAIL') {
          session.from = /<(.*)>/.exec(line)?.[1] ?? '';
          session.to = [];
          socket.write('250 ok\r\n');
        } else if (verb === 'RCPT') {
          session.to.push(/<(.*)>/.exec(line)?.[1] ?? '');
          socket.write('250 ok\r\n');
        } else if (verb === 'DATA') {
          session.data = [];
          socket.write('354 go\r\n');
        } else if (verb === 'QUIT') {
          socket.write('221 bye\r\n');
          socket.end();
        } else socket.write('502 no\r\n');
      }
    },
  },
});
// Workers AI's stand-in (recorded answers): the fleet's Cloudflare AI provider, where there is no Workers AI token.
// A chat model's stand-in (OpenAI's chat completions): the agent's turn asks for GitSpace's tools, then answers.
const DECISION = {
  state: 'The drill asks whether Cell runs GitSpace unmodified.',
  questions: {
    unmodified: { type: 'bool', instructions: 'Does Cell run it unmodified?' },
  },
};
const model = serveModel({
  port: BASE + 66,
  key: 'drill-model-key',
  script: [
    {
      id: 'call_search',
      name: 'web_search',
      arguments: { query: 'Cloudflare Durable Objects', limit: 3 },
    },
    {
      id: 'call_fetch',
      name: 'web_fetch',
      arguments: { url: 'https://example.com/' },
    },
    {
      id: 'call_code',
      name: 'codemode',
      arguments: {
        code: `const decision = await tools.decide(${JSON.stringify(DECISION)}); const image = await tools.generate_image({ prompt: 'A single cell, drawn in ink' }); return { decision, image };`,
      },
    },
  ],
});
const workersAi = serveWorkersAi({
  port: BASE + 62,
  account: 'acct',
  token: 'cf-ai-token',
});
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
      endpoint: packsStore.endpoint,
      bucket: packsBucket,
      region: packsStore.region,
      accessKeyId: 'PACKS_KEY',
      secretAccessKey: 'PACKS_SECRET',
    },
    // The git agent's container reaches this machine by Docker's name for it.
    ...(LOCAL_PACKS
      ? {
          containerEndpoint: `http://host.docker.internal:${new URL(bucket.endpoint).port}`,
        }
      : {}),
    image: join(ROOT, 'artifacts/agent/Dockerfile'),
  },
  browser: { image: join(ROOT, 'browser/Dockerfile') },
  containers: {
    GitSpaceSandbox: { image: sandboxDockerfile, instanceType: 'standard-1' },
  },
  // Any public host, as Workers reach, and the AI stand-in by name (a private address).
  outbound: {
    hosts: [
      '*',
      `127.0.0.1:${workersAi.server.port}`,
      // The drill's MinIO, R2's stand-in (the tenant's BLOBS and DATA: generate_image saves there).
      new URL(bucket.endpoint).host,
      `127.0.0.1:${BASE + 63}`,
      `127.0.0.1:${BASE + 65}`,
      `127.0.0.1:${BASE + 66}`,
    ],
  },
  // The watchdog's send_email binding: the fleet's mail provider for it (the mail server's stand-in, over SMTP).
  sendEmail: { WATCHDOG_EMAIL: 'watchdog' },
};
// What the fleet's nodes provide, with credentials only they hold: the AI
// catalog (Workers AI's stand-in; AWS's models listed, not run: the drill
// has no AWS credentials) and the watchdog's mail server.
const capabilities: NodeCapabilities = {
  ai: {
    providers: {
      cloudflare: {
        kind: 'cloudflare',
        accountId: 'acct',
        token: 'CF_AI_TOKEN',
        baseUrl: `http://127.0.0.1:${workersAi.server.port}/client/v4`,
      },
      aws: {
        kind: 'aws',
        region: 'us-east-1',
        accessKeyId: 'AWS_AI_KEY',
        secretAccessKey: 'AWS_AI_SECRET',
      },
    },
    models: {
      'amazon.nova-lite-v1:0': {
        provider: 'aws',
        task: 'Text Generation',
        description: 'Amazon Nova Lite on Bedrock',
      },
      'polly/generative': {
        provider: 'aws',
        task: 'Text-to-Speech',
        description: 'Amazon Polly',
      },
      'transcribe/streaming': {
        provider: 'aws',
        task: 'Automatic Speech Recognition',
        description: 'Amazon Transcribe',
      },
    },
    // Workers AI's own conversion (the stand-in's recorded answers); 'aws' (Textract) needs AWS credentials the drill has not.
    toMarkdown: 'cloudflare',
  },
  mail: {
    providers: {
      watchdog: {
        kind: 'smtp',
        host: '127.0.0.1',
        port: BASE + 65,
        security: 'none',
        username: 'SMTP_USER',
        password: 'SMTP_PASSWORD',
      },
    },
  },
};
await setCapabilities(bucket.store, FLEET, capabilities, {
  CF_AI_TOKEN: 'cf-ai-token',
  AWS_AI_KEY: 'drill-unused',
  AWS_AI_SECRET: 'drill-unused',
  SMTP_USER: 'mailer',
  SMTP_PASSWORD: 'smtp-password',
});
const org = new OrgService({
  store: bucket.store,
  fleet: FLEET,
  token: ORG_TOKEN,
  profile,
  profileSecrets: {
    R2_KEY: bucket.key,
    R2_SECRET: bucket.secret,
    PACKS_KEY: packsStore.accessKeyId,
    PACKS_SECRET: packsStore.secretAccessKey,
  },
  hostname: (_namespace, script) =>
    script === SCRIPT
      ? HOST
      : script === 'gitspace-sandbox-worker'
        ? SANDBOX_HOST
        : script === `${NAMESPACE}-codemode`
          ? CODEMODE_HOST
          : PROBE_HOST,
  probeUrl: APP,
  // GitSpace's account Worker answers /healthz (its deployer probes it); its sandbox Worker has no such route.
  healthPath: (_namespace, script) =>
    script === 'gitspace-sandbox-worker' ? undefined : '/healthz',
  probeMs: 120_000,
  images: { store: bucket.store },
  log,
});
const orgServer = Bun.serve({
  port: BASE + 60,
  hostname: '127.0.0.1',
  maxRequestBodySize: 512 * 1024 * 1024,
  idleTimeout: 255,
  fetch: (request) => org.handle(request),
});
const API = `http://127.0.0.1:${orgServer.port}/client/v4`;

/** GitSpace's deployer's upload, byte for byte its multipart shape (packages/platform/src/deployer.ts `uploadScript`). */
async function upload(
  meta: UploadMetadata,
  modules: {
    name: string;
    type: 'esm' | 'wasm';
    bytes: Uint8Array<ArrayBuffer>;
  }[] = manifest.modules.map((module) => ({
    ...module,
    bytes: new Uint8Array(readFileSync(join(release, module.name))),
  })),
  script = SCRIPT,
): Promise<{
  status: number;
  body: {
    success: boolean;
    errors: { message: string }[];
    result: Record<string, unknown>;
  };
}> {
  const boundary = `gitspace-${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const types = {
    esm: 'application/javascript+module',
    wasm: 'application/wasm',
  } as const;
  const parts: Uint8Array<ArrayBuffer>[] = [
    encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="metadata"; filename="metadata.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(meta)}\r\n`,
    ),
    ...modules.flatMap((module) => [
      encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${module.name}"; filename="${module.name}"\r\nContent-Type: ${types[module.type]}\r\n\r\n`,
      ),
      module.bytes,
      encoder.encode('\r\n'),
    ]),
    encoder.encode(`--${boundary}--\r\n`),
  ];
  const response = await fetch(
    `${API}/accounts/cell/workers/dispatch/namespaces/${NAMESPACE}/scripts/${script}`,
    {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${ORG_TOKEN}`,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      body: new Blob(parts),
      signal: AbortSignal.timeout(900_000),
    },
  );
  return { status: response.status, body: (await response.json()) as never };
}

/** A request to the tenant's hostname, through the node. */
async function tenant(path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${APP}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), host: HOST },
    signal: AbortSignal.timeout(120_000),
  });
}

/** Values only: the drill's calls carry no streams or stubs. */
const plain: RpcCarrier = {
  sendStream: () => Promise.reject(new Error('no streams')),
  stream: () => {
    throw new Error('no streams');
  },
  sendTarget: () => {
    throw new Error('no stubs');
  },
  target: () => {
    throw new Error('no stubs');
  },
};

/** One of GitSpace's Durable Objects, called as its stub calls it (Workers RPC), through the node's internal listener. */
async function object(
  className: string,
  name: string,
  method: string,
  args: unknown[],
): Promise<unknown> {
  const route = (
    await readRoutes(bucket.store, FLEET)
  )?.routes.environments.find(
    (entry) => entry.deployment === NAMESPACE && entry.state === 'active',
  );
  if (route === undefined) throw new Error('no environment');
  // (As a stub's call: the chain's deadline is the namespace binding's, minutes, not the ingress default.)
  const scope = `${cellTypeOf(className)}:${NAMESPACE}$${route.id}$${objectKey(name)}`;
  const response = await fetch(`http://127.0.0.1:${PORT + 1}/do/${scope}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      method: 'rpc',
      args: [method, await encodeRpc(args, plain)],
      chain: {
        id: crypto.randomUUID().replaceAll('-', '').slice(0, 16),
        stack: [],
        deadline: Date.now() + 180_000,
        caller: null,
      },
    }),
    signal: AbortSignal.timeout(200_000),
  });
  const reply = (await response.json()) as {
    ok: boolean;
    invoked?: { value: string };
    error?: { code: string; message?: string };
  };
  if (!reply.ok || reply.invoked === undefined)
    throw new Error(`${reply.error?.code}: ${reply.error?.message}`);
  const answer = reply.invoked.value;
  const outcome = decodeRpc(answer, plain) as {
    ok: boolean;
    value?: unknown;
    error?: unknown;
  };
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

try {
  // ---- 1 ----------------------------------------------------------------------
  const started = Date.now();
  const uploaded = await upload(metadata);
  results.uploadMs = Date.now() - started;
  check(
    '1 the upload is accepted and its release passes the health probe',
    uploaded.status === 200 && uploaded.body.success,
    uploaded,
  );
  const health = await tenant('/healthz');
  check(
    '1 the Worker answers /healthz with its version',
    health.ok && health.headers.get('x-gitspace-worker-version') !== null,
    {
      status: health.status,
      version: health.headers.get('x-gitspace-worker-version'),
      body: (await health.text()).slice(0, 300),
    },
  );

  // An install at its own domains (a release with GitSpace's ACCOUNT_DOMAIN / SERVICE_DOMAIN): its account Worker
  // tells its browser app the domains it was given.
  if (ACCOUNT_DOMAIN !== 'gitspace.sh' || SERVICE_DOMAIN !== 'gssh.dev') {
    const domains = await tenant('/v1/domains');
    const named = domains.ok
      ? ((await domains.json()) as unknown)
      : await domains.text();
    check(
      `1 the account Worker answers at ${HOST} and names the install's domains (${ACCOUNT_DOMAIN}, ${SERVICE_DOMAIN})`,
      JSON.stringify(named) ===
        JSON.stringify({ account: ACCOUNT_DOMAIN, service: SERVICE_DOMAIN }),
      { status: domains.status, named },
    );
  }

  // ---- 2 ----------------------------------------------------------------------
  const { createRelayAuthorization } = (await import(
    join(values.gitspace as string, 'packages/protocol/src/relay.ts')
  )) as { createRelayAuthorization(key: Uint8Array, target: string): string };
  const bootstrap = await tenant('/v1/accounts/bootstrap', {
    method: 'POST',
    headers: {
      authorization: createRelayAuthorization(
        rootPrivate,
        '/v1/accounts/bootstrap',
      ),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      rootPublicKey: rootPublic,
      handle: TENANT,
      vaultKey: Buffer.from(
        crypto.getRandomValues(new Uint8Array(32)),
      ).toString('base64'),
    }),
  });
  let bootstrapped = await bootstrap.text();
  results.bootstrapFirst = {
    status: bootstrap.status,
    body: bootstrapped.slice(0, 600),
  };
  if (!bootstrap.ok) {
    // (Once more: a first bootstrap starts every object cold.)
    const again = await tenant('/v1/accounts/bootstrap', {
      method: 'POST',
      headers: {
        authorization: createRelayAuthorization(
          rootPrivate,
          '/v1/accounts/bootstrap',
        ),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        rootPublicKey: rootPublic,
        handle: TENANT,
        vaultKey: Buffer.from(
          crypto.getRandomValues(new Uint8Array(32)),
        ).toString('base64'),
      }),
    });
    bootstrapped = await again.text();
    results.bootstrapAgain = {
      status: again.status,
      body: bootstrapped.slice(0, 600),
    };
  }
  check(
    '2 bootstrap runs through the account’s Durable Objects',
    bootstrap.ok && bootstrapped.includes('"status":"ok"'),
    { status: bootstrap.status, body: bootstrapped.slice(0, 1500) },
  );

  // ---- 3 ----------------------------------------------------------------------
  // A workspace's browser session (BrowserSessionDO) opens a tab in the cloud browser: Browser Run on Cell.
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const placement = { kind: 'cloud', accountId: ACCOUNT };
  const authority = {
    body: {
      accountId: ACCOUNT,
      projectId: 'project',
      workspaceId: 'workspace',
      publicKey: 'AA==',
      issuedAt: new Date().toISOString(),
      expiresAt,
    },
    signature: 'AA==',
  };
  const authorization = {
    body: {
      scope: {
        projectId: 'project',
        workspaceId: 'workspace',
        placement,
        conversationId: 'conversation',
        conversationKind: 'subagent',
        taskId: 'task',
        requestId: 'request',
        attemptId: 'attempt',
      },
      issuedAt: new Date().toISOString(),
      expiresAt,
      dispatch: {
        version: 1,
        tool: 'browser',
        deadlineAt: expiresAt,
        replay: 'unsafe',
      },
      command: {
        type: 'execute',
        args: {
          action: 'open',
          source: 'headless',
          url: 'https://example.com/',
        },
        grant: {
          body: {
            projectId: 'project',
            workspaceId: 'workspace',
            placement,
            groupId: crypto.randomUUID(),
            groupName: 'Workspace',
            source: 'headless',
            stepsOnly: [],
            origins: [],
            expiresAt,
          },
          signature: 'AA==',
          authority,
        },
      },
    },
    signature: 'AA==',
    authority,
  };
  const browserStarted = Date.now();
  const opened = (await object(
    'BrowserSessionDO',
    `${ACCOUNT}:project:workspace`,
    'execute',
    [authorization],
  ).catch((error: unknown) => ({ threw: String(error) }))) as {
    status?: string;
    content?: unknown;
  };
  results.browserMs = Date.now() - browserStarted;
  check(
    '3 a workspace’s browser session opens a tab in the cloud browser (Browser Run on Cell)',
    opened.status === 'completed',
    opened,
  );
  results.browserOpened = opened;
  // (The tab commits its navigation a moment after `open` answers.)
  let overview: { tabs?: { url: string }[] } = {};
  for (let attempt = 0; attempt < 30; attempt++) {
    overview = (await object(
      'BrowserSessionDO',
      `${ACCOUNT}:project:workspace`,
      'overview',
      [],
    ).catch((error: unknown) => ({ threw: String(error) }))) as {
      tabs?: { url: string }[];
    };
    if (overview.tabs?.some((tab) => tab.url.startsWith('https://example.com')))
      break;
    await Bun.sleep(500);
  }
  check(
    '3 the session lists the tab',
    overview.tabs?.some((tab) => tab.url.startsWith('https://example.com')) ===
      true,
    overview,
  );

  // ---- 3b ---------------------------------------------------------------------
  // A Playwright script in the same session (GitSpace's `run`): the session
  // loads browser-runner's sandbox (CODEMODE_LOADER, @cloudflare/playwright
  // bundled in), whose `connect(env.CDP, { sessionId, persistent: true })`
  // reaches the session object through ctx.exports.BrowserSessionCdp and its
  // CDP socket over the cloud browser. A second run on the same session sees
  // the `state` the first left (the session is persistent).
  const runScript = async (script: string) => {
    const ran = structuredClone(authorization);
    ran.body.command.args = {
      action: 'run',
      source: 'headless',
      script,
    } as unknown as typeof ran.body.command.args;
    const answer = (await object(
      'BrowserSessionDO',
      `${ACCOUNT}:project:workspace`,
      'execute',
      [ran],
    ).catch((error: unknown) => ({ threw: String(error) }))) as {
      status?: string;
      content?: { type: string; text?: string }[];
      threw?: string;
    };
    let reply: { ok?: boolean; value?: unknown; error?: unknown } = {};
    try {
      reply = JSON.parse(answer.content?.[0]?.text ?? '{}') as typeof reply;
    } catch {}
    return { answer, reply };
  };
  const runStarted = Date.now();
  const firstRun = await runScript(
    "await page.goto('https://example.com/'); state.title = await page.title(); state.runs = (state.runs ?? 0) + 1; return state.title;",
  );
  results.browserRunMs = Date.now() - runStarted;
  check(
    "3b a Playwright script runs in the session (browser-runner's @cloudflare/playwright connect, persistent)",
    firstRun.answer.status === 'completed' &&
      firstRun.reply.ok === true &&
      firstRun.reply.value === 'Example Domain',
    firstRun,
  );
  const secondRun = await runScript(
    'state.runs = (state.runs ?? 0) + 1; return { title: state.title, runs: state.runs, url: page.url() };',
  );
  check(
    "3b a second script on the same session finds the first one's state and page",
    secondRun.answer.status === 'completed' &&
      secondRun.reply.ok === true &&
      JSON.stringify(secondRun.reply.value) ===
        JSON.stringify({
          title: 'Example Domain',
          runs: 2,
          url: 'https://example.com/',
        }),
    secondRun,
  );

  // ---- 9-13: GitSpace's own client, as a person's API client uses it ------------
  // An API client enrolled with an invite the root key signs (GitSpace's device grants), and GitSpace's typed RPC
  // client (packages/protocol/src/client.ts) signing each request with the device key.
  const grants = (await import(
    join(values.gitspace as string, 'packages/protocol/src/device-grant.ts')
  )) as {
    signDeviceInvite(
      invite: unknown,
      key: Uint8Array,
    ): { invite: { inviteId: string } };
    createDeviceBinding(input: unknown): unknown;
    deviceProtocolBase64: { encode(bytes: Uint8Array): string };
  };
  const { createGitSpaceClient } = (await import(
    join(values.gitspace as string, 'packages/protocol/src/client.ts')
  )) as {
    createGitSpaceClient(options: {
      key: unknown;
      url?: string;
      fetch?: typeof fetch;
    }): any;
  };
  const deviceJwk = generateKeyPairSync('ed25519').privateKey.export({
    format: 'jwk',
  }) as { d: string; x: string };
  const devicePrivate = new Uint8Array(Buffer.from(deviceJwk.d, 'base64url'));
  const now = Date.now();
  const invite = grants.signDeviceInvite(
    {
      version: 1,
      userId: ACCOUNT,
      inviteId: crypto.randomUUID(),
      kind: 'client',
      label: 'cell drill',
      scope: { kind: 'user' },
      capabilities: [
        'rpc.read',
        'rpc.write',
        'session.prompt',
        'fleet.control',
        'devices.manage',
        'account.admin',
        'lifecycle.control',
        'operator.decide',
      ],
      canDelegate: false,
      issuedAt: now,
      expiresAt: now + 600_000,
      grantTtlMs: null,
      enrollUrl: `https://${HOST}/v1/devices/enroll`,
    },
    rootPrivate,
  );
  const deviceId = crypto.randomUUID();
  const binding = grants.createDeviceBinding({
    inviteId: invite.invite.inviteId,
    deviceId,
    signingPublicKey: Buffer.from(deviceJwk.x, 'base64url').toString('base64'),
    label: 'cell drill',
    boundAt: now,
    signingPrivateKey: devicePrivate,
  });
  const enrolled = await tenant('/v1/devices/enroll', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ invite, binding }),
  });
  const enrolledBody = await enrolled.text();
  check(
    '9 an API client enrolls with a root-signed invite (GitSpace’s device grants)',
    enrolled.ok,
    { status: enrolled.status, body: enrolledBody.slice(0, 600) },
  );
  const clientFailures: string[] = [];
  results.clientFailures = clientFailures;
  /** The tenant's hostname, reached through the node. */
  const toTenant: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.set('host', url.host);
      const answered = await fetch(`${APP}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body: request.body,
        duplex: 'half',
        signal: AbortSignal.timeout(120_000),
      } as RequestInit).catch((error: unknown) => {
        clientFailures.push(
          `${request.method} ${url.pathname} threw ${String(error)}`,
        );
        throw error;
      });
      if (!answered.ok) {
        const text = await answered.clone().text();
        clientFailures.push(
          `${request.method} ${url.pathname} ${answered.status} ${text.slice(0, 400)}`,
        );
      }
      return answered;
    },
    { preconnect: fetch.preconnect },
  );
  const client = createGitSpaceClient({
    key: {
      version: 2,
      userId: ACCOUNT,
      deviceId,
      signingPrivateKey: grants.deviceProtocolBase64.encode(devicePrivate),
      rpcUrl: `https://${HOST}/rpc`,
      enrollUrl: `https://${HOST}/v1/devices/enroll`,
    },
    fetch: toTenant,
  });
  /** A client error as it travels: its code, message and cause. */
  const why = (error: unknown) => {
    const seen = error as
      | {
          code?: unknown;
          message?: unknown;
          cause?: unknown;
          status?: unknown;
          body?: unknown;
        }
      | undefined;
    return JSON.stringify({
      code: seen?.code,
      message: seen?.message,
      status: seen?.status,
      body: seen?.body,
      cause: seen?.cause instanceof Error ? seen.cause.message : seen?.cause,
    }).slice(0, 800);
  };
  const settings = await client.settings.get({});
  check(
    '10 GitSpace’s client reads the account’s settings',
    settings.status === 'ok',
    settings.status === 'ok' ? settings.value : why(settings.error),
  );
  const projects = await client.project.list({ lifecycle: 'all' });
  check(
    '10 it lists the account’s projects (the GitSpace project bootstrap made)',
    projects.status === 'ok' && projects.value.length >= 1,
    projects.status === 'ok'
      ? projects.value.map((project: { name: string }) => project.name)
      : String(projects.error?.message),
  );

  // A project and a workspace, as the account's UI makes them: queued operations its objects' alarms run.
  const awaitOperation = async (projectId: string, operationId: string) => {
    let last: { state?: string; error?: unknown } = {};
    for (let attempt = 0; attempt < 240; attempt++) {
      const read = await client.project.operation({ projectId, operationId });
      if (read.status === 'ok') {
        last = read.value;
        if (
          ['succeeded', 'failed', 'cancelled'].includes(
            String(read.value.state),
          )
        )
          return read.value;
      } else last = { error: String(read.error?.message) };
      await Bun.sleep(500);
    }
    return last;
  };
  const createdProject = await client.project.create({
    name: 'Cell drill',
    baseBranch: 'main',
    repositoryUrl: null,
  });
  const projectId =
    createdProject.status === 'ok' ? createdProject.value.project.id : null;
  const projectDone =
    projectId === null
      ? { state: 'not created' }
      : await awaitOperation(projectId, createdProject.value.operation.id);
  check(
    '11 a project is created; its operation runs to the end',
    createdProject.status === 'ok' && projectDone.state === 'succeeded',
    {
      created:
        createdProject.status === 'ok'
          ? createdProject.value.project.id
          : String(createdProject.error?.message),
      operation: projectDone,
    },
  );
  if (projectId !== null) {
    const createdWorkspace = await client.workspace.create({
      projectId,
      name: 'Drill workspace',
      branch: 'cell/drill',
      sourceKind: 'base',
      sourceRef: 'main',
    });
    const workspaceDone =
      createdWorkspace.status === 'ok'
        ? await awaitOperation(projectId, createdWorkspace.value.operation.id)
        : { state: String(createdWorkspace.error?.message) };
    const workspaceId =
      createdWorkspace.status === 'ok'
        ? createdWorkspace.value.workspace.id
        : null;
    check(
      '12 a workspace is opened in it; its creation runs to the end',
      createdWorkspace.status === 'ok' && workspaceDone.state === 'succeeded',
      { workspace: workspaceId, operation: workspaceDone },
    );
    const view =
      workspaceId === null
        ? null
        : await client.space.view({ projectId, workspaceId });
    check(
      '12 the workspace’s view reads from its objects',
      view?.status === 'ok',
      view?.status === 'ok'
        ? Object.keys(view.value)
        : String(view?.error?.message),
    );
    results.workspace = { projectId, workspaceId };
  }

  // What the account's inference has to offer (for the agent's turn below).
  const inference = await client.inference.list({});
  results.inference =
    inference.status === 'ok' ? inference.value : why(inference.error);
  const profileId =
    inference.status === 'ok'
      ? (inference.value as { profiles?: { id: string }[] }).profiles?.[0]?.id
      : undefined;
  if (profileId !== undefined) {
    const available = await client.providers.models({ profileId });
    results.availableModels =
      available.status === 'ok' ? available.value : why(available.error);
  }

  // Speech: a voice sample through the AI binding (Aura-2 on the fleet's Cloudflare provider).
  // (Named as this GitSpace names its models: its default selector, in Luna's voice.)
  const { DEFAULT_SPEECH_SELECTOR } = (await import(
    join(values.gitspace as string, 'packages/protocol/src/inference.ts')
  )) as { DEFAULT_SPEECH_SELECTOR: string };
  const clip = await client.speech.clip({
    workspace: null,
    text: 'Hello from the Cell.',
    voice: DEFAULT_SPEECH_SELECTOR.replace(/:[^:]*$/u, ':luna'),
  });
  // The clip is Aura-2's answer (the recorded speech.mp3, which must not be empty), whole.
  const spoken = readFileSync(join(ROOT, 'drills/fixtures/ai/speech.mp3'));
  const clipped =
    clip.status === 'ok'
      ? Buffer.from(String(clip.value.url).split(',')[1] ?? '', 'base64')
      : Buffer.alloc(0);
  check(
    '13 a speech sample is spoken through the AI binding (Aura-2): its audio, whole',
    clip.status === 'ok' &&
      String(clip.value.url).startsWith('data:audio/') &&
      spoken.length > 0 &&
      clipped.equals(spoken),
    clip.status === 'ok'
      ? {
          url: String(clip.value.url).slice(0, 40),
          duration: clip.value.durationMs,
          bytes: clipped.length,
          recorded: spoken.length,
        }
      : String(clip.error?.message),
  );

  // ---- 14: dictation over a WebSocket ------------------------------------------
  // The composer's dictation socket, as a signed-in browser opens it (GitSpace's browser device, its signed proof in
  // Sec-WebSocket-Protocol), transcribed live by Nova-3 through the AI binding.
  const workspace = results.workspace as
    { projectId: string; workspaceId: string } | undefined;
  if (workspace !== undefined) {
    const browserJwk = generateKeyPairSync('ed25519').privateKey.export({
      format: 'jwk',
    }) as { d: string; x: string };
    const browserPrivate = new Uint8Array(
      Buffer.from(browserJwk.d, 'base64url'),
    );
    const browserInvite = grants.signDeviceInvite(
      {
        version: 1,
        userId: ACCOUNT,
        inviteId: crypto.randomUUID(),
        kind: 'browser',
        label: 'cell drill browser',
        scope: { kind: 'user' },
        capabilities: [
          'rpc.read',
          'rpc.write',
          'session.prompt',
          'operator.decide',
        ],
        canDelegate: false,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 600_000,
        grantTtlMs: null,
        enrollUrl: `https://${HOST}/v1/devices/enroll`,
      },
      rootPrivate,
    );
    const browserId = crypto.randomUUID();
    const browserEnrolled = await tenant('/v1/devices/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        invite: browserInvite,
        binding: grants.createDeviceBinding({
          inviteId: browserInvite.invite.inviteId,
          deviceId: browserId,
          signingPublicKey: Buffer.from(browserJwk.x, 'base64url').toString(
            'base64',
          ),
          label: 'cell drill browser',
          boundAt: Date.now(),
          signingPrivateKey: browserPrivate,
        }),
      }),
    });
    const { signRpcRequest } = (await import(
      join(values.gitspace as string, 'packages/protocol/src/device-grant.ts')
    )) as {
      signRpcRequest(input: {
        deviceId: string;
        method: string;
        path: string;
        body: Uint8Array;
        signingPrivateKey: Uint8Array;
      }): string;
    };
    const path = `/api/dictation?projectId=${encodeURIComponent(workspace.projectId)}&workspaceId=${encodeURIComponent(workspace.workspaceId)}`;
    const proof = signRpcRequest({
      deviceId: browserId,
      method: 'GET',
      path,
      body: new Uint8Array(),
      signingPrivateKey: browserPrivate,
    });
    // The recording Aura-2 spoke (drills/ai-record.ts) as 16 kHz linear16: an empty file is a failure, never silence.
    const pcm = readFileSync(join(ROOT, 'drills/fixtures/ai/speech.pcm'));
    const heard: { type: string; text?: string; mode?: string }[] = [];
    let closed: number | null = null;
    let protocol = '';
    const opened =
      pcm.length > 0 &&
      (await new Promise<boolean>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${PORT + 100}${path}`, {
          headers: { host: HOST, origin: `https://${HOST}` },
          protocols: [`gitspace-device.${proof}`],
        } as never);
        socket.binaryType = 'arraybuffer';
        socket.onopen = async () => {
          protocol = socket.protocol;
          resolve(true);
          for (let offset = 0; offset < pcm.length; offset += 3200) {
            socket.send(new Uint8Array(pcm.subarray(offset, offset + 3200)));
            await Bun.sleep(5);
          }
          socket.send(JSON.stringify({ type: 'stop' }));
        };
        socket.onmessage = (event) =>
          heard.push(JSON.parse(String(event.data)));
        socket.onclose = (event) => {
          closed = event.code;
          resolve(false);
        };
        socket.onerror = () => resolve(false);
      }));
    const until = Date.now() + 30_000;
    while (
      closed === null &&
      Date.now() < until &&
      !heard.some(
        (message) => message.type === 'done' || message.type === 'error',
      )
    )
      await Bun.sleep(100);
    const finals = heard
      .filter((message) => message.type === 'final')
      .map((message) => message.text)
      .join(' ');
    // Nova-3's stand-in answers Cloudflare's transcript only for the recording's exact audio: the words are what was
    // said in it, and only if GitSpace and Cell carried all of it.
    const words = (text: string) =>
      text
        .toLowerCase()
        .replace(/[^a-z ]/gu, ' ')
        .split(/\s+/u)
        .filter(Boolean)
        .join(' ');
    const stream = workersAi.heard.at(-1);
    check(
      '14 a browser enrolls (GitSpace’s browser device)',
      browserEnrolled.ok,
      { status: browserEnrolled.status },
    );
    check(
      `14 dictation over a WebSocket: the recording's ${pcm.length} bytes reach Nova-3 whole and come back as "${SPEECH_TEXT}", the subprotocol echoed`,
      pcm.length > 0 &&
        opened &&
        protocol === `gitspace-device.${proof}` &&
        heard[0]?.type === 'ready' &&
        stream?.recording === true &&
        stream.bytes === pcm.length &&
        words(finals).includes(words(SPEECH_TEXT)),
      {
        audio: pcm.length,
        providerHeard: stream ?? null,
        finals,
        opened,
        protocol: protocol.slice(0, 30),
        closed,
        heard: heard.slice(0, 12),
      },
    );

    // ---- 15: the account UI's live socket (a hibernated WebSocket) ----------------
    // The account directory socket a tab holds (`/v1/directory/events`, the browser device's proof): the whole
    // directory first, then the slices that change, here a project created while it is open.
    const directoryPath = '/v1/directory/events';
    const directoryProof = signRpcRequest({
      deviceId: browserId,
      method: 'GET',
      path: directoryPath,
      body: new Uint8Array(),
      signingPrivateKey: browserPrivate,
    });
    const directory: string[] = [];
    const directorySocket = new WebSocket(
      `ws://127.0.0.1:${PORT + 100}${directoryPath}`,
      {
        headers: { host: HOST, origin: `https://${HOST}` },
        protocols: [`gitspace-device.${directoryProof}`],
      } as never,
    );
    directorySocket.onmessage = (event) => directory.push(String(event.data));
    const directoryOpen = await new Promise<boolean>((resolve) => {
      directorySocket.onopen = () => resolve(true);
      directorySocket.onerror = () => resolve(false);
      directorySocket.onclose = () => resolve(false);
    });
    const firstUntil = Date.now() + 15_000;
    while (directory.length === 0 && Date.now() < firstUntil)
      await Bun.sleep(100);
    const before = directory.length;
    const live = await client.project.create({
      name: 'Live project',
      baseBranch: 'main',
      repositoryUrl: null,
    });
    const liveId = live.status === 'ok' ? live.value.project.id : 'none';
    const liveUntil = Date.now() + 20_000;
    while (
      !directory.slice(before).some((message) => message.includes(liveId)) &&
      Date.now() < liveUntil
    )
      await Bun.sleep(200);
    check(
      '15 the account UI’s live socket: the directory first, then the project created while it is open',
      directoryOpen &&
        before > 0 &&
        directory.slice(before).some((message) => message.includes(liveId)),
      {
        open: directoryOpen,
        first: directory[0]?.slice(0, 200),
        after: directory.slice(before).map((message) => message.slice(0, 200)),
        project: liveId,
      },
    );
    directorySocket.close();

    // ---- 16: the workspace's agent runtime ----------------------------------------------
    // Its snapshot, read from the workspace's objects (conversations, documents, code checkpoint), and a prompt as the
    // composer sends it (runtime.submit). The fleet has no model credential (no provider keys in the drill), so GitSpace
    // refuses the turn with its own message; an agent's turn, and the tools it calls, need a model provider.
    const prompt = `Hello from the Cell drill ${crypto.randomUUID().slice(0, 8)}`;
    const submitted = await client.runtime.submit({
      projectId: workspace.projectId,
      workspaceId: workspace.workspaceId,
      requestId: crypto.randomUUID(),
      text: prompt,
    });
    const read = await client.runtime.snapshot({
      projectId: workspace.projectId,
      workspaceId: workspace.workspaceId,
    });
    const snapshot =
      read.status === 'ok'
        ? (read.value as {
            conversations?: unknown[];
            documents?: Record<string, unknown>;
          })
        : null;
    check(
      '16 the workspace’s agent runtime answers its snapshot (its objects’ state and code checkpoint)',
      snapshot !== null &&
        Array.isArray(snapshot.conversations) &&
        snapshot.documents?.['gitspace.code'] !== undefined,
      read.status === 'ok'
        ? JSON.stringify(read.value).slice(0, 400)
        : why(read.error),
    );
    check(
      '16 a prompt is refused as GitSpace refuses it on an account with no model',
      submitted.status === 'error' &&
        /no admitted model/.test(why(submitted.error)),
      submitted.status === 'ok' ? submitted.value : why(submitted.error),
    );

    // ---- 18: an agent's turn, and the AI services its tools use -----------------------
    // The account's profile admits a chat model (the stand-in, by its API key in GitSpace's credential vault), and a
    // prompt runs a real turn: the model asks for web_search (Workers AI web search), web_fetch (a page turned to
    // Markdown by toMarkdown) and codemode (decide on Clef, generate_image on FLUX), and GitSpace hands it their results.
    const state = await client.inference.list({});
    const profile =
      state.status === 'ok'
        ? (
            state.value as {
              profiles: {
                id: string;
                revision: number;
                name: string;
                settings: Record<string, unknown>;
              }[];
            }
          ).profiles[0]
        : undefined;
    let configured: unknown =
      state.status === 'ok' ? 'no profile' : why(state.error);
    if (profile !== undefined) {
      const updated = await client.inference.update({
        profileId: profile.id,
        expectedRevision: profile.revision,
        name: profile.name,
        settings: {
          ...profile.settings,
          modelRoles: { default: 'drill/drill-chat', fast: 'drill/drill-chat' },
          providers: {
            models: {
              drill: {
                name: 'Drill',
                api: 'openai-completions',
                baseUrl: `http://127.0.0.1:${BASE + 66}/v1`,
                models: [
                  {
                    id: 'drill-chat',
                    name: 'Drill Chat',
                    reasoning: false,
                    input: ['text'],
                    contextWindow: 128000,
                    maxTokens: 4096,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  },
                ],
              },
            },
          },
        },
      });
      const keyed = await client.providers.apiKey.set({
        profileId: profile.id,
        providerId: 'drill',
        key: 'drill-model-key',
      });
      configured = {
        updated: updated.status === 'ok' ? 'ok' : why(updated.error),
        keyed: keyed.status === 'ok' ? 'ok' : why(keyed.error),
      };
    }
    const turn = `Use your tools, drill ${crypto.randomUUID().slice(0, 8)}`;
    const asked = await client.runtime.submit({
      projectId: workspace.projectId,
      workspaceId: workspace.workspaceId,
      requestId: crypto.randomUUID(),
      text: turn,
    });
    const turnUntil = Date.now() + 120_000;
    let answered: (typeof model.calls)[number] | undefined;
    while (Date.now() < turnUntil) {
      answered = model.calls.find(
        (call) =>
          call.prompt.includes(turn) && Object.keys(call.results).length > 0,
      );
      if (answered !== undefined) break;
      // A turn GitSpace ended (its conversation failed) gets no further.
      const now = await client.runtime.snapshot({
        projectId: workspace.projectId,
        workspaceId: workspace.workspaceId,
      });
      if (
        now.status === 'ok' &&
        JSON.stringify(now.value).includes('"status":"failed"')
      )
        break;
      await Bun.sleep(500);
    }
    const asking = model.calls.find((call) => call.prompt.includes(turn));
    results.agentTurn = {
      configured,
      asked: asked.status === 'ok' ? asked.value : why(asked.error),
      tools: asking?.tools,
      results: answered?.results,
    };
    const result = (id: string) => answered?.results[id] ?? '';
    check(
      '18 the profile admits a chat model by its API key, and a prompt runs a turn on it',
      asked.status === 'ok' && asking !== undefined,
      {
        configured,
        asked: asked.status === 'ok' ? asked.value : why(asked.error),
        calls: model.calls.map((call) => ({
          prompt: call.prompt.slice(-300),
          tools: call.tools.length,
          results: Object.keys(call.results),
        })),
      },
    );
    check(
      '18 web_search answers through the AI binding’s websearch',
      result('call_search').includes(
        'developers.cloudflare.com/durable-objects',
      ),
      result('call_search').slice(0, 400),
    );
    check(
      '18 web_fetch turns a page to Markdown through toMarkdown',
      /doc\.pdf|Metadata/.test(result('call_fetch')),
      result('call_fetch').slice(0, 400),
    );
    check(
      '18 codemode’s decide answers on Clef through the AI binding',
      // GitSpace's decide answers each question by name, from Clef (`{ answers: { unmodified: { bool: 0.9 } }, model: 'cloudflare/clef-flash' }`).
      /answers[^a-z]*unmodified/.test(result('call_code')) &&
        /clef/.test(result('call_code')),
      result('call_code').slice(0, 600),
    );
    check(
      '18 codemode’s generate_image draws on FLUX through the AI binding',
      /image/.test(result('call_code')) &&
        !/Image generation uses/.test(result('call_code')),
      result('call_code').slice(0, 600),
    );
    const after = await client.runtime.snapshot({
      projectId: workspace.projectId,
      workspaceId: workspace.workspaceId,
    });
    check(
      '18 the turn is kept in the workspace’s objects (its snapshot shows the reply)',
      after.status === 'ok' &&
        JSON.stringify(after.value).includes('The tools answered'),
      after.status === 'ok'
        ? JSON.stringify(after.value).slice(0, 600)
        : why(after.error),
    );
  }

  // ---- 4, 5 -----------------------------------------------------------------------
  // GitSpace's own Artifacts code store and the fleet's AI catalog, in a probe Worker uploaded the same way.
  const probeBuilt = await Bun.build({
    entrypoints: [join(ROOT, 'drills/fixtures/gitspace/probe.ts')],
    target: 'browser',
    format: 'esm',
    external: ['cloudflare:workers', 'node:*'],
    plugins: [
      NODE_BUILTINS,
      {
        name: 'gitspace-artifacts',
        setup: (build) =>
          void build.onResolve({ filter: /^gitspace-artifacts$/ }, () => ({
            path: join(
              values.gitspace as string,
              'packages/runtime-workspace-do/src/artifacts.ts',
            ),
          })),
      },
      {
        // GitSpace's account Worker's modules, and what they import, as its own build resolves them.
        name: 'gitspace-account',
        setup: (build) =>
          void build.onResolve({ filter: /^gitspace-account\// }, (args) => {
            const account = join(
              values.gitspace as string,
              'packages/account-worker/src',
            );
            const specifier = args.path.slice('gitspace-account/'.length);
            return {
              path:
                specifier.includes('/') &&
                !specifier.startsWith('workers-ai') &&
                !specifier.startsWith('document-')
                  ? Bun.resolveSync(specifier, account)
                  : join(account, `${specifier}.ts`),
            };
          }),
      },
    ],
  });
  if (!probeBuilt.success) throw new Error(probeBuilt.logs.join('\n'));
  const PROBE = `${NAMESPACE}-probe`;
  const probeUpload = await upload(
    {
      main_module: 'probe.js',
      compatibility_date: '2026-08-27',
      compatibility_flags: ['nodejs_compat'],
      bindings: [
        { type: 'artifacts', name: 'ARTIFACTS', namespace: 'gsp-probe' },
        { type: 'ai', name: 'AI' },
        {
          type: 'send_email',
          name: 'WATCHDOG_EMAIL',
          allowed_sender_addresses: ['watchdog@gitspace.sh'],
        },
        {
          type: 'plain_text',
          name: 'WATCHDOG_EMAIL_FROM',
          text: 'watchdog@gitspace.sh',
        },
        {
          type: 'plain_text',
          name: 'WATCHDOG_EMAIL_TO',
          text: 'ops@inkibra.com',
        },
      ],
    },
    [
      {
        name: 'probe.js',
        type: 'esm',
        bytes: new Uint8Array(await probeBuilt.outputs[0]!.arrayBuffer()),
      },
    ],
    PROBE,
  );
  check(
    '4 a probe Worker of GitSpace’s code uploads the same way',
    probeUpload.status === 200 && probeUpload.body.success,
    probeUpload,
  );
  const probeHost = PROBE_HOST;
  const probe = (path: string) =>
    fetch(`${APP}${path}`, {
      headers: { host: probeHost },
      signal: AbortSignal.timeout(300_000),
    });
  const made = (await (await probe('/artifacts')).json()) as {
    project?: { remote: string };
    workspace?: { remote: string };
    credentials?: { remote: string; plaintext: string };
    head?: string | null;
    error?: string;
  };
  check(
    '4 GitSpace’s code store creates a project repository and forks a workspace from it (Artifacts on Cell)',
    made.project !== undefined &&
      made.workspace !== undefined &&
      typeof made.head === 'string',
    made,
  );
  if (made.credentials !== undefined) {
    const work = join(fleet.dir, 'clone');
    mkdirSync(work, { recursive: true });
    const remote = new URL(made.credentials.remote);
    const via = `${APP}${remote.pathname}`;
    const cloned = Bun.spawnSync(
      [
        'git',
        '-c',
        `http.extraHeader=Host: ${remote.host}`,
        '-c',
        `http.extraHeader=Authorization: Bearer ${made.credentials.plaintext}`,
        'clone',
        '-q',
        via,
        'w1',
      ],
      { cwd: work },
    );
    const head =
      cloned.exitCode === 0
        ? Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: join(work, 'w1') })
            .stdout.toString()
            .trim()
        : '';
    check(
      '4 git clones the fork with its token, at the project’s initial commit',
      cloned.exitCode === 0 && head === made.head,
      {
        code: cloned.exitCode,
        stderr: cloned.stderr.toString().slice(0, 800),
        head,
        expected: made.head,
      },
    );
  }
  // GitSpace's AI services through its own functions on the binding (its agent tools need a turn; see 18).
  const services = (await (await probe('/services')).json()) as Record<
    string,
    { ok?: any; error?: string }
  >;
  results.services = services;
  check(
    '19 GitSpace’s document-to-Markdown (attachments, ghost sessions) converts a PDF through toMarkdown',
    typeof services.markdown?.ok === 'string' &&
      services.markdown.ok.includes('Cell converts this PDF'),
    services.markdown,
  );
  check(
    '19 GitSpace’s Workers AI image (generate_image’s cloudflare/ models) draws on FLUX.2',
    services.image?.ok?.mimeType?.startsWith('image/') === true &&
      services.image.ok.bytes > 0,
    services.image,
  );
  check(
    '19 GitSpace’s decision (decide, judge, Chatter digests) answers on Clef',
    typeof services.decision?.ok?.answers?.unmodified?.bool === 'number',
    services.decision,
  );
  check(
    '19 GitSpace’s web_search (Cloudflare’s Web Search API) answers through env.AI.websearch',
    JSON.stringify(services.search?.ok ?? '').includes(
      'developers.cloudflare.com/durable-objects',
    ),
    services.search,
  );
  check(
    '19 GitSpace’s web_fetch turns a public page (example.com) to Markdown through toMarkdown',
    services.fetch?.ok?.status === 200 &&
      services.fetch.ok.via === 'converted' &&
      /doc\.pdf|Cell converts/.test(services.fetch.ok.content),
    services.fetch,
  );

  // Mail: GitSpace's watchdog's send, in the probe, through the send_email binding (SMTP, the binding's restriction kept).
  const before = mailed.length;
  const sent = (await (await probe('/mail')).json()) as {
    messageId?: string;
    error?: string;
  };
  const message = mailed[before];
  check(
    '17 GitSpace’s watchdog mail goes out through send_email (SMTP with the environment’s secrets)',
    typeof sent.messageId === 'string' &&
      message?.from === 'watchdog@gitspace.sh' &&
      message.to.includes('ops@inkibra.com') &&
      /Subject: Spend digest/.test(message.data),
    {
      sent,
      message: message && { ...message, data: message.data.slice(0, 300) },
    },
  );
  const models = (await (await probe('/models')).json()) as
    { name: string; task: string }[] | { error: string };
  check(
    '5 env.AI.models() lists the fleet’s catalog, in Workers AI’s task names',
    Array.isArray(models) &&
      Object.keys(capabilities.ai?.models ?? {}).every((name) =>
        models.some((model) => model.name === name),
      ) &&
      models.every((model) =>
        [
          'Text Generation',
          'Text-to-Speech',
          'Text-to-Image',
          'Automatic Speech Recognition',
        ].includes(model.task),
      ),
    models,
  );

  // ---- 20 ---------------------------------------------------------------------
  // GitSpace's code mode, its own code (runtime-codemode.ts, unchanged) in
  // a probe Worker's Durable Object: the script runs in the Worker Loader's
  // sandbox, and its tools, model and images calls come back
  // through the RpcTarget and the ImageReader entrypoint it was handed.
  const codemodeWasm = wasmModules();
  const codemodeBuilt = await Bun.build({
    entrypoints: [join(ROOT, 'drills/fixtures/gitspace/codemode-probe.ts')],
    target: 'browser',
    format: 'esm',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:*', 'node:*'],
    plugins: [
      NODE_BUILTINS,
      codemodeWasm.plugin,
      {
        name: 'gitspace-codemode',
        setup: (build) =>
          void build.onResolve({ filter: /^gitspace-codemode$/ }, () => ({
            path: join(
              values.gitspace as string,
              'packages/account-worker/src/runtime-codemode.ts',
            ),
          })),
      },
    ],
  });
  if (!codemodeBuilt.success) throw new Error(codemodeBuilt.logs.join('\n'));
  const CODEMODE = `${NAMESPACE}-codemode`;
  const codemodeUpload = await upload(
    {
      main_module: 'probe.js',
      compatibility_date: '2026-08-27',
      compatibility_flags: ['nodejs_compat'],
      bindings: [
        { type: 'worker_loader', name: 'CODEMODE_LOADER' },
        {
          type: 'durable_object_namespace',
          name: 'CODEMODE',
          class_name: 'CodemodeProbe',
        },
      ],
      migrations: {
        new_tag: 'v1',
        steps: [{ new_sqlite_classes: ['CodemodeProbe'] }],
      },
    } as unknown as UploadMetadata,
    [
      {
        name: 'probe.js',
        type: 'esm',
        bytes: new Uint8Array(await codemodeBuilt.outputs[0]!.arrayBuffer()),
      },
      ...codemodeWasm.modules.values(),
    ],
    CODEMODE,
  );
  check(
    '20 a probe Worker with GitSpace’s code mode uploads the same way',
    codemodeUpload.status === 200 && codemodeUpload.body.success,
    codemodeUpload,
  );
  const script = [
    "const found = await tools.space_search({ q: 'cells' });",
    "const said = await completion({ prompt: 'hello' });",
    "const image = new TextDecoder().decode(await images.read('img-1'));",
    'display({ found, image });',
    'return { said, image };',
  ].join('\n');
  const ran = (await (
    await fetch(`${APP}/codemode`, {
      method: 'POST',
      headers: { host: CODEMODE_HOST },
      body: script,
      signal: AbortSignal.timeout(120_000),
    })
  ).json()) as {
    result?: { status: string; content: { text: string }[] };
    calls?: unknown[];
    error?: string;
  };
  const texts = ran.result?.content.map((item) => JSON.parse(item.text)) ?? [];
  check(
    "20 GitSpace's code mode runs a script in the Worker Loader: a tool call, a model call and images.read come back through its capabilities",
    ran.result?.status === 'completed' &&
      JSON.stringify(ran.calls) ===
        JSON.stringify([{ tool: 'space_search', args: { q: 'cells' } }]) &&
      JSON.stringify(texts.at(-1)) ===
        JSON.stringify({
          said: { operation: 'completion', args: { prompt: 'hello' } },
          image: 'image img-1',
        }) &&
      (texts[0] as { image?: string })?.image === 'image img-1',
    ran,
  );

  // ---- 7 ----------------------------------------------------------------------
  // A release that does not answer its health probe is rolled back, and the upload fails, as GitSpace's deployer reverts.
  const broken = await upload(
    { main_module: 'probe.js', compatibility_date: '2026-08-27', bindings: [] },
    [
      {
        name: 'probe.js',
        type: 'esm',
        bytes: new TextEncoder().encode(
          "export default { fetch() { return new Response('broken', { status: 500 }); } };",
        ),
      },
    ],
    PROBE,
  );
  const afterRevert = await probe('/models');
  check(
    '7 an unhealthy release is rolled back and its upload fails; the one before still answers',
    broken.status === 400 &&
      !broken.body.success &&
      /rolled back/.test(broken.body.errors[0]?.message ?? '') &&
      afterRevert.status === 200,
    { broken, after: afterRevert.status },
  );

  // ---- 8 ----------------------------------------------------------------------
  // Suspend and resume a tenant (Cell's own: the platform's dispatcher refuses it on Cloudflare).
  const suspend = (action: 'suspend' | 'resume') =>
    fetch(
      `${API}/accounts/cell/workers/dispatch/namespaces/${NAMESPACE}/scripts/${SCRIPT}/${action}`,
      { method: 'POST', headers: { authorization: `Bearer ${ORG_TOKEN}` } },
    ).then((response) => response.json() as Promise<{ success: boolean }>);
  const suspended = await suspend('suspend');
  const whileSuspended = await tenant('/healthz').then(
    (response) => response.status,
  );
  const resumed = await suspend('resume');
  let afterResume = 0;
  for (let attempt = 0; attempt < 60 && afterResume !== 200; attempt++) {
    afterResume = await tenant('/healthz').then((response) => response.status);
    if (afterResume !== 200) await Bun.sleep(500);
  }
  check(
    '8 a suspended tenant does not answer; resumed, it does',
    suspended.success &&
      whileSuspended === 404 &&
      resumed.success &&
      afterResume === 200,
    { suspended, whileSuspended, resumed, afterResume },
  );

  // ---- 6 ----------------------------------------------------------------------
  // GitSpace's sandbox Worker (its machine provider: @cloudflare/sandbox over a container class), uploaded the
  // same way with its wrangler file's container class; its image is GitSpace's own (packages/sandbox-worker/Dockerfile,
  // built beforehand as gitspace-sandbox:cell-trial). Its image preflight execs in a sandbox container.
  const sandboxBuilt = await Bun.build({
    entrypoints: [
      join(values.gitspace as string, 'packages/sandbox-worker/src/index.ts'),
    ],
    target: 'browser',
    format: 'esm',
    external: [
      'cloudflare:workers',
      'cloudflare:sockets',
      'cloudflare:email',
      'node:*',
    ],
  });
  if (!sandboxBuilt.success) throw new Error(sandboxBuilt.logs.join('\n'));
  const SANDBOX = 'gitspace-sandbox-worker';
  const sandboxUpload = await upload(
    {
      main_module: 'index.js',
      compatibility_date: '2026-08-29',
      compatibility_flags: [
        'nodejs_compat',
        'enable_request_signal',
        'request_signal_passthrough',
      ],
      bindings: [
        {
          type: 'durable_object_namespace',
          name: 'Sandbox',
          class_name: 'GitSpaceSandbox',
        },
        {
          type: 'plain_text',
          name: 'SANDBOX_HOSTNAME',
          text: 'sandboxes.gitspace.test',
        },
      ],
      containers: [{ class_name: 'GitSpaceSandbox' }],
    },
    [
      {
        name: 'index.js',
        type: 'esm',
        bytes: new Uint8Array(await sandboxBuilt.outputs[0]!.arrayBuffer()),
      },
    ],
    SANDBOX,
  );
  check(
    '6 GitSpace’s sandbox Worker, a container class, uploads the same way',
    sandboxUpload.status === 200 && sandboxUpload.body.success,
    sandboxUpload,
  );
  const preflightStarted = Date.now();
  const preflight = await fetch(`${APP}/_image/preflight`, {
    method: 'POST',
    headers: { host: SANDBOX_HOST, 'x-gitspace-user-id': ACCOUNT },
    signal: AbortSignal.timeout(600_000),
  }).catch((error: unknown) => ({
    status: 0,
    text: async () => String(error),
  }));
  const preflightBody = await preflight.text();
  results.sandboxPreflightMs = Date.now() - preflightStarted;
  check(
    '6 its image preflight runs in a sandbox container (Bun and GitSpace’s host present)',
    preflight.status === 200 && preflightBody.includes('"status":"ok"'),
    { status: preflight.status, body: preflightBody.slice(0, 1500) },
  );
} finally {
  results.platformSeen = [...new Set(platformSeen)];
  writeFileSync(
    join(fleet.dir, 'results.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  if (!values.keep) {
    fleet.stop();
    orgServer.stop(true);
    workersAi.server.stop(true);
    smtp.stop(true);
    model.server.stop(true);
    platformStandIn.stop(true);
    await removePacks().catch((error: unknown) =>
      log(`packs bucket: ${String(error)}`),
    );
  }
}
log(
  failures.length === 0
    ? 'all checks pass'
    : `${failures.length} checks fail: ${failures.join('; ')}`,
);
if (!values.keep) process.exit(failures.length === 0 ? 0 : 1);
mkdirSync(values.dir as string, { recursive: true });
