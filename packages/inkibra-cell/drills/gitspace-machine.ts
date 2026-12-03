// GitSpace's cloud machines on a Cell node's container engine, end to end,
// GitSpace unmodified: its account Worker (the tenant's release) and its
// sandbox Worker (packages/sandbox-worker: GitSpaceSandbox over
// @cloudflare/sandbox, GitSpace's image, standard-1, max_instances 20),
// uploaded as GitSpace's deployer uploads them (fixtures/gitspace/harness.ts,
// shared with drills/gitspace.ts).
//
// The account creates a machine as GitSpace does: an API client (a device
// enrolled with a root-signed invite) calls `machine.createSandbox`; the
// account registers the machine's key and asks its compute provider, through
// the platform relay, to start it. On the fleet the machine reaches its
// account's control URL and relay (https://acme.gitspace.sh,
// https://acme.gssh.dev, or the install's domains with --account-domain and
// --service-domain) as public hostnames through the tunnel; here the
// sandbox Worker's class intercepts those two hosts (its `outboundByHost`,
// HTTPS included, the Cloudflare Containers way) and hands them to the
// fleet's app listener. The platform relay (GitSpace's platform service,
// whose layer is not decided for Cell) is the drill's stand-in.
//
// Checks:
//   1. the account Worker and the sandbox Worker upload; bootstrap; a device enrolls
//   2. machine.createSandbox: the account registers the machine's key and the sandbox starts
//   3. host.js's signed control calls are accepted: it serves its RPC on 8081 ("GitSpace RPC ready")
//   4. host.js's relay WebSocket is up through the intercept, frames both ways
//   5. the account's machine RPC reaches host.js through the sandbox Worker
//   6. the container has standard-1's resources (0.5 vCPU, 4 GiB)
//   7. sleep and destroy end the machine's container
//   8. the sandbox class's 21st container is refused in Cloudflare's words (max_instances 20)
//
// The sandbox image is GitSpace's (packages/sandbox-worker/Dockerfile) as
// `gitspace-sandbox:cell-trial`, built beforehand (docs/platform.md).
// Intercepts need Linux Docker; from a machine with Docker Desktop:
//
//   DIND_MOUNTS="/tmp/gitspace-build /tmp/gitspace-release $CELL_SECRETS_DIR" drills/dind/run.sh drills/gitspace-machine.ts
//
// usage: bun drills/gitspace-machine.ts [--gitspace DIR] [--release DIR] [--dir DIR] [--base PORT]

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { UploadMetadata, UploadProfile } from '../cloudflare/upload';
import { log, ROOT } from './fleet';
import { relayHostname } from './fixtures/gitspace/domains';
import {
  hostFetch,
  loadRelease,
  r2Bucket,
  rootKey,
  startFleet,
  startOrg,
} from './fixtures/gitspace/harness';

const { values } = parseArgs({
  options: {
    gitspace: { type: 'string', default: '/tmp/gitspace-build' },
    release: { type: 'string', default: '/tmp/gitspace-release' },
    /** The install's domains (GitSpace's ACCOUNT_DOMAIN / SERVICE_DOMAIN, inKibra/gitspace.sh#252), for a release
     * built for them. Unset: GitSpace's own. */
    'account-domain': { type: 'string', default: 'gitspace.sh' },
    'service-domain': { type: 'string', default: 'gssh.dev' },
    dir: { type: 'string', default: '/tmp/inkibra-cell/gitspace-machine' },
    base: { type: 'string', default: '22440' },
    node: { type: 'string', default: 'n0' },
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
const GITSPACE = values.gitspace as string;
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1500)}`}`,
  );
  results[what] = ok ? 'ok' : detail;
  if (!ok) failures.push(what);
}
const docker = (args: string[]) =>
  Bun.spawnSync(['docker', ...args])
    .stdout.toString()
    .trim();
if (
  docker(['info', '--format', '{{.OperatingSystem}}']).includes(
    'Docker Desktop',
  )
)
  throw new Error(
    'outbound intercepts need Linux Docker: run this through drills/dind/run.sh',
  );

