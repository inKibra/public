// The org service: a fleet's control plane for uploaded Workers, in the
// shapes of Cloudflare's REST API that a Workers for Platforms platform
// uses (GitSpace's deployer: docs/platform.md), over Cell's own functions
// (../cli: environments, releases, secrets, rollback).
//
// A dispatch namespace is one deployment of the fleet; a script in it is
// one environment of that deployment (one per team account), reached at
// the hostname the service gives it.
//
//   PUT    /client/v4/accounts/:account/workers/dispatch/namespaces/:ns/scripts/:script   upload (multipart: metadata + modules)
//   GET    /client/v4/accounts/:account/workers/dispatch/namespaces/:ns/scripts/:script   the script's environment and release
//   DELETE /client/v4/accounts/:account/workers/dispatch/namespaces/:ns/scripts/:script   delete its environment
//   POST   …/scripts/:script/suspend | …/scripts/:script/resume                           stop or start its environment (Cell's own)
//   GET    /client/v4/accounts/:account/artifacts/namespaces/:name                          an Artifacts namespace (they need no creation on Cell)
//   POST   /client/v4/accounts/:account/artifacts/namespaces                                "
//
// An upload: the environment is made if new, the metadata's `secret_text`
// values (and the profile's secrets) are set, the bundle built
// (build.ts) and deployed, the nodes waited for, and the environment
// probed (`healthPath`): a release that does not answer is rolled back to
// the one before and the upload fails. Answers are Cloudflare's envelope
// (`{ success, errors, messages, result }`).

import { timingSafeEqual } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addDomain,
  createEnvironment,
  deleteEnvironment,
  readRoutes,
  startEnvironment,
  stopEnvironment,
  waitForGeneration,
} from '../cli/environments';
import { deploy, rollback, status, waitForNodes } from '../cli/release';
import { setSecrets } from '../cli/secrets';
import type { Store } from '../cli/store';
import {
  type UploadMetadata,
  type UploadProfile,
  uploadSecrets,
} from '../cloudflare/upload';
import { buildUpload, type UploadModule } from './build';

export type OrgServiceOptions = {
  store: Store;
  fleet: string;
  /** The bearer token callers present (Cloudflare's API token, for the platform). */
  token: string;
  /** What the fleet provides uploaded Workers (../cloudflare/upload.ts), or per script. */
  profile:
    UploadProfile | ((namespace: string, script: string) => UploadProfile);
  /** Values of the profile's secrets (store credentials, provider keys), set on every environment. */
  profileSecrets?: Readonly<Record<string, string>>;
  /** The hostname a script answers at (default: none beyond the environment's own). */
  hostname?: (namespace: string, script: string) => string | undefined;
  /** A node's public port (`http://127.0.0.1:7100`): where the health probe asks. */
  probeUrl?: string;
  /** The path a release must answer 2xx on (`/healthz`), or none; or per script. */
  healthPath?:
    string | ((namespace: string, script: string) => string | undefined);
  /** How long a probe tries (default 60 s). */
  probeMs?: number;
  /** Where the nodes read container images (Artifacts' and browsers' images are built at deploy). */
  images?: Parameters<typeof deploy>[0]['images'];
  /** The deployment a dispatch namespace is (default: the namespace's name). */
  deploymentOf?: (namespace: string) => string;
  log?: (line: string) => void;
};

type Envelope = {
  success: boolean;
  errors: { code: number; message: string }[];
  messages: unknown[];
  result: unknown;
};
const ok = (result: unknown, status = 200) =>
  Response.json(
    { success: true, errors: [], messages: [], result } satisfies Envelope,
    { status },
  );
const failed = (status: number, code: number, message: string) =>
  Response.json(
    {
      success: false,
      errors: [{ code, message }],
      messages: [],
      result: null,
    } satisfies Envelope,
    { status },
  );

const SCRIPT =
  /^\/client\/v4\/accounts\/([^/]+)\/workers\/dispatch\/namespaces\/([^/]+)\/scripts\/([^/]+)(?:\/(suspend|resume))?$/;
const ARTIFACTS =
  /^\/client\/v4\/accounts\/([^/]+)\/artifacts\/namespaces(?:\/([^/]+))?$/;

/** An environment's name for a script: Cell's names are lowercase letters, digits and dashes. */
export const environmentName = (script: string) =>
  script
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 48);

export class OrgService {
  readonly #options: OrgServiceOptions;
  /** One upload per script at a time. */
  readonly #busy = new Map<string, Promise<unknown>>();
  constructor(options: OrgServiceOptions) {
    this.#options = options;
  }

