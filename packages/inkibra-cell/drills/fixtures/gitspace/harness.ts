// What the GitSpace drills share (drills/gitspace.ts, drills/gitspace-machine.ts):
// a local fleet with its MinIO bucket, GitSpace's release and the tenant's
// root key, the org service and GitSpace's deployer's upload, the tenant's
// requests through the node, and a Durable Object called as its stub calls it.

import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initFleet, readRoutes } from '../../../cli/environments';
import { generateFleetKey, putFleetKey } from '../../../cli/secrets';
import { decodeRpc, encodeRpc, type RpcCarrier } from '../../../cloudflare/rpc';
import type { UploadMetadata } from '../../../cloudflare/upload';
import { objectKey } from '../../../cloudflare/workers';
import { cellTypeOf } from '../../../cloudflare/wrangler';
import { OrgService, type OrgServiceOptions } from '../../../platform/service';
import { Fleet } from '../../fleet';

export const FLEET = 'dev';

/** A one-node fleet for GitSpace, its ports from `base` (MinIO, the node, the org service). */
export async function startFleet(options: {
  dir: string;
  base: number;
  node: string;
  bucketName: string;
  /** Set CELLD_CONTAINER_PUBLISH (an engine whose bridges the node cannot reach: Docker Desktop). */
  publish: boolean;
}) {
  const fleet = new Fleet(options.dir);
  const bucket = await fleet.bucket(options.bucketName, options.base);
  await initFleet(bucket.store, FLEET, 'cell.test');
  const key = generateFleetKey();
  await putFleetKey(bucket.store, FLEET, key.publicKey);
  const keyFile = join(fleet.dir, 'fleet.key');
  writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
  const port = options.base + 2;
  await fleet.start({
    name: options.node,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
    keyFile,
    env: options.publish ? { CELLD_CONTAINER_PUBLISH: '1' } : {},
  });
  return {
    fleet,
    bucket,
    port,
    /** The node's app listener: requests reach a Worker by their Host. */
    app: `http://127.0.0.1:${port + 100}`,
    /** A bucket of the drill's MinIO (R2's stand-in for the tenant's buckets). */
    makeBucket(name: string) {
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
    },
  };
}

/** A tenant's root key (Ed25519): its private key's bytes, and its public key as GitSpace's binding has it. */
export function rootKey() {
  const root = generateKeyPairSync('ed25519').privateKey.export({
    format: 'jwk',
  }) as { d: string; x: string };
  return {
    privateKey: new Uint8Array(Buffer.from(root.d, 'base64url')),
    publicKey: Buffer.from(root.x, 'base64url').toString('base64'),
  };
}

export type ReleaseBinding = {
  type: string;
  name: string;
  text?: string;
  bucket_name?: string;
  service?: string;
};

/** GitSpace's release (`/tmp/gitspace-release`: worker.mjs, rregex.wasm and the upload metadata its deployer writes). */
export function loadRelease(dir: string) {
  const metadata = JSON.parse(
    readFileSync(join(dir, 'metadata.json'), 'utf8'),
  ) as UploadMetadata & { bindings: ReleaseBinding[] };
  const manifest = JSON.parse(
    readFileSync(join(dir, 'worker.manifest.json'), 'utf8'),
  ) as { modules: { name: string; type: 'esm' | 'wasm' }[] };
  return {
    metadata,
    /**
     * Sets each named binding's text; a name the release does not declare
     * (an optional var, as DEFAULT_ACCOUNT_RELEASE) is added as plain text.
     */
    set(values: Readonly<Record<string, string>>) {
      for (const [name, text] of Object.entries(values)) {
        const binding = metadata.bindings.find((b) => b.name === name);
        if (binding === undefined)
          metadata.bindings.push({ type: 'plain_text', name, text });
        else binding.text = text;
      }
    },
    modules: () =>
      manifest.modules.map((module) => ({
        ...module,
        bytes: new Uint8Array(readFileSync(join(dir, module.name))),
      })),
  };
}

export type Module = {
  name: string;
  type: 'esm' | 'wasm';
  bytes: Uint8Array<ArrayBuffer>;
};

export type Upload = {
  status: number;
  body: {
    success: boolean;
    errors: { message: string }[];
    result: Record<string, unknown>;
  };
};

