// A Cloudflare Worker as a deployment's app process (docs/environments.md,
// "Workers"). `worker(module, options)` in the bundle:
//
// - declares what the Worker binds to, as native resources: a service
//   binding is a `service()`, a database binding a granted `database()`,
//   and the secrets it names are given to the app as values;
// - hosts the Durable Object classes it exports as cells
//   (`durableObjectCell`), with the same bindings in their env;
// - with `bridge`, takes inbound mail and queue batches from the
//   Cloudflare bridge in its `email()` and `queue()` handlers
//   (`bridge/fleet.ts`);
// - in the app process, serves the module's `fetch(request, env, ctx)`:
//   `env` is the deployment's configuration and secrets for this
//   environment with the bindings over them, `ctx.waitUntil` keeps work
//   alive after the response.
//
// The same bundle is the deployment's cells and its app
// (`cell deploy --worker FILE`). A Worker's `env` is built once and kept
// until the environment's secrets change (Workers code keys its own caches
// on the `env` object).

import { RPC_CHANNEL_HEADER, serveRpcChannel } from './service-rpc';
import {
  app,
  appEnv,
  type AppPolicy,
  type CellOptions,
  onAppShutdown,
  runtimeCall,
  service,
  CALLER_HEADER,
  SCHEME_HEADER,
  URL_HEADER,
} from '../cell/cell';
import { type BindingSpec, createBindings, declareBindings } from './bindings';
import { type BridgeOptions, bridgeRoutes } from './bridge/fleet';
import { type InboundMailOptions, inboundMailRoutes } from './mail/inbound';
import {
  type ArtifactsCellOptions,
  type ArtifactsSettings,
  artifactsGitRoute,
  artifactsIndexCell,
  artifactsRepoCell,
} from './artifacts';
import { type BrowserOptions, browserCells } from './browser';
import { d1DatabaseCell } from './d1';
import { kvNamespaceCell } from './kv';
import { type Crons, cronCell, cronRoute } from './cron';
import { type WorkflowClass, workflowCell } from './workflows';
import { type QueueConsumer, queueCell, queueRoute } from './queues';
import {
  type HeldSocket,
  heldSocket,
  ownSocket,
  upgradeHeaders,
  socketRelay,
} from './websockets';
import {
  type DurableObjectLike,
  durableObjectCell,
  type DurableObjectStateLike,
  durableObjectIdsCell,
  durableObjectNamespace,
  entrypointInstance,
  isWorkerEntrypoint,
  registerWorkerExport,
  setWorkerEnv,
  setWorkerWaitUntil,
  workerExports,
} from './workers';

/** What a Worker receives beside the request and its env. */
export type WorkerContext = {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
  readonly props: unknown;
  /** Loopback bindings to the Worker's own exports (`WorkerOptions.exports`). */
  readonly exports: Record<string, unknown>;
};

export type WorkerModule<Env = never> = {
  fetch?(
    request: Request,
    env: Env,
    ctx: WorkerContext,
  ): Response | Promise<Response>;
  /** A Queue consumer's handler: run on the batches the bridge delivers. */
  queue?(batch: never, env: Env, ctx: WorkerContext): unknown;
  /** A Cron Trigger's handler: run for each occurrence of `triggers.crons`. */
  scheduled?(
    controller: { scheduledTime: number; cron: string; noRetry(): void },
    env: Env,
    ctx: WorkerContext,
  ): unknown;
  /** An inbound message, from the bridge. */
  email?(message: never, env: Env, ctx: WorkerContext): unknown;
};