  #log(line: string) {
    (this.#options.log ?? console.log)(`org: ${line}`);
  }

  #authorized(request: Request): boolean {
    const given = Buffer.from(request.headers.get('authorization') ?? '');
    const wanted = Buffer.from(`Bearer ${this.#options.token}`);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  }

  async handle(request: Request): Promise<Response> {
    if (!this.#authorized(request))
      return failed(401, 10000, 'Authentication error');
    const path = new URL(request.url).pathname;
    try {
      const script = SCRIPT.exec(path);
      if (script !== null) {
        const [, , namespace, name, action] = script as unknown as [
          string,
          string,
          string,
          string,
          string | undefined,
        ];
        const deployment = (this.#options.deploymentOf ?? ((ns: string) => ns))(
          namespace,
        );
        const env = environmentName(name);
        if (action === 'suspend' && request.method === 'POST')
          return ok(await this.#suspend(deployment, env, true));
        if (action === 'resume' && request.method === 'POST')
          return ok(await this.#suspend(deployment, env, false));
        if (action !== undefined)
          return failed(405, 10405, 'Method not allowed');
        if (request.method === 'PUT')
          return await this.#serialized(`${deployment}/${env}`, () =>
            this.#upload(request, namespace, deployment, name, env),
          );
        if (request.method === 'GET')
          return await this.#describe(deployment, env, name);
        if (request.method === 'DELETE') {
          await deleteEnvironment(
            this.#options.store,
            this.#options.fleet,
            deployment,
            env,
          );
          return ok(null);
        }
        return failed(405, 10405, 'Method not allowed');
      }
      const artifacts = ARTIFACTS.exec(path);
      if (artifacts !== null) {
        // Artifacts namespaces are made by their first binding on Cell: each answers as created.
        if (request.method === 'GET' && artifacts[2] !== undefined)
          return ok({ name: artifacts[2] });
        if (request.method === 'POST' && artifacts[2] === undefined) {
          const body = (await request.json().catch(() => ({}))) as {
            namespace?: string;
            name?: string;
          };
          return ok({ name: body.namespace ?? body.name ?? '' });
        }
        return failed(405, 10405, 'Method not allowed');
      }
      return failed(404, 10007, 'Not found');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#log(`${request.method} ${path}: ${message}`);
      return failed(400, 10021, message);
    }
  }

  async #serialized(
    key: string,
    work: () => Promise<Response>,
  ): Promise<Response> {
    const before = this.#busy.get(key) ?? Promise.resolve();
    const run = before.catch(() => {}).then(work);
    this.#busy.set(key, run);
    try {
      return await run;
    } finally {
      if (this.#busy.get(key) === run) this.#busy.delete(key);
    }
  }

  async #environment(deployment: string, env: string) {
    const routes = await readRoutes(this.#options.store, this.#options.fleet);
    return routes?.routes.environments.find(
      (entry) =>
        entry.deployment === deployment &&
        entry.name === env &&
        entry.state !== 'deleted',
    );
  }

  async #upload(
    request: Request,
    namespace: string,
    deployment: string,
    script: string,
    env: string,
  ): Promise<Response> {
    const started = Date.now();
    const form = await request.formData();
    const metadataPart = form.get('metadata');
    if (metadataPart === null)
      return failed(400, 10021, 'the upload has no metadata part');
    const metadata = JSON.parse(
      typeof metadataPart === 'string'
        ? metadataPart
        : await metadataPart.text(),
    ) as UploadMetadata;
    const modules: UploadModule[] = [];
    for (const [name, value] of form.entries()) {
      if (name === 'metadata' || typeof value === 'string') continue;
      const file = value as unknown as File;
      modules.push({
        name: file.name || name,
        type: file.type,
        bytes: new Uint8Array(await file.arrayBuffer()),
      });
    }
    const { store, fleet } = this.#options;
    let route = await this.#environment(deployment, env);
    if (route === undefined) {
      const made = await createEnvironment(store, fleet, deployment, env, {
        switches: { effects: 'on' },
      });
      await waitForGeneration(store, fleet, made.generation, {
        timeoutMs: 60_000,
        intervalMs: 200,
      });
      route = made.route;
      this.#log(`${deployment}/${env}: environment ${route.id}`);
    }
    const hostname = this.#options.hostname?.(namespace, script);
    if (hostname !== undefined && !route.hostnames.includes(hostname)) {
      const added = await addDomain(store, fleet, deployment, env, hostname);
      await waitForGeneration(store, fleet, added.generation, {
        timeoutMs: 60_000,
        intervalMs: 200,
      });
    }
    const secrets = {
      ...(this.#options.profileSecrets ?? {}),
      ...uploadSecrets(metadata),
    };
    if (Object.keys(secrets).length > 0)
      await setSecrets(store, fleet, deployment, route.id, secrets);

    const dir = mkdtempSync(join(tmpdir(), 'cell-upload-'));
    try {
      // The profile's `{hostname}` is the script's own (an Artifacts origin is its environment's URL).
      const host = hostname ?? route.hostnames[0] ?? '';
      const profile = JSON.parse(
        JSON.stringify(
          typeof this.#options.profile === 'function'
            ? this.#options.profile(namespace, script)
            : this.#options.profile,
        ).replaceAll('{hostname}', host),
      ) as UploadProfile;
      const bundle = await buildUpload(dir, modules, metadata, profile);
      const before = await status(store, deployment, route.id, 1);
      const deployed = await deploy({
        store,
        bundle,
        app: bundle,
        deployment,
        environment: route.id,
        name: env,
        vars: {},
        ...(this.#options.images === undefined
          ? {}
          : { images: this.#options.images }),
      });
      if (deployed.seq !== null)
        await waitForNodes(store, deployment, route.id, deployed.seq, {
          timeoutMs: 180_000,
        });
      const healthPath =
        typeof this.#options.healthPath === 'function'
          ? this.#options.healthPath(namespace, script)
          : this.#options.healthPath;
      const healthy = await this.#probe(host || undefined, healthPath);
      if (!healthy.ok) {
        // A release that does not answer is reverted to the one before, as the platform's own probe reverts.
        if (before.head === null)
          return failed(
            400,
            10021,
            `the release did not answer ${healthPath}: ${healthy.reason}; there is no release before it`,
          );
        await rollback(store, deployment, route.id, {
          reason: `health probe: ${healthy.reason}`,
        });
        const reverted = await status(store, deployment, route.id, 1);
        await waitForNodes(store, deployment, route.id, reverted.seq, {
          timeoutMs: 180_000,
        });
        return failed(
          400,
          10021,
          `the release did not answer ${healthPath}: ${healthy.reason}; it was rolled back`,
        );
      }
      this.#log(
        `${deployment}/${env}: release ${deployed.seq} live in ${Date.now() - started} ms`,
      );
      return ok({
        id: script,
        etag: deployed.seq === null ? null : String(deployed.seq),
        startup_time_ms: Date.now() - started,
        modified_on: new Date().toISOString(),
        created_on: new Date().toISOString(),
        handlers: ['fetch'],
        compatibility_date: metadata.compatibility_date,
        compatibility_flags: metadata.compatibility_flags ?? [],
        cell: {
          deployment,
          environment: route.id,
          hostnames:
            hostname === undefined
              ? route.hostnames
              : [...route.hostnames, hostname],
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async #probe(
    host: string | undefined,
    healthPath: string | undefined,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const { probeUrl } = this.#options;
    if (
      healthPath === undefined ||
      probeUrl === undefined ||
      host === undefined
    )
      return { ok: true };
    const until = Date.now() + (this.#options.probeMs ?? 60_000);
    let reason = 'no answer';
    while (Date.now() < until) {
      try {
        const response = await fetch(new URL(healthPath, probeUrl), {
          headers: { host },
          signal: AbortSignal.timeout(10_000),
        });
        if (response.ok) return { ok: true };
        reason = `${response.status} ${(await response.text()).slice(0, 200)}`;
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      await Bun.sleep(500);
    }
    return { ok: false, reason };
  }

  async #describe(
    deployment: string,
    env: string,
    script: string,
  ): Promise<Response> {
    const route = await this.#environment(deployment, env);
    if (route === undefined)
      return failed(
        404,
        10007,
        `This Worker (${script}) does not exist on your account.`,
      );
    return ok({
      id: script,
      cell: {
        deployment,
        environment: route.id,
        state: route.state,
        hostnames: route.hostnames,
        release: await status(this.#options.store, deployment, route.id, 5),
      },
    });
  }

  async #suspend(deployment: string, env: string, suspend: boolean) {
    const { store, fleet } = this.#options;
    const changed = await (suspend ? stopEnvironment : startEnvironment)(
      store,
      fleet,
      deployment,
      env,
    );
    await waitForGeneration(store, fleet, changed.generation, {
      timeoutMs: 60_000,
      intervalMs: 200,
    });
    return { state: changed.route.state };
  }
}