const BASE = Number(values.base);
const NAMESPACE = 'gitspace';
const TENANT = 'acme';
const TENANT_SCRIPT = `${NAMESPACE}-tenant-${TENANT}`;
const SANDBOX_SCRIPT = 'gitspace-sandbox-worker';
const ACCOUNT_DOMAIN = values['account-domain'] as string;
const SERVICE_DOMAIN = values['service-domain'] as string;
const ACCOUNT_HOST = `${TENANT}.${ACCOUNT_DOMAIN}`;
// The relay's hostname is GitSpace's rule (`<handle>-relay.<domain>` when the two domains are one).
const RELAY_HOST = await relayHostname(
  values.gitspace as string,
  { account: ACCOUNT_DOMAIN, service: SERVICE_DOMAIN },
  TENANT,
);
const SANDBOX_HOST = 'gitspace-sandbox-worker.gitspace.test';
/** GitSpace's account ids: `u-` and 32 hex digits. */
const ACCOUNT_ID = `u-${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex')}`;
const ORG_TOKEN = crypto.randomUUID();
const PROVIDER_TOKEN = crypto.randomUUID();
const STANDIN_PORT = BASE + 70;
const STANDIN = `http://127.0.0.1:${STANDIN_PORT}`;
const MAX_INSTANCES = 20;

const node = await startFleet({
  dir: values.dir as string,
  base: BASE,
  node: values.node as string,
  bucketName: 'cell-gitspace-machine',
  publish: false,
});
const { fleet, bucket, app } = node;
const tenant = hostFetch(app, ACCOUNT_HOST);