/** The org service on `port`, and GitSpace's deployer's upload to it (packages/platform/src/deployer.ts `uploadScript`, byte for byte its multipart shape). */
export function startOrg(options: OrgServiceOptions & { port: number }) {
  const org = new OrgService(options);
  const server = Bun.serve({
    port: options.port,
    hostname: '127.0.0.1',
    maxRequestBodySize: 512 * 1024 * 1024,
    idleTimeout: 255,
    fetch: (request) => org.handle(request),
  });
  const api = `http://127.0.0.1:${server.port}/client/v4`;
  return {
    org,
    server,
    async upload(
      namespace: string,
      script: string,
      meta: UploadMetadata,
      modules: Module[],
    ): Promise<Upload> {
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
        `${api}/accounts/cell/workers/dispatch/namespaces/${namespace}/scripts/${script}`,
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${options.token}`,
            'content-type': `multipart/form-data; boundary=${boundary}`,
          },
          body: new Blob(parts),
          signal: AbortSignal.timeout(1_800_000),
        },
      );
      return {
        status: response.status,
        body: (await response.json()) as never,
      };
    },
  };
}

/** A request to a hostname of the fleet, through the node's app listener. */
export function hostFetch(app: string, host: string) {
  return (path: string, init: RequestInit = {}) =>
    fetch(`${app}${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), host },
      signal: init.signal ?? AbortSignal.timeout(120_000),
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

/** One of a deployment's Durable Objects, called as its stub calls it (Workers RPC), through the node's internal listener. */
export async function callObject(
  options: {
    store: Parameters<typeof readRoutes>[0];
    port: number;
    deployment: string;
    /** The fleet (default `dev`, the drills' local one). */
    fleet?: string;
    /** The environment by name, when the deployment has several (the org service's: one per script). */
    environment?: string;
    /** How the request reaches a node's internal listener (default: this machine's, at `port + 1`). */
    send?: (path: string, body: string) => Promise<Response>;
  },
  className: string,
  name: string,
  method: string,
  args: unknown[],
): Promise<unknown> {
  const route = (
    await readRoutes(options.store, options.fleet ?? FLEET)
  )?.routes.environments.find(
    (entry) =>
      entry.deployment === options.deployment &&
      entry.state === 'active' &&
      (options.environment === undefined || entry.name === options.environment),
  );
  if (route === undefined) throw new Error('no environment');
  // (As a stub's call: the chain's deadline is the namespace binding's, minutes, not the ingress default.)
  const scope = `${cellTypeOf(className)}:${options.deployment}$${route.id}$${objectKey(name)}`;
  const body = JSON.stringify({
    method: 'rpc',
    args: [method, await encodeRpc(args, plain)],
    chain: {
      id: crypto.randomUUID().replaceAll('-', '').slice(0, 16),
      stack: [],
      deadline: Date.now() + 180_000,
      caller: null,
    },
  });
  const response = await (options.send?.(`/do/${scope}`, body) ??
    fetch(`http://127.0.0.1:${options.port + 1}/do/${scope}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(200_000),
    }));
  const reply = (await response.json()) as {
    ok: boolean;
    invoked?: { value: string };
    error?: { code: string; message?: string };
  };
  if (!reply.ok || reply.invoked === undefined)
    throw new Error(`${reply.error?.code}: ${reply.error?.message}`);
  const outcome = decodeRpc(reply.invoked.value, plain) as {
    ok: boolean;
    value?: unknown;
    error?: unknown;
  };
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/**
 * An R2 bucket for the run (the Artifacts packs'), made through Cloudflare's
 * API with the drill's token, and removed after: R2's S3 credentials for an
 * API token are its id and its value's SHA-256.
 */
export async function r2Bucket(options: {
  account: string;
  tokenFile: string;
  name: string;
}) {
  const token = readFileSync(options.tokenFile, 'utf8').trim();
  const verified = (await (
    await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json()) as { result: { id: string } };
  const api = `https://api.cloudflare.com/client/v4/accounts/${options.account}/r2/buckets`;
  const endpoint = `https://${options.account}.r2.cloudflarestorage.com`;
  const accessKeyId = verified.result.id;
  const secretAccessKey = new Bun.CryptoHasher('sha256')
    .update(token)
    .digest('hex');
  await fetch(api, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: options.name }),
  });
  const client = () =>
    new Bun.S3Client({
      endpoint,
      bucket: options.name,
      region: 'auto',
      accessKeyId,
      secretAccessKey,
    });
  // (A new R2 bucket takes a moment to take writes.)
  for (let attempt = 0; attempt < 60; attempt++) {
    const probe = client().file('cell-drill-ready');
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
  return {
    endpoint,
    bucket: options.name,
    accessKeyId,
    secretAccessKey,
    async remove() {
      const packs = client();
      for (;;) {
        const listed = await packs.list({ maxKeys: 1000 });
        const keys = (listed.contents ?? []).map((entry) => entry.key);
        if (keys.length === 0) break;
        await Promise.all(keys.map((key) => packs.delete(key)));
      }
      await fetch(`${api}/${options.name}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      });
    },
  };
}

/** The @cloudflare/sandbox a GitSpace checkout resolves (its ContainerProxy, for a class's outbound handlers). */
export function sandboxPackage(gitspace: string): string {
  const store = join(gitspace, 'node_modules/.bun');
  const entry = readdirSync(store).find((name) =>
    name.startsWith('@cloudflare+sandbox@'),
  );
  if (entry === undefined)
    throw new Error('GitSpace’s build has no @cloudflare/sandbox');
  return join(store, entry, 'node_modules/@cloudflare/sandbox/dist/index.js');
}

/**
 * GitSpace's sandbox Worker (packages/sandbox-worker, its source unmodified)
 * as one module, built as GitSpace's build bundles it. `standIn` puts the
 * install's platform in front of it (platform/install-platform.ts); `classes`
 * replaces the plain re-export of `GitSpaceSandbox` with code that exports
 * one (a deployment's outbound handlers).
 */
export async function sandboxWorkerModule(options: {
  gitspace: string;
  dir: string;
  standIn?: boolean;
  classes?: string;
}): Promise<Module> {
  mkdirSync(options.dir, { recursive: true });
  const entry = join(options.dir, 'sandbox-entry.ts');
  const source = JSON.stringify(
    join(options.gitspace, 'packages/sandbox-worker/src/index.ts'),
  );
  writeFileSync(
    entry,
    [
      `import worker, { GitSpaceSandbox } from ${source};`,
      `import { withInstallPlatform } from ${JSON.stringify(join(import.meta.dir, '../../../platform/install-platform.ts'))};`,
      `export { ContainerProxy } from ${JSON.stringify(sandboxPackage(options.gitspace))};`,
      options.classes ?? 'export { GitSpaceSandbox };',
      `export default ${options.standIn === true ? 'withInstallPlatform(worker)' : 'worker'};`,
      '',
    ].join('\n'),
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
  if (!built.success)
    throw new AggregateError(built.logs, 'building the sandbox Worker');
  return {
    name: 'index.js',
    type: 'esm',
    bytes: new Uint8Array(await built.outputs[0]!.arrayBuffer()),
  };
}

/** A tenant's GitSpace account as its operator and an API client reach it (GitSpace's own protocol functions). */
export type GitSpaceAccess = {
  /** The root-signed bootstrap: the account's first run. */
  bootstrap(handle: string): Promise<Response>;
  /** An API client enrolled with a root-signed invite: the enrollment's answer, and its key. */
  enroll(): Promise<{
    response: Response;
    deviceId: string;
    devicePrivate: Uint8Array;
  }>;
  /** GitSpace's client (packages/protocol/src/client.ts), its calls signed with the device's key, at `rpcUrl`. */
  client(
    device: { deviceId: string; devicePrivate: Uint8Array },
    rpcUrl?: string,
  ): Promise<any>;
};

/**
 * Bootstrap, enrollment and GitSpace's client for the account at `host`,
 * its requests made by `send` (a fleet's app listener with the Host
 * header, or a deployed fleet's public hostname).
 */
export function gitspaceAccess(options: {
  gitspace: string;
  host: string;
  accountId: string;
  rootPrivate: Uint8Array;
  rootPublic: string;
  send: (request: Request) => Promise<Response>;
}): GitSpaceAccess {
  const at = (path: string) => `https://${options.host}${path}`;
  const enrollUrl = at('/v1/devices/enroll');
  const imports = async () => ({
    relay: (await import(
      join(options.gitspace, 'packages/protocol/src/relay.ts')
    )) as {
      createRelayAuthorization(key: Uint8Array, target: string): string;
    },
    grants: (await import(
      join(options.gitspace, 'packages/protocol/src/device-grant.ts')
    )) as {
      signDeviceInvite(invite: unknown, key: Uint8Array): unknown;
      createDeviceBinding(input: unknown): unknown;
      deviceProtocolBase64: { encode(bytes: Uint8Array): string };
    },
    ed25519: (
      (await import(
        join(options.gitspace, 'node_modules/@noble/curves/ed25519.js')
      )) as {
        ed25519: {
          utils: { randomSecretKey(): Uint8Array };
          getPublicKey(key: Uint8Array): Uint8Array;
        };
      }
    ).ed25519,
    client: (await import(
      join(options.gitspace, 'packages/protocol/src/client.ts')
    )) as {
      createGitSpaceClient(options: unknown): any;
    },
  });
  return {
    async bootstrap(handle) {
      const { relay } = await imports();
      return options.send(
        new Request(at('/v1/accounts/bootstrap'), {
          method: 'POST',
          headers: {
            authorization: relay.createRelayAuthorization(
              options.rootPrivate,
              '/v1/accounts/bootstrap',
            ),
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            rootPublicKey: options.rootPublic,
            handle,
            vaultKey: Buffer.from(
              crypto.getRandomValues(new Uint8Array(32)),
            ).toString('base64'),
          }),
        }),
      );
    },
    async enroll() {
      const { grants, ed25519 } = await imports();
      const devicePrivate = ed25519.utils.randomSecretKey();
      const inviteId = crypto.randomUUID();
      const deviceId = crypto.randomUUID();
      const now = Date.now();
      const invite = grants.signDeviceInvite(
        {
          version: 1,
          userId: options.accountId,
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
          enrollUrl,
        },
        options.rootPrivate,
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
      const response = await options.send(
        new Request(enrollUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ invite, binding }),
        }),
      );
      return { response, deviceId, devicePrivate };
    },
    async client(device, rpcUrl) {
      const { grants, client } = await imports();
      return client.createGitSpaceClient({
        key: {
          version: 2,
          userId: options.accountId,
          deviceId: device.deviceId,
          signingPrivateKey: grants.deviceProtocolBase64.encode(
            device.devicePrivate,
          ),
          rpcUrl: rpcUrl ?? at('/rpc'),
          enrollUrl,
        },
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          options.send(new Request(input, init)),
      });
    },
  };
}

/**
 * The probe Worker (probe.ts) built against GitSpace's checkout: its
 * Artifacts code store and its account Worker's AI services, resolved as
 * GitSpace's build resolves them.
 */
export async function gitspaceProbeModule(gitspace: string): Promise<Module> {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'probe.ts')],
    target: 'browser',
    format: 'esm',
    external: ['cloudflare:workers', 'node:*'],
    plugins: [
      {
        name: 'gitspace-artifacts',
        setup: (build) =>
          void build.onResolve({ filter: /^gitspace-artifacts$/ }, () => ({
            path: join(
              gitspace,
              'packages/runtime-workspace-do/src/artifacts.ts',
            ),
          })),
      },
      {
        name: 'gitspace-account',
        setup: (build) =>
          void build.onResolve({ filter: /^gitspace-account\// }, (args) => {
            const account = join(gitspace, 'packages/account-worker/src');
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
  if (!built.success)
    throw new AggregateError(built.logs, 'building the probe');
  return {
    name: 'probe.js',
    type: 'esm',
    bytes: new Uint8Array(await built.outputs[0]!.arrayBuffer()),
  };
}

/** Cloudflare's API with a token. */
function cloudflare(token: string) {
  const api = 'https://api.cloudflare.com/client/v4';
  return async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await fetch(`${api}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
    });
    const body = (await response.json()) as {
      success: boolean;
      errors: unknown;
      result: T;
    };
    if (!body.success)
      throw new Error(`Cloudflare ${path}: ${JSON.stringify(body.errors)}`);
    return body.result;
  };
}

/**
 * A proxied CNAME from `hostname` to the fleet's tunnel, made or put
 * right (as cell-dev's DnsRecords are: full name, proxied, automatic TTL).
 * Answers the record's id.
 */
export async function pointAtTunnel(
  token: string,
  zone: string,
  hostname: string,
  tunnel: string,
): Promise<string> {
  const call = cloudflare(token);
  const [found] = await call<{ id: string }[]>(
    `/zones?name=${encodeURIComponent(zone)}`,
  );
  if (found === undefined) throw new Error(`no zone ${zone}`);
  const records = await call<{ id: string }[]>(
    `/zones/${found.id}/dns_records?name=${encodeURIComponent(hostname)}`,
  );
  const record = {
    type: 'CNAME',
    name: hostname,
    content: tunnel,
    proxied: true,
    ttl: 1,
    comment:
      'Managed by the GitSpace drills (drills/fixtures/gitspace/harness.ts): GitSpace on a Cell fleet',
  };
  const existing = records[0];
  const written = await call<{ id: string }>(
    existing === undefined
      ? `/zones/${found.id}/dns_records`
      : `/zones/${found.id}/dns_records/${existing.id}`,
    {
      method: existing === undefined ? 'POST' : 'PUT',
      body: JSON.stringify(record),
    },
  );
  return written.id;
}