export type WorkerOptions = {
  /**
   * The Worker's main module's named exports (`import * as exports from
   * './worker'`): `ctx.exports` holds a loopback binding for each
   * `WorkerEntrypoint` class among them, and the namespace of each hosted
   * Durable Object class (by its export name), as on Workers.
   */
  exports?: Readonly<Record<string, unknown>>;
  /** The Worker's bindings, by name, over the env's configuration. */
  bindings?: Readonly<Record<string, BindingSpec>>;
  /** The secrets the app process is given as values in `env`. (A Durable Object's are its namespace's.) */
  secrets?: readonly string[];
  /**
   * The Cloudflare or AWS SES bridge delivers to this Worker: inbound mail to
   * its `email()` handler, queue batches to `queue()`. `secret` names the
   * secret (one of `secrets`) the bridge holds too.
   */
  bridge?: BridgeOptions;
  /**
   * Provider-native inbound email webhooks (e.g. Resend `email.received`) that
   * deliver directly to this Worker's `email()` handler.
   */
  inbound?: InboundMailOptions;
  /**
   * The cell type of this Worker's own D1 databases (`d1` bindings without
   * a `service`): its namespace says who may call them. Another deployment
   * that binds one of them is a `deployment:<name>` caller.
   */
  d1?: Omit<CellOptions, 'id'>;
  /** The cell type of this Worker's own KV namespaces (`kv` bindings without a `service`), as `d1`. */
  kv?: Omit<CellOptions, 'id'>;
  /**
   * The repositories of this Worker's own Artifacts namespaces (`artifacts`
   * bindings without a `service`): their cell type's options and the
   * container image that runs git (artifacts/agent/Dockerfile); `index`
   * is the namespaces' index cell type's.
   */
  artifacts?: ArtifactsCellOptions & { index?: Omit<CellOptions, 'id'> };
  /**
   * The queues this Worker consumes (Wrangler's `queues.consumers`): each
   * is a cell of this deployment, and its batches reach `queue()`. `cell`
   * is the cell type's options, as `d1`.
   */
  queues?: {
    consumers?: readonly QueueConsumer[];
    cell?: Omit<CellOptions, 'id'>;
  };
  /**
   * Cron Triggers (Wrangler's `triggers.crons`): `scheduled()` runs once
   * for each occurrence of each expression, once for the fleet (cron.ts).
   * `crons` may be a function of the environment, so a release says what
   * each environment runs (`({ name }) => (name === 'main' ? [...] : [])`).
   * `cell` is the schedule's cell type's options, as `d1`.
   */
  triggers?: { crons?: Crons; cell?: Omit<CellOptions, 'id'> };
  /**
   * Where the Worker's handlers (`fetch`, `queue`, `scheduled`) may send
   * requests: hosts, `any` or `none`. Without it they send nowhere. (A
   * Durable Object's or a workflow step's requests are its namespace's to
   * allow.)
   */
  outbound?: AppPolicy['outbound'];
  /**
   * The Worker's workflows (Wrangler's `workflows`): each name with its
   * `WorkflowEntrypoint` class. An instance is a cell of this deployment
   * (workflows.ts); `cell` is that cell type's options, as `d1`.
   */
  workflows?: {
    classes: Readonly<Record<string, WorkflowClass>>;
    cell?: Omit<CellOptions, 'id'>;
  };
  /** The cell type of the directory of this Worker's Durable Object ids (`idFromString`), as `d1`. */
  durableObjectIds?: Omit<CellOptions, 'id'>;
  /**
   * Browser Run, for a `browser` binding without a `service` (browser.ts):
   * the browser's image (browser/Dockerfile) and the cells' options.
   */
  browser?: BrowserOptions;
  /** The Durable Object classes this Worker hosts, by cell id. */
  durableObjects?: Readonly<
    Record<
      string,
      {
        class: new (state: never, env: never) => object;
        options?: Omit<CellOptions, 'id'>;
      }
    >
  >;
};

/**
 * The length a Worker's response names (`content-length`), beside it for the
 * node (`DECLARED_LENGTH_HEADER`, executor/src/http.rs): Bun drops a
 * response's own `content-length` when it sends a streamed body it does not
 * hold whole, and Workers keeps it, so the node sets it back.
 */