// ---- The platform relay's stand-in, and the hosts the sandbox class intercepts ----
// The account reaches its compute provider at
// PLATFORM_URL/__platform/tenants/<tenant>/provider/compute/...; GitSpace's
// platform service forwards those to the sandbox Worker with the account's
// id. A machine's requests to its account's hosts, intercepted in its
// container, come here as /forward/<host>/... and go to the fleet's app
// listener with that Host (WebSockets too).
type Bridge = { upstream?: WebSocket; pending: (string | Uint8Array)[] };
const standin = Bun.serve<Bridge>({
  port: STANDIN_PORT,
  hostname: '127.0.0.1',
  idleTimeout: 255,
  async fetch(request, server) {
    const url = new URL(request.url);
    const forward = /^\/forward\/([^/]+)(\/.*)?$/u.exec(url.pathname);
    if (forward !== null) {
      // The relay host is the account Worker's too: one tenant serves both.
      const host =
        forward[1] === RELAY_HOST ? ACCOUNT_HOST : (forward[1] as string);
      const path = `${forward[2] ?? '/'}${url.search}`;
      if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        const upstream = new WebSocket(`${app.replace('http', 'ws')}${path}`, {
          headers: Object.fromEntries(
            [...request.headers]
              .filter(
                ([name]) =>
                  !/^(host|upgrade|connection|sec-websocket-(key|version|extensions))$/iu.test(
                    name,
                  ),
              )
              .concat([['host', host]]),
          ),
        } as never);
        const data: Bridge = { upstream, pending: [] };
        await new Promise<void>((resolve, reject) => {
          upstream.addEventListener('open', () => resolve(), { once: true });
          upstream.addEventListener(
            'error',
            () => reject(new Error('upstream')),
            { once: true },
          );
        }).catch(() => undefined);
        if (upstream.readyState !== WebSocket.OPEN)
          return new Response('the account refused the WebSocket', {
            status: 502,
          });
        results.relaySockets = Number(results.relaySockets ?? 0) + 1;
        // The host the machine dialled: its relay is the install's relay hostname, not the account's.
        results.relayHosts = [
          ...new Set([...((results.relayHosts as string[]) ?? []), forward[1]]),
        ];
        return server.upgrade(request, { data })
          ? undefined
          : new Response('upgrade failed', { status: 500 });
      }
      const headers = new Headers(request.headers);
      headers.set('host', host);
      return fetch(`${app}${path}`, {
        method: request.method,
        headers,
        body: request.body,
        redirect: 'manual',
      });
    }
    // The tenant's state, which the account reads to know it is active.
    if (url.pathname === `/__platform/tenants/${TENANT}/state`)
      return request.headers.get('authorization') === `Bearer ${PROVIDER_TOKEN}`
        ? Response.json({
            control: { status: 'active' },
            deployment: { active: 'cell-trial', startupTimeMs: null },
          })
        : Response.json({ error: 'unauthorized' }, { status: 401 });
    const compute =
      /^\/__platform\/tenants\/([^/]+)\/provider\/compute(\/.*)$/u.exec(
        url.pathname,
      );
    if (compute !== null) {
      if (request.headers.get('x-gitspace-provider-token') !== PROVIDER_TOKEN)
        return Response.json(
          { status: 'error', error: 'provider token' },
          { status: 401 },
        );
      const path = compute[2] as string;
      // The image is the one the sandbox Worker's deployment runs: the
      // platform's image routes answer for it (compute-provider.ts).
      const image = `registry.cloudflare.com/${values['cf-account']}/gitspace-sandbox@sha256:${'0'.repeat(64)}`;
      if (path === '/v1/images/default')
        return Response.json({ status: 'ok', value: { image } });
      if (path === '/v1/images/prepare')
        return Response.json({
          status: 'ok',
          value: { image, deploymentId: SANDBOX_SCRIPT },
        });
      // An enrollment goes on as the platform sends it: the account, the machine and its environment.
      let body: BodyInit | null = request.body;
      if (path === '/v1/sandboxes') {
        const enrolled = (await request.json()) as {
          machineId: string;
          environment: Record<string, string>;
        };
        body = JSON.stringify({
          userId: ACCOUNT_ID,
          machineId: enrolled.machineId,
          environment: enrolled.environment,
        });
      }
      const headers = new Headers(request.headers);
      headers.delete('content-length');
      headers.set('host', SANDBOX_HOST);
      headers.set('x-gitspace-user-id', ACCOUNT_ID);
      headers.delete('x-gitspace-provider-token');
      results.providerCalls = [
        ...((results.providerCalls as string[] | undefined) ?? []),
        `${request.method} ${path}`,
      ];
      const answer = await fetch(`${app}${path}${url.search}`, {
        method: request.method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(600_000),
      });
      // The platform answers a machine's image as the one it placed it with.
      if (path.endsWith('/image/status') && answer.ok) {
        const status = (await answer.json()) as {
          status: string;
          value?: { image?: string | null };
        };
        if (status.status === 'ok' && status.value !== undefined)
          status.value.image = image;
        return Response.json(status);
      }
      return answer;
    }
    return new Response('not found', { status: 404 });
  },
  websocket: {
    open(ws) {
      const upstream = ws.data.upstream as WebSocket;
      upstream.addEventListener('message', (event) => {
        results.relayFramesIn = Number(results.relayFramesIn ?? 0) + 1;
        ws.send(event.data as string);
      });
      upstream.addEventListener('close', (event) =>
        ws.close(event.code, event.reason),
      );
    },
    message(ws, message) {
      results.relayFramesOut = Number(results.relayFramesOut ?? 0) + 1;
      ws.data.upstream?.send(message);
    },
    close(ws, code, reason) {
      ws.data.upstream?.close(code === 1005 ? 1000 : code, reason);
    },
  },
});

// ---- The account Worker: GitSpace's release for the tenant ----
const root = rootKey();
const release = loadRelease(values.release as string);
release.set({
  ACCOUNT_ID,
  AUTH_PUBLIC_KEY: root.publicKey,
  ACCOUNT_URL: `https://${ACCOUNT_HOST}`,
  RELAY_URL: `https://${RELAY_HOST}`,
  // (A release from before inKibra/gitspace.sh#252 names neither.)
  ACCOUNT_DOMAIN,
  SERVICE_DOMAIN,
  PLATFORM_URL: STANDIN,
  PLATFORM_TOKEN: PROVIDER_TOKEN,
  GITSPACE_OMP_BROKER_TOKEN: crypto.randomUUID(),
});
for (const binding of release.metadata.bindings)
  if (binding.type === 'r2_bucket')
    node.makeBucket(binding.bucket_name as string);
const packs = await r2Bucket({
  account: values['cf-account'] as string,
  tokenFile: values['cf-token-file'] as string,
  name: `cell-conf-machine-packs-${Date.now().toString(36)}`,
});

// GitSpace's sandbox image, built beforehand: the deploy builds this on it.
const sandboxDockerfile = join(fleet.dir, 'sandbox', 'Dockerfile');
mkdirSync(join(fleet.dir, 'sandbox'), { recursive: true });
writeFileSync(sandboxDockerfile, 'FROM gitspace-sandbox:cell-trial\n');

const outbound = { hosts: ['*', `127.0.0.1:${STANDIN_PORT}`] };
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
      endpoint: packs.endpoint,
      bucket: packs.bucket,
      region: 'auto',
      accessKeyId: 'PACKS_KEY',
      secretAccessKey: 'PACKS_SECRET',
    },
    image: join(ROOT, 'artifacts/agent/Dockerfile'),
  },
  browser: { image: join(ROOT, 'browser/Dockerfile') },
  containers: {
    // As GitSpace's wrangler file declares it.
    GitSpaceSandbox: {
      image: sandboxDockerfile,
      instanceType: 'standard-1',
      maxInstances: MAX_INSTANCES,
    },
  },
  outbound,
  secrets: ['R2_KEY', 'R2_SECRET', 'PACKS_KEY', 'PACKS_SECRET'],
};
const org = startOrg({
  store: bucket.store,
  fleet: fleet.dir === '' ? 'dev' : 'dev',
  token: ORG_TOKEN,
  profile,
  profileSecrets: {
    R2_KEY: bucket.key,
    R2_SECRET: bucket.secret,
    PACKS_KEY: packs.accessKeyId,
    PACKS_SECRET: packs.secretAccessKey,
  },
  hostname: (_namespace, script) =>
    script === TENANT_SCRIPT ? ACCOUNT_HOST : SANDBOX_HOST,
  probeUrl: app,
  healthPath: (_namespace, script) =>
    script === TENANT_SCRIPT ? '/healthz' : undefined,
  probeMs: 180_000,
  images: { store: bucket.store },
  log,
  port: BASE + 60,
});

/** The @cloudflare/sandbox GitSpace's build resolves (its ContainerProxy, for the class's outbound handlers). */
function sandboxPackage(): string {
  const store = join(GITSPACE, 'node_modules/.bun');
  const entry = readdirSync(store).find((name) =>
    name.startsWith('@cloudflare+sandbox@'),
  );
  if (entry === undefined)
    throw new Error('GitSpace’s build has no @cloudflare/sandbox');
  return join(store, entry, 'node_modules/@cloudflare/sandbox/dist/index.js');
}

/** GitSpace's sandbox Worker, with the deployment's outbound handlers for the account's two hosts (its source unmodified). */
async function buildSandbox() {
  const entry = join(fleet.dir, 'sandbox', 'entry.ts');
  writeFileSync(
    entry,
    `import worker, { GitSpaceSandbox } from ${JSON.stringify(join(GITSPACE, 'packages/sandbox-worker/src/index.ts'))};
export { ContainerProxy } from ${JSON.stringify(sandboxPackage())};
// What the fleet's tunnel is to a machine: its account's hostnames, here the
// drill's stand-in in front of the fleet's app listener.
const forward = (request: Request) => {
  const url = new URL(request.url);
  return fetch(new Request(${JSON.stringify(`${STANDIN}/forward/`)} + url.host + url.pathname + url.search, request));
};
class Deployed extends GitSpaceSandbox {
  override interceptHttps = true;
}
Object.defineProperty(Deployed, 'name', { value: 'GitSpaceSandbox' });
Deployed.outboundByHost = { ${JSON.stringify(ACCOUNT_HOST)}: forward, ${JSON.stringify(RELAY_HOST)}: forward };
export { Deployed as GitSpaceSandbox };
export default worker;
`,
  );
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'esm',
    external: [
      'cloudflare:workers',
      'cloudflare:sockets',
      'cloudflare:email',
      'node:*',
    ],
  });
  if (!built.success) throw new Error(built.logs.join('\n'));
  return new Uint8Array(await built.outputs[0]!.arrayBuffer());
}

const machines = () =>
  docker([
    'ps',
    '--filter',
    `label=celld.node=${values.node}`,
    '--filter',
    'label=celld.cell',
    '--format',
    '{{.Names}} {{.Image}}',
  ])
    .split('\n')
    .filter((line) => line !== '');