const DECLARED_LENGTH_HEADER = 'x-cell-declared-length';
/** The largest request body a Worker's server takes: Workers' own largest. */
export const MAX_REQUEST_BYTES = 500 * 1000 * 1000;
function withDeclaredLength(response: Response): Response {
  const length = response.headers.get('content-length');
  if (length === null || !/^\d+$/.test(length)) return response;
  try {
    response.headers.set(DECLARED_LENGTH_HEADER, length);
    return response;
  } catch {
    // Headers that cannot change (a fetch's own response, passed on).
    const headers = new Headers(response.headers);
    headers.set(DECLARED_LENGTH_HEADER, length);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

export function worker<Env>(
  module: WorkerModule<Env>,
  options: WorkerOptions = {},
): void {
  const bindings = options.bindings ?? {};
  declareBindings(bindings);
  // What the bindings need of the platform, declared for the manifest.
  const databases: string[] = [];
  let hostsD1 = false;
  let hostsKv = false;
  let hostsBrowser = false;
  let hostsQueues = (options.queues?.consumers ?? []).length > 0;
  const artifacts: ArtifactsSettings[] = [];
  for (const spec of Object.values(bindings)) {
    if (spec.$binding === 'artifacts') {
      if (typeof spec.service === 'string')
        service(spec.service, {
          deployment:
            typeof spec.deployment === 'string'
              ? spec.deployment
              : spec.service,
        });
      else if (
        typeof spec.namespace === 'string' &&
        !artifacts.some((each) => each.namespace === spec.namespace)
      )
        artifacts.push({
          namespace: spec.namespace,
          origin: String(spec.origin ?? ''),
          objectStore: String(spec.objectStore ?? ''),
          ...(typeof spec.prefix === 'string' ? { prefix: spec.prefix } : {}),
          ...(typeof spec.containerEndpoint === 'string'
            ? { containerEndpoint: spec.containerEndpoint }
            : {}),
          ...(typeof spec.retentionSecs === 'number'
            ? { retentionSecs: spec.retentionSecs }
            : {}),
          ...(typeof spec.maxRepositoryBytes === 'number'
            ? { maxRepositoryBytes: spec.maxRepositoryBytes }
            : {}),
          ...(typeof spec.maxPushBytes === 'number'
            ? { maxPushBytes: spec.maxPushBytes }
            : {}),
          ...(spec.packs === 'attached' || spec.packs === 'presigned'
            ? { packs: spec.packs }
            : {}),
        });
    }
    if (
      (spec.$binding === 'service' ||
        spec.$binding === 'durable-object-namespace') &&
      typeof spec.service === 'string'
    )
      service(spec.service, {
        deployment:
          typeof spec.deployment === 'string' ? spec.deployment : spec.service,
      });
    if (
      (spec.$binding === 'database' || spec.$binding === 'hyperdrive') &&
      typeof spec.database === 'string' &&
      !databases.includes(spec.database)
    )
      databases.push(spec.database);
    if (spec.$binding === 'queue') {
      if (typeof spec.service === 'string')
        service(spec.service, {
          deployment:
            typeof spec.deployment === 'string'
              ? spec.deployment
              : spec.service,
        });
      else hostsQueues = true;
    }
    if (spec.$binding === 'kv') {
      if (typeof spec.service === 'string')
        service(spec.service, {
          deployment:
            typeof spec.deployment === 'string'
              ? spec.deployment
              : spec.service,
        });
      else if (!hostsKv) {
        hostsKv = true;
        kvNamespaceCell(options.kv);
      }
    }
    // Browser Run: this deployment's registry and session cells, or another's through its service.
    if (spec.$binding === 'browser') {
      if (typeof spec.service === 'string')
        service(spec.service, {
          deployment:
            typeof spec.deployment === 'string'
              ? spec.deployment
              : spec.service,
        });
      else if (!hostsBrowser) {
        hostsBrowser = true;
        if (options.browser === undefined)
          throw new Error(
            'a browser binding needs WorkerOptions.browser: the image its sessions run (browser/Dockerfile)',
          );
        browserCells(options.browser, (target, method, args, callOptions) =>
          runtimeCall(target, method, args, callOptions),
        );
      }
    }
    // A D1 database of this deployment is one of its cells; another deployment's is reached through its service.
    if (spec.$binding === 'd1') {
      if (typeof spec.service === 'string')
        service(spec.service, {
          deployment:
            typeof spec.deployment === 'string'
              ? spec.deployment
              : spec.service,
        });
      else if (!hostsD1) {
        hostsD1 = true;
        d1DatabaseCell(options.d1);
      }
    }
  }
  if (hostsQueues)
    queueCell(options.queues?.consumers ?? [], options.queues?.cell);
  if (artifacts.length > 0) {
    if (options.artifacts === undefined)
      throw new Error(
        'worker(): an artifacts binding needs options.artifacts (its container image)',
      );
    const { index, ...repoOptions } = options.artifacts;
    artifactsRepoCell(artifacts, repoOptions);
    artifactsIndexCell(artifacts, index);
  }
  if (options.workflows !== undefined)
    workflowCell(
      options.workflows.classes,
      (target, method, args) => runtimeCall(target, method, args),
      options.workflows.cell,
    );
  // (A release that drops its crons keeps the cell type: its cell wakes once more and retires.)
  if (options.triggers?.crons !== undefined)
    cronCell(options.triggers.crons, options.triggers.cell);
  app({
    secrets: options.secrets ?? [],
    databases,
    ...(options.outbound === undefined ? {} : { outbound: options.outbound }),
  });
  for (const [name, value] of Object.entries(options.exports ?? {})) {
    if (isWorkerEntrypoint(value)) {
      registerWorkerExport(name, { kind: 'entrypoint', Class: value });
      continue;
    }
    // A hosted class is its namespace: the binding that names its cell, or the cell itself.
    const cellId = Object.entries(options.durableObjects ?? {}).find(
      ([, hosted]) => hosted.class === value,
    )?.[0];
    if (cellId === undefined) continue;
    const spec = Object.values(bindings).find(
      (binding) =>
        binding.$binding === 'durable-object-namespace' &&
        binding.cell === cellId &&
        binding.service === undefined,
    );
    let namespace: unknown;
    registerWorkerExport(name, {
      kind: 'namespace',
      binding: () =>
        (namespace ??= durableObjectNamespace({
          cell: cellId,
          prefix: typeof spec?.prefix === 'string' ? spec.prefix : '',
          ...(typeof spec?.deadlineMs === 'number'
            ? { deadlineMs: spec.deadlineMs }
            : {}),
        })),
    });
  }
  // `idFromString` finds a named object through its namespace's directory.
  if (Object.keys(options.durableObjects ?? {}).length > 0)
    durableObjectIdsCell(options.durableObjectIds);
  for (const [id, hosted] of Object.entries(options.durableObjects ?? {}))
    durableObjectCell(
      id,
      (state: DurableObjectStateLike, env) =>
        new hosted.class(state as never, env as never) as DurableObjectLike,
      undefined,
      hosted.options,
    );

  // The git remote of this deployment's Artifacts namespaces.
  const git = artifactsGitRoute(
    new Map(
      artifacts.map((each) => [
        each.namespace,
        { maxPushBytes: each.maxPushBytes },
      ]),
    ),
  );
  // Its own remote is reached in-process, from the app and from its objects,
  // as Cloudflare's Artifacts is reached without the Internet: GitSpace's
  // code store pushes a new repository's first commit to it.
  if (artifacts.length > 0) ownGitRemote(artifacts, git);

  // The app process only: serve the Worker.
  if (appEnv() === undefined) return;
  let built: { from: Readonly<Record<string, unknown>>; env: Env } | undefined;
  const env = (): Env => {
    const from = appEnv() ?? {};
    if (built?.from !== from) {
      built = { from, env: Object.freeze(createBindings(from)) as Env };
      setWorkerEnv(built.env as Readonly<Record<string, unknown>>);
    }
    return built.env;
  };
  const pending = new Set<Promise<unknown>>();
  const context: WorkerContext = {
    waitUntil(promise) {
      const settled = Promise.resolve(promise).catch((error) =>
        console.error('waitUntil:', error),
      );
      pending.add(settled);
      void settled.finally(() => pending.delete(settled));
    },
    passThroughOnException() {},
    props: undefined,
    exports: workerExports,
  };
  setWorkerWaitUntil((promise) => context.waitUntil(promise));
  // A default export that is a WorkerEntrypoint class serves each request with a fresh instance, as on Workers.
  const fetch: WorkerModule<Env>['fetch'] = isWorkerEntrypoint(module)
    ? (request, env, ctx) => {
        const instance = new (
          module as unknown as new (
            ctx: unknown,
            env: unknown,
          ) => { fetch?(request: Request): Response | Promise<Response> }
        )(ctx, env);
        if (instance.fetch === undefined)
          return new Response('Handler does not export a fetch() function.', {
            status: 500,
          });
        return instance.fetch(request);
      }
    : module.fetch;
  const bridged =
    options.bridge === undefined
      ? undefined
      : bridgeRoutes<Readonly<Record<string, unknown>>, WorkerContext>(
          module as never,
          options.bridge,
        );
  const inboundMail =
    options.inbound === undefined
      ? undefined
      : inboundMailRoutes<Readonly<Record<string, unknown>>, WorkerContext>(
          module as never,
          options.inbound,
        );
  const queued = queueRoute<Env, WorkerContext>(module.queue);
  const scheduled = cronRoute<Env, WorkerContext>(module.scheduled);
  Bun.serve<{ held: HeldSocket; queue: Promise<unknown> }>({
    // A Worker has no idle limit of its own; long polls and streams decide.
    idleTimeout: 255,
    // The largest request Workers takes (500 MB, its Enterprise limit). Bun's
    // own 128 MiB default cut a larger one off before the Worker saw it: a
    // git push over it got a 502, not Artifacts' refusal (artifacts/git-http.ts).
    maxRequestBodySize: MAX_REQUEST_BYTES,
    async fetch(arrived, server) {
      try {
        // A service binding's request keeps the URL its caller named, as on
        // Workers. A request the internet made over TLS names `https:`, as
        // on Workers: this server sees the node's plain HTTP, and the node
        // says what the proxy in front of it saw.
        const named =
          arrived.headers.get(URL_HEADER) ??
          (arrived.headers.get(SCHEME_HEADER) === 'https' &&
          arrived.url.startsWith('http://')
            ? `https://${arrived.url.slice('http://'.length)}`
            : null);
        let request: Request = arrived;
        if (named !== null) {
          const headers = new Headers(arrived.headers);
          headers.delete(URL_HEADER);
          headers.delete(SCHEME_HEADER);
          request = new Request(named, {
            method: arrived.method,
            headers,
            body: arrived.body,
            redirect: 'manual',
            // The client going away aborts it (`enable_request_signal`).
            signal: arrived.signal,
          });
        }
        // A service binding's RPC to this Worker (service-rpc.ts).
        // (Only another deployment's service call opens one: the node names that caller.)
        const entrypoint = request.headers.get(RPC_CHANNEL_HEADER);
        if (
          entrypoint !== null &&
          (request.headers.get(CALLER_HEADER) ?? '').startsWith('deployment:')
        )
          return serveRpcChannel(request, () =>
            entrypointInstance(entrypoint === '' ? 'default' : entrypoint),
          );
        const pushed = git(request);
        if (pushed !== undefined) return await pushed;
        const delivered = await bridged?.(
          request,
          env() as Readonly<Record<string, unknown>>,
          context,
        );
        if (delivered !== undefined) return delivered;
        const received = await inboundMail?.(
          request,
          env() as Readonly<Record<string, unknown>>,
          context,
        );
        if (received !== undefined) return received;
        // A batch from one of this deployment's queues.
        const taken = await queued(request, env, context);
        if (taken !== undefined) return taken;
        // An occurrence of one of this deployment's cron triggers.
        const ran = await scheduled(request, env, context);
        if (ran !== undefined) return ran;
        if (fetch === undefined)
          return new Response('Not found', { status: 404 });
        const response = await fetch(request, env(), context);
        // A Durable Object accepted the client's WebSocket: this process
        // holds the connection, and its frames are calls to the object.
        const held = heldSocket(response);
        // Or the Worker's handler accepted it itself (`pair[1].accept()`):
        // this process holds the connection as that object.
        const own = held === undefined ? ownSocket(response) : undefined;
        if (held === undefined && own === undefined)
          return withDeclaredLength(response);
        if (
          server.upgrade(arrived, {
            // The subprotocol the Worker (or its object) chose, and any other headers of its 101, as Workers sends them.
            headers: upgradeHeaders(response),
            data: {
              held: held ?? {
                handle: `own|${crypto.randomUUID()}`,
                call: () => Promise.resolve(undefined),
              },
              queue: Promise.resolve(),
              ...(own === undefined ? {} : { own }),
            },
          })
        )
          return undefined;
        return new Response('the WebSocket upgrade failed', { status: 400 });
      } catch (error) {
        console.error('worker fetch:', error);
        return new Response('Internal Server Error', { status: 500 });
      }
    },
    websocket: {
      // A client that says nothing is still connected.
      idleTimeout: 960,
      open: (client) => socketRelay.open(client),
      message: (client, message) => socketRelay.message(client, message),
      close: (client, code, reason) => socketRelay.close(client, code, reason),
    },
  });
  // What `waitUntil` still holds is finished before the process leaves.
  onAppShutdown(() => Promise.allSettled([...pending]));
}

const OWN_GIT = Symbol.for('inkibra-cell.own-git-remote');

/** `fetch` to one of `artifacts`' origins, on a git path, served by `git` in this process. */
function ownGitRemote(
  artifacts: readonly ArtifactsSettings[],
  git: (request: Request) => Promise<Response> | undefined,
): void {
  const scope = globalThis as { fetch: typeof fetch; [OWN_GIT]?: boolean };
  if (scope[OWN_GIT] === true) return;
  scope[OWN_GIT] = true;
  const origins = new Set(
    artifacts.flatMap((each) => {
      try {
        return [new URL(each.origin).origin];
      } catch {
        return [];
      }
    }),
  );
  const plain = scope.fetch;
  const routed = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : String(input);
    let origin: string | undefined;
    try {
      origin = new URL(url).origin;
    } catch {}
    if (origin !== undefined && origins.has(origin)) {
      const request =
        input instanceof Request && init === undefined
          ? input
          : new Request(input, init);
      const served = git(request);
      if (served !== undefined) return served;
      return plain(request);
    }
    return plain(input, init);
  };
  scope.fetch = Object.assign(routed, {
    preconnect: plain.preconnect,
  }) as typeof fetch;
}