const until = async (what: () => Promise<boolean>, ms: number) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await what().catch(() => false)) return true;
    await Bun.sleep(1000);
  }
  return false;
};

try {
  // ---- 1 ----
  const tenantUpload = await org.upload(
    NAMESPACE,
    TENANT_SCRIPT,
    release.metadata,
    release.modules(),
  );
  const sandboxUpload = await org.upload(
    NAMESPACE,
    SANDBOX_SCRIPT,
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
        { type: 'plain_text', name: 'PROVIDER_ACCOUNT_ID', text: ACCOUNT_ID },
      ],
      containers: [{ class_name: 'GitSpaceSandbox' }],
    } as UploadMetadata,
    [{ name: 'index.js', type: 'esm', bytes: await buildSandbox() }],
  );
  const { createRelayAuthorization } = (await import(
    join(GITSPACE, 'packages/protocol/src/relay.ts')
  )) as { createRelayAuthorization(key: Uint8Array, target: string): string };
  let bootstrap: Response | undefined;
  for (let attempt = 0; attempt < 3 && bootstrap?.ok !== true; attempt++)
    bootstrap = await tenant('/v1/accounts/bootstrap', {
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
        handle: TENANT,
        vaultKey: Buffer.from(
          crypto.getRandomValues(new Uint8Array(32)),
        ).toString('base64'),
      }),
    });
  const bootstrapBody = await bootstrap?.text();
  // A device: an API client, enrolled with a root-signed invite (GitSpace's own protocol).
  const grants = (await import(
    join(GITSPACE, 'packages/protocol/src/device-grant.ts')
  )) as {
    signDeviceInvite(invite: unknown, key: Uint8Array): unknown;
    createDeviceBinding(input: unknown): unknown;
    deviceProtocolBase64: { encode(bytes: Uint8Array): string };
  };
  const { ed25519 } = (await import(
    join(GITSPACE, 'node_modules/@noble/curves/ed25519.js')
  )) as {
    ed25519: {
      utils: { randomSecretKey(): Uint8Array };
      getPublicKey(key: Uint8Array): Uint8Array;
    };
  };
  const devicePrivate = ed25519.utils.randomSecretKey();
  const inviteId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const now = Date.now();
  const invite = grants.signDeviceInvite(
    {
      version: 1,
      userId: ACCOUNT_ID,
      inviteId,
      kind: 'client',
      label: 'cell drill',
      scope: { kind: 'user' },
      capabilities: [
        'rpc.read',
        'rpc.write',
        'fleet.control',
        'devices.manage',
      ],
      canDelegate: false,
      issuedAt: now,
      expiresAt: now + 3_600_000,
      grantTtlMs: null,
      enrollUrl: `https://${ACCOUNT_HOST}/v1/devices/enroll`,
    },
    root.privateKey,
  );
  const binding = grants.createDeviceBinding({
    inviteId,
    deviceId,
    signingPublicKey: grants.deviceProtocolBase64.encode(
      ed25519.getPublicKey(devicePrivate),
    ),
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
    '1 GitSpace’s account and sandbox Workers upload; the account bootstraps; an API client enrolls with a root-signed invite',
    tenantUpload.status === 200 &&
      tenantUpload.body.success &&
      sandboxUpload.status === 200 &&
      sandboxUpload.body.success &&
      bootstrap?.ok === true &&
      enrolled.ok,
    {
      tenant: tenantUpload.body.errors,
      sandbox: sandboxUpload.body.errors,
      bootstrap: bootstrapBody?.slice(0, 400),
      enrolled: enrolledBody.slice(0, 400),
    },
  );

  // The client GitSpace's scripts use, its calls signed with the device's key, through the node.
  const { createGitSpaceClient } = (await import(
    join(GITSPACE, 'packages/protocol/src/client.ts')
  )) as {
    createGitSpaceClient(options: unknown): {
      machines(
        input: object,
      ): Promise<{ isOk(): boolean; value?: unknown; error?: unknown }>;
      machine: Record<
        string,
        (
          input: object,
        ) => Promise<{ isOk(): boolean; value?: unknown; error?: unknown }>
      >;
    };
  };
  const client = createGitSpaceClient({
    key: {
      version: 2,
      userId: ACCOUNT_ID,
      deviceId,
      signingPrivateKey: grants.deviceProtocolBase64.encode(devicePrivate),
      rpcUrl: `https://${ACCOUNT_HOST}/rpc`,
      enrollUrl: `https://${ACCOUNT_HOST}/v1/devices/enroll`,
    },
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.set('host', url.host);
      return fetch(`${app}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body: request.body,
        signal: AbortSignal.timeout(600_000),
      });
    },
  });
  type Machine = {
    id: string;
    state: string;
    provider?: string;
    rpcEndpoint?: string | null;
    error?: string | null;
  };
  const list = async () => {
    const answer = await client.machines({});
    return (answer.isOk() ? (answer.value as Machine[]) : []).filter(
      (machine) => machine.id.startsWith('sandbox-'),
    );
  };

  // ---- 2 ----
  const created = await client.machine.createSandbox!({});
  const machine = created.isOk() ? (created.value as Machine) : undefined;
  results.created = created.isOk() ? created.value : created.error;
  const started = await until(async () => machines().length > 0, 600_000);
  check(
    '2 machine.createSandbox: the account registers the machine’s key and its compute provider starts the sandbox container',
    machine !== undefined && started,
    {
      created: results.created,
      providerCalls: results.providerCalls,
      containers: machines(),
    },
  );

  // ---- 3 ----
  const online = await until(async () => {
    const current = (await list()).find((entry) => entry.id === machine?.id);
    results.machine = current;
    return current?.state === 'online';
  }, 600_000);
  const container = machines()[0]?.split(' ')[0];
  const processes =
    container === undefined
      ? ''
      : docker(['exec', container, 'sh', '-c', 'ps -eo args 2>/dev/null']);
  const health =
    container === undefined
      ? ''
      : docker([
          'exec',
          container,
          'sh',
          '-c',
          'curl -s http://127.0.0.1:8081/health',
        ]);
  check(
    '3 host.js’s signed control calls are accepted: it serves GitSpace’s RPC on 8081 and the account sees the machine online',
    online && processes.includes('/opt/gitspace/host.js') && health.length > 0,
    {
      machine: results.machine,
      health: health.slice(0, 300),
      processes: processes.slice(0, 600),
    },
  );

  // ---- 4 ----
  check(
    `4 host.js’s relay WebSocket dials ${RELAY_HOST} and reaches the account through the intercept, frames both ways`,
    Number(results.relaySockets ?? 0) > 0 &&
      JSON.stringify(results.relayHosts) === JSON.stringify([RELAY_HOST]) &&
      Number(results.relayFramesOut ?? 0) > 0 &&
      Number(results.relayFramesIn ?? 0) > 0,
    {
      hosts: results.relayHosts,
      sockets: results.relaySockets,
      out: results.relayFramesOut,
      in: results.relayFramesIn,
    },
  );

  // ---- 5 ----
  // A machine-authority procedure through the account's /rpc: the account
  // routes it to the machine it names (proxyAccountMachineRpc), through the
  // platform relay and the sandbox Worker to host.js. A project the machine
  // does not have is answered by host.js itself.
  const rpcCalls = () =>
    ((results.providerCalls as string[] | undefined) ?? []).filter((call) =>
      call.endsWith('/rpc'),
    ).length;
  const rpcBefore = rpcCalls();
  const seeded = await (
    client as unknown as {
      project: {
        seed(
          input: object,
        ): Promise<{ isOk(): boolean; value?: unknown; error?: unknown }>;
      };
    }
  ).project.seed({
    projectId: 'cell-drill-none',
    machineId: machine?.id ?? '',
  });
  const answered = seeded.isOk() ? seeded.value : seeded.error;
  const tag = (answered as { _tag?: string } | undefined)?._tag ?? '';
  check(
    '5 the account’s machine RPC (project.seed) reaches host.js through the platform relay and the sandbox Worker, and host.js answers',
    rpcCalls() > rpcBefore && !tag.startsWith('client/'),
    { answered, rpcCalls: rpcCalls() - rpcBefore },
  );

  // ---- 6 ----
  const memory =
    container === undefined
      ? ''
      : docker(['exec', container, 'cat', '/sys/fs/cgroup/memory.max']);
  const cpu =
    container === undefined
      ? ''
      : docker(['exec', container, 'cat', '/sys/fs/cgroup/cpu.max']);
  check(
    '6 the machine’s container has standard-1’s resources (0.5 vCPU, 4 GiB)',
    memory === String(4 * 1024 * 1024 * 1024) && cpu === '50000 100000',
    { memory, cpu },
  );

  // ---- 7 ----
  if (machine === undefined) throw new Error('no machine to sleep and destroy');
  const slept = await client.machine.sleep!({ machineId: machine.id });
  const asleep = await until(async () => machines().length === 0, 180_000);
  const destroyed = await client.machine.destroy!({ machineId: machine.id });
  const gone = await until(
    async () => !(await list()).some((entry) => entry.id === machine?.id),
    180_000,
  );
  check(
    '7 sleep ends the machine’s container; destroy removes the machine',
    slept.isOk() &&
      asleep &&
      destroyed.isOk() &&
      gone &&
      machines().length === 0,
    {
      slept: slept.isOk() ? 'ok' : slept.error,
      asleep,
      destroyed: destroyed.isOk() ? 'ok' : destroyed.error,
      gone,
    },
  );

  // ---- 8 ----
  // max_instances, through the sandbox Worker's provider API as the platform calls it.
  const enroll = (machineId: string) =>
    fetch(
      `${STANDIN}/__platform/tenants/${TENANT}/provider/compute/v1/sandboxes`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gitspace-provider-token': PROVIDER_TOKEN,
        },
        body: JSON.stringify({
          machineId,
          environment: {
            GITSPACE_CONTROL_URL: `https://${ACCOUNT_HOST}`,
            GITSPACE_MACHINE_ID: machineId,
            GITSPACE_USER_ID: ACCOUNT_ID,
          },
        }),
        signal: AbortSignal.timeout(600_000),
      },
    ).then(async (response) => ({
      status: response.status,
      body: await response.text(),
    }));
  const twenty = await Promise.all(
    Array.from({ length: MAX_INSTANCES }, (_, i) => enroll(`sandbox-cap${i}`)),
  );
  const running = machines().length;
  const over = await enroll(`sandbox-cap${MAX_INSTANCES}`);
  // The refusal reaches the caller, or (as @cloudflare/sandbox retries a
  // start Cloudflare refuses for capacity) the node refuses each attempt;
  // either way the 21st never runs.
  const REFUSAL =
    'there is no container instance that can be provided to this durable object';
  await Bun.sleep(5_000);
  const stillRunning = machines().length;
  const nodeRefused = readFileSync(
    join(fleet.dir, `${values.node}.log`),
    'utf8',
  )
    .toLowerCase()
    .includes(REFUSAL);
  const answeredRefused =
    over.status !== 200 && over.body.toLowerCase().includes(REFUSAL);
  check(
    `8 ${MAX_INSTANCES} sandboxes run at once; the ${MAX_INSTANCES + 1}st is refused in Cloudflare’s words (max_instances) and never runs`,
    twenty.every((answer) => answer.status === 200) &&
      running === MAX_INSTANCES &&
      stillRunning === MAX_INSTANCES &&
      (answeredRefused || nodeRefused),
    {
      refused: twenty.filter((answer) => answer.status !== 200).length,
      running,
      stillRunning,
      answeredRefused,
      nodeRefused,
      over: over.body.slice(0, 400),
    },
  );
} catch (error) {
  check(
    'the drill ran to its end',
    false,
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error),
  );
} finally {
  writeFileSync(
    join(fleet.dir, 'results.json'),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  fleet.stop();
  org.server.stop(true);
  standin.stop(true);
  for (const line of machines())
    docker(['rm', '-f', line.split(' ')[0] as string]);
  await packs
    .remove()
    .catch((error: unknown) => log(`packs bucket: ${String(error)}`));
}
log(
  failures.length === 0
    ? 'gitspace-machine: all checks pass'
    : `gitspace-machine: ${failures.length} checks fail: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
