// `@inkibra-cell/cell`: the native Bun Cell API (spike 11).
//
// An application exports resources from a module that loads without
// starting a listener. A cell is a factory over its context that returns
// typed RPC methods; the runtime finds the cell's owner, activates it there
// and sends each call to it. The rest of the module declares what a
// deployment's cells may use (namespaces, services, databases, object
// stores, configuration and secrets), which the deployment tooling compiles
// into the release manifest the host enforces (cli/manifest.ts).
//
// The executor (executor/shim.ts) supplies the live context; app processes
// get handles only. See docs/native-api.md for the semantics.

import type { RestrictedSqlite } from '../sqlite/restricted-sqlite';
import type { CellRef, ErrorCode, WireError } from '../executor/protocol';
import type { CellSocket, SocketAddress, SocketOptions } from './sockets';
import type { Storage } from './storage';
import {
  nodeObjectStoreClient,
  type ObjectStoreClient,
  type ResolvedObjectStore,
} from './object-store';

// ---- the cell's context ------------------------------------------------------

/** A cell's own SQLite database: bun:sqlite, without journaling, checkpoint, ATTACH or extension control. */
export type CellSqlite = RestrictedSqlite;

/** The release a cell activation runs under (from the release manifest). */
export type Release = {
  /** Content hash of the bundle and the manifest. */
  readonly id: string;
  readonly deployment: string;
  readonly environment: string;
};

/**
 * A cell's named, transactional alarms. Each is a row in the cell's own
 * database, written on the cell's connection: set inside a transaction it
 * commits or rolls back with the transaction's other writes, and it is
 * replicated, proven and restored with them. The runtime keeps celld's one
 * alarm per cell at the earliest of them. Several per cell.
 */
export type CellAlarms = {
  /** Arms (or moves) `name` to fire at `at`. Synchronous: it is a local write. */
  set(name: string, at: number | Date): void;
  /** When `name` fires next, or `null`. While `name`'s handler runs, `null` unless it re-armed itself. */
  get(name: string): number | null;
  delete(name: string): void;
  list(): { name: string; at: number }[];
};

/** What the `alarm` handler receives for each due alarm. */
export type AlarmInfo = {
  readonly name: string;
  readonly scheduledAt: number;
  /** Failed attempts before this one (backoff 2 s × 2^n, dropped after 6). */
  readonly retryCount: number;
  readonly isRetry: boolean;
};

/** What the `onDeploy` handler receives: the release that landed. */
export type DeployInfo = {
  readonly release: Release;
  readonly previous: string | null;
};

/** Code loaded at runtime (`ctx.loader.load`). */
export type LoaderModules = Record<
  string,
  string | { js: string } | { text: string } | { json: unknown }
>;

export type LoadOptions = {
  /** Specifier to source. Loaded code imports only these (and nothing from the bundle). */
  modules: LoaderModules;
  main: string;
  /**
   * Values and functions the loaded code receives as its `env` (its only
   * capabilities). Functions run in the cell, as the cell: their outputs are
   * the cell's, gated as the cell's.
   */
  env?: Record<string, unknown>;
  /**
   * `null` (default): no network. `{ hosts }`: a mediated `fetch` limited to
   * these hosts, within the cell's own outbound policy.
   */
  outbound?: null | { hosts: string[] };
  /**
   * `vm` (default): a `node:vm` context in the cell's own thread, each call
   * bounded by `timeoutMs` of synchronous running. `thread`: a Bun Worker
   * thread with its own heap, stopped when idle; use it for code that needs
   * real separation (its CPU is not metered as the cell's deliveries).
   */
  isolation?: 'vm' | 'thread';
  /** Synchronous budget per call in `vm` mode (default 1000 ms). */
  timeoutMs?: number;
};

export type LoadedCode = {
  /** Calls `method` on the main module's export `entrypoint` (default export when omitted). */
  call(method: string, args: unknown[], entrypoint?: string): Promise<unknown>;
  /** A proxy whose methods call the export `name`. */
  entrypoint<T = Record<string, (...args: never[]) => unknown>>(
    name?: string,
  ): T;
  /** Frees the loaded code (a `thread` stops its Worker). */
  dispose(): void;
};

export type CellLoader = { load(options: LoadOptions): LoadedCode };

export type CellContext = {
  readonly cell: string;
  readonly key: string;
  /** The cell's own database, synchronous. */
  readonly sqlite: CellSqlite;
  /**
   * One SQLite transaction around an asynchronous closure. Until it commits
   * or rolls back the input gate delivers nothing else to this cell, so no
   * other call reads its uncommitted rows. `rollback()` marks it rolled back.
   */
  transaction<T>(
    closure: (transaction: { rollback(): void }) => Promise<T>,
  ): Promise<T>;
  readonly alarms: CellAlarms;
  readonly loader: CellLoader;
  /** The deployment's configuration for this environment (resolved at deploy; no secrets). */
  readonly env: Readonly<Record<string, unknown>>;
  readonly release: Release;
  /** Runs `closure` with the input gate closed to every other call. */
  blockConcurrencyWhile<T>(closure: () => Promise<T>): Promise<T>;
  /** Work that outlives the call that started it; work that must survive a move belongs in an alarm. */
  waitUntil(promise: Promise<unknown>): void;
  /** The cell's container, when its type declares one (`CellOptions.container`). */
  readonly container?: CellContainer;
};

/** A cell type's container: each cell of the type may run one, on the node that owns the cell. */
export type ContainerOptions = {
  /** A Dockerfile's path (built at deploy) or an image reference (pulled at deploy). */
  image: string;
  /** Cloudflare's instance types (`lite`, `basic`, `standard-1`, ...): the container's CPU and memory. */
  instanceType?: string;
  /** How many of the type's containers one node runs at once. */
  maxInstances?: number;
  /** The OCI runtime (`runsc` for gVisor); the node's default without one. */
  runtime?: string;
  /**
   * Cell's own (not Cloudflare's): where the containers see their packs
   * (`CellContainer.packs`), as absolute paths inside the container: `mount`
   * holds what the cell attaches, read-only; the container writes to
   * `outbox` what the cell adopts.
   */
  packs?: { mount: string; outbox: string };
};

export type ContainerStartOptions = {
  entrypoint?: readonly string[];
  env?: Record<string, unknown>;
  /** Whether the container may reach the Internet (default: it may not). It never reaches the node or its network. */
  enableInternet?: boolean;
  labels?: Record<string, unknown>;
  /** One of `CellContainer.images` (Cloudflare's `durable_object` scheduling policy). */
  image?: string;
  /** Refused: snapshots are not carried out. */
  containerSnapshot?: { id: string };
  /** Cloudflare's instance type, or a custom size, for this start. */
  instance?: string | { vcpu: number; memoryMib: number; diskMb: number };
};

/**
 * `ctx.container`, as Cloudflare's. The container belongs to the cell on
 * the node that owns it: it outlives the cell's idle eviction (under its
 * inactivity timeout), and a cell that moves to another node starts a new
 * one. Its disk is temporary.
 */
export type CellContainer = {
  readonly running: boolean;
  /** The class's images by name: what `start({ image })` takes. */
  readonly images: Readonly<Record<string, string>>;
  /** Starts it. Returns at once; a start that fails is reported by `monitor()`. */
  start(options?: ContainerStartOptions): void;
  /** Resolves when the container exits with 0; rejects for any other end. */
  monitor(): Promise<void>;
  destroy(error?: unknown): Promise<void>;
  signal(signo: number): void;
  /**
   * One of the container's ports: `fetch` is an HTTP request to it, carried
   * by the node; `connect` a raw socket to it, one of the cell's sockets.
   */
  getTcpPort(port: number): {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
    connect(address?: SocketAddress, options?: SocketOptions): CellSocket;
  };
  /** How long the container outlives the cell's inactivity: more than 0, at most 6 hours. */
  setInactivityTimeout(durationMs: number | bigint): Promise<void>;
  /** Another process in the running container (Cloudflare's `exec`). */
  exec(
    cmd: readonly string[],
    options?: ContainerExecOptions,
  ): Promise<ContainerExecProcess>;
  /** The running container's image and labels; `null` when none runs. */
  inspect(): Promise<{ image: string; labels: Record<string, string> } | null>;
  snapshotDirectory(...args: unknown[]): Promise<never>;
  snapshotContainer(...args: unknown[]): Promise<never>;
  /**
   * Requests the container makes to `addr` (a hostname, `*.glob`, an
   * address, `address:port` or a CIDR) go to `binding` instead, as on
   * Cloudflare. Until the container stops; registering `addr` again
   * replaces its `Fetcher`. A `Fetcher` the node can name again (a
   * loopback export or a service binding, in a Worker) still answers after
   * the cell's eviction; any other object answers while this activation
   * lasts.
   */
  interceptOutboundHttp(addr: string, binding: OutboundFetcher): Promise<void>;
  /** HTTPS to a hostname or glob (port 443 unless `addr` names one); the container must trust the node's CA. */
  interceptOutboundHttps(addr: string, binding: OutboundFetcher): Promise<void>;
  /** Every HTTP request on port 80, whatever its destination. */
  interceptAllOutboundHttp(binding: OutboundFetcher): Promise<void>;
  interceptOutboundTcp(...args: unknown[]): Promise<never>;
  /** The node's pack cache, for a type that declares `packs` (Cell's own surface). */
  readonly packs: ContainerPacks;
};

/**
 * Content-addressed files (git packs) the node keeps for the containers
 * of a type that declares `packs`: linked into this container's mount,
 * read-only, and taken from its outbox. The container never names one
 * itself, and sees only what its cell attached.
 */
export type ContainerPacks = {
  /**
   * Links each file (by its sha256) into the mount at `name` (a relative
   * path), fetching what the node lacks from the fleet's storage for this
   * environment and checking its hash. Answers how many came from where.
   */
  attach(
    files: readonly {
      sha256: string;
      name: string;
      /** Where it is in the pack storage when the node lacks it (the sha256 without one). */
      key?: string;
    }[],
    options?: {
      /**
       * The object store the packs live in: one this cell's namespace
       * grants (`objectStore()`), keys as given. Without one, the fleet's
       * bucket under this environment's pack prefix.
       */
      store?: string;
    },
  ): Promise<{
    cached: number;
    downloaded: number;
    files: {
      name: string;
      sha256: string;
      from: 'cache' | 'storage';
      bytes: number;
    }[];
  }>;
  /** Removes names from the mount. */
  detach(names: readonly string[]): Promise<void>;
  /**
   * Takes the file the container wrote at `<outbox>/<name>` into the
   * node's cache, checked against `sha256` when given, and uploads it to
   * `key` in this environment's pack storage (the sha256 without one)
   * unless `upload` is false; it answers once the upload is durable.
   * Called again with the same `sha256` after the file left the outbox,
   * it answers the same (a retry). `attach` can then link it.
   */
  adopt(
    name: string,
    options?: {
      sha256?: string;
      key?: string;
      upload?: boolean;
      /** As `attach`'s: the object store to upload to. */
      store?: string;
    },
  ): Promise<{ sha256: string; size: number }>;
};

/** Cloudflare's `ContainerExecOptions`. */
export type ContainerExecOptions = {
  stdin?: ReadableStream<Uint8Array> | 'pipe';
  stdout?: 'pipe' | 'ignore';
  stderr?: 'pipe' | 'ignore' | 'combined';
  cwd?: string;
  /** Only these and the container's `PATH`: nothing else is inherited. */
  env?: Record<string, string>;
  user?: string;
  signal?: AbortSignal;
  pty?: boolean | { cols?: number; rows?: number };
};

/** Cloudflare's `ExecOutput`. */
export type ContainerExecOutput = {
  stdout: ArrayBuffer;
  stderr: ArrayBuffer;
  exitCode: number;
};

/** Cloudflare's `ExecProcess`. */
export type ContainerExecProcess = {
  readonly stdin: WritableStream<Uint8Array> | undefined;
  readonly stdout: ReadableStream<Uint8Array> | undefined;
  readonly stderr: ReadableStream<Uint8Array> | undefined;
  readonly pid: number;
  readonly isPty: boolean;
  readonly exitCode: Promise<number>;
  output(): Promise<ContainerExecOutput>;
  kill(signal?: number): void;
  resize(cols: number, rows: number): void;
};

/** What an outbound intercept hands the container's requests to. */
export type OutboundFetcher = {
  fetch(request: Request): Response | Promise<Response>;
};

// ---- cells -------------------------------------------------------------------

/** A cell's methods: what its factory returns. */
export type Methods = Record<string, (...args: never[]) => unknown>;

/**
 * Lifecycle handlers the runtime calls; not RPC methods: a handle has no
 * such member, and the host refuses a call naming one.
 */
export type Lifecycle = {
  /** Every due alarm, one call each. A throw schedules that alarm's retry. */
  alarm?(info: AlarmInfo): unknown;
  /** Once per release for each key in `onDeploy.keys` (at least once; idempotent work only). */
  onDeploy?(info: DeployInfo): unknown;
  /**
   * A frame from a client's WebSocket this cell accepted (its handle, as
   * the app process that holds it named it). The cell need not have been
   * running: the frame starts it.
   */
  webSocketMessage?(socket: string, frame: SocketFrame): unknown;
  /** The client's WebSocket closed. */
  webSocketClose?(
    socket: string,
    code: number,
    reason: string,
    wasClean: boolean,
  ): unknown;
};
export const LIFECYCLE_METHODS = [
  'alarm',
  'onDeploy',
  'webSocketMessage',
  'webSocketClose',
] as const;

/** A frame on a client's WebSocket: text, binary (base64 in `data`), or a close (its code, the reason in `data`). */
export type SocketFrame = {
  kind: 'text' | 'binary' | 'close';
  data: string;
  code?: number;
};
type LifecycleName = (typeof LIFECYCLE_METHODS)[number];

/** A handle's methods: every call goes through the host and is async. */
export type Handle<M extends Methods> = {
  [K in Exclude<keyof M, LifecycleName>]: (
    ...args: Parameters<M[K]>
  ) => Promise<Awaited<ReturnType<M[K]>>>;
} & {
  /** The same calls answering a result instead of throwing: the runtime's errors are in the signature. */
  readonly $try: {
    [K in Exclude<keyof M, LifecycleName>]: (
      ...args: Parameters<M[K]>
    ) => Promise<CallResult<Awaited<ReturnType<M[K]>>>>;
  };
};

export type CellOptions = {
  id: string;
  /** The namespace whose policy governs this cell (default: the deployment's default namespace). */
  namespace?: Namespace;
  /** Keys of this cell the runtime calls `onDeploy` on when a release lands. */
  onDeploy?: { keys: readonly string[] };
  /**
   * Methods fewer callers may use than the namespace lets call the cell:
   * each with who may. `ingress` is the node's internal route, the
   * operator's way in (`cell queue purge`), so `{ purge: ['ingress'] }`
   * keeps a method from the app and from every deployment the namespace
   * admits.
   */
  restricted?: Readonly<Record<string, readonly Caller[]>>;
  /** The cell's storage: its version, migrations and housekeeping (`storage.ts`). */
  storage?: Storage;
  /** The container each cell of this type may run (`ctx.container`). */
  container?: ContainerOptions;
  /**
   * sqlite-vec on this type's connection: `vec0` virtual tables (KNN with
   * `embedding MATCH ? AND k = ?`), `vec_each` and the `vec_*` functions.
   * Pinned at 0.1.9, which is pre-1.0. Cell only: Cloudflare's Durable
   * Objects cannot load it. A type that turns it off while its cells hold
   * `vec0` tables can no longer read them (docs/environments.md, "Vector
   * search").
   */
  sqliteVec?: boolean;
};

export type CellDefinition<M extends Methods> = {
  readonly id: string;
  readonly options: CellOptions;
  /**
   * Builds the cell's methods. It may return a promise (the start hook): no
   * call is delivered until it settles.
   */
  readonly factory: (
    ctx: CellContext,
  ) => (M & Lifecycle) | Promise<M & Lifecycle>;
  get(key: string): Handle<M>;
};

/** What the process entry installs: how a handle reaches the host. */
export type CellRuntime = {
  call(
    target: CellRef,
    method: string,
    args: unknown[],
    options?: CallOptions,
  ): Promise<unknown>;
  /** Spike 11: a call to another deployment's cell (`service()`). */
  serviceCall?(
    service: string,
    target: CellRef,
    method: string,
    args: unknown[],
    options?: CallOptions,
  ): Promise<unknown>;
  /** Spike 11: a request to another deployment's app process (`service().fetch`). */
  serviceFetch?(service: string, request: Request): Promise<Response>;
  /** A request to something the node itself provides (`images`). */
  nodeFetch?(service: string, request: Request): Promise<Response>;
  /** Spike 11: connection options for a declared database (`database().options()`). */
  databaseOptions?(name: string): DatabaseOptions;
  /** Spike 11: a declared object store's endpoint and credentials, as its namespace grants them. */
  objectStoreSettings?(name: string): ResolvedObjectStore;
  /** The app process only: its env (`appEnv()`). */
  appEnv?(): Readonly<Record<string, unknown>>;
  /** A cell: a frame for a client's WebSocket (an output the gate releases, in order). */
  socketSend?(socket: string, frame: SocketFrame): void;
  /** The app process: what names it as a holder of client WebSockets, the frames cells send them, and how many it holds. */
  socketHolder?(): string | undefined;
  onSocketFrame?(handler: (socket: string, frame: SocketFrame) => void): void;
  socketCount?(open: number): void;
};

export type CallOptions = { deadlineMs?: number };

const RUNTIME = Symbol.for('inkibra-cell.runtime');
const REGISTRY = Symbol.for('inkibra-cell.registry');
const RESOURCES = Symbol.for('inkibra-cell.resources');

type Globals = {
  [RUNTIME]?: CellRuntime;
  [REGISTRY]?: Map<string, CellDefinition<Methods>>;
  [RESOURCES]?: Resources;
};
const globals = globalThis as Globals;

export function installRuntime(runtime: CellRuntime): void {
  globals[RUNTIME] = runtime;
}

function runtime(): CellRuntime {
  const installed = globals[RUNTIME];
  if (installed === undefined)
    throw new CapabilityError('no cell runtime is installed in this process');
  return installed;
}

/** A request to something the node itself provides: it stays on the node. */
export function nodeFetch(
  service: string,
  request: Request,
): Promise<Response> {
  const fetch = runtime().nodeFetch;
  if (fetch === undefined)
    throw new CapabilityError(
      `${service}: this process cannot reach the node's services`,
    );
  return fetch(service, request);
}

/** The caller an app process sees on a request from one of its own deployment's cells. */
export const SELF_CALLER = 'self';
export const CALLER_HEADER = 'x-cell-caller';
/** On a request from a service or a cell: the URL the caller named (the node sets it, and removes it from anything outside). */
export const URL_HEADER = 'x-cell-url';

/** A cell's request to its own deployment's app process, in its environment. An output: it waits at the gate. */
export function appFetch(request: Request): Promise<Response> {
  const fetch = runtime().serviceFetch;
  if (fetch === undefined)
    throw new CapabilityError('this process cannot reach its app');
  return fetch('$app', request);
}

/** A call through the installed runtime (the shim's host channel, or an app process's). */
export function runtimeCall(
  target: CellRef,
  method: string,
  args: unknown[],
  options?: CallOptions,
): Promise<unknown> {
  return runtime().call(target, method, args, options);
}

export function registry(): Map<string, CellDefinition<Methods>> {
  globals[REGISTRY] ??= new Map();
  return globals[REGISTRY];
}

/** A typed handle over any transport that sends `(method, args)` to one cell. */
export function handleOver<M extends Methods>(
  send: (method: string, args: unknown[]) => Promise<unknown>,
): Handle<M> {
  const attempt = new Proxy(
    {},
    {
      get: (_target, method) => {
        if (typeof method !== 'string' || method === 'then') return undefined;
        return async (...args: unknown[]): Promise<CallResult<unknown>> => {
          try {
            return { ok: true, value: await send(method, args) };
          } catch (error) {
            return { ok: false, error: asCallError(error) };
          }
        };
      },
    },
  );
  return new Proxy({} as Handle<M>, {
    get: (_target, method) => {
      if (method === '$try') return attempt;
      if (typeof method !== 'string' || method === 'then') return undefined;
      if ((LIFECYCLE_METHODS as readonly string[]).includes(method))
        return undefined;
      return (...args: unknown[]) => send(method, args);
    },
  });
}

export function cell<M extends Methods>(
  factory: (ctx: CellContext) => (M & Lifecycle) | Promise<M & Lifecycle>,
  options: CellOptions,
): CellDefinition<M> {
  const definition: CellDefinition<M> = {
    id: options.id,
    options,
    factory,
    get(key) {
      return handleOver<M>((method, args) =>
        runtime().call({ cell: options.id, key }, method, args),
      );
    },
  };
  registry().set(options.id, definition as unknown as CellDefinition<Methods>);
  return definition;
}

// ---- policy and resources (compiled into the release manifest) ---------------

/**
 * The environment a release is resolved for (`production`, `staging`,
 * `preview`, `development`, ...) and its **deploy-time** variables: what
 * `bunx cell deploy --env <name>` was given (the environment's `envs/`
 * files, sops-decrypted, as `scripts/env-run.sh` provides them). Namespace
 * policy is resolved from these when the manifest is built, because the host
 * enforces it; the manifest records the resolved values. Runtime
 * configuration and secrets for application code are separate (`env`,
 * `secret()`).
 */
export type Environment = {
  readonly name: string;
  readonly vars: Readonly<Record<string, string | undefined>>;
};

/** A validator's answer (Typia's `IValidation` has this shape). */
export type Validation<T> =
  { success: true; data: T } | { success: false; errors: readonly unknown[] };

/** Who may call a namespace's cells. */
export type Caller =
  /** The deployment's app process (its `Bun.serve()` handlers, queue and cron bodies). */
  | 'app'
  /** The node's internal `/do/` route (operators and test harnesses). */
  | 'ingress'
  /** Cells of a namespace of this deployment. */
  | `namespace:${string}`
  /** Another deployment's cells and app, through `service()`. */
  | `deployment:${string}`
  | '*';

export type NamespacePolicy = {
  /**
   * Where the namespace's cells may send outbound requests and open sockets:
   * host patterns (`api.openai.com`, `*.example.com`, `127.0.0.1:9000`), or
   * `none`. Default `any` (no namespace declared: spikes 2-10).
   */
  outbound?: 'any' | 'none' | { hosts: readonly string[] };
  /** Default: `app`, `ingress` and every namespace of this deployment. */
  callers?: readonly Caller[];
  /** The services (`service()` names) its cells may call. Default: none. */
  services?: readonly string[];
  /** The databases (`database()` names) its cells may connect to. Default: none. */
  databases?: readonly string[];
  /** The object stores (`objectStore()` names) its cells may use. Default: none. */
  objectStores?: readonly string[];
  /**
   * The secrets its cells are given as values, in `ctx.env` under their
   * names (a secret the environment has not set is absent). Default: none.
   * A cell gets the values current when it starts.
   */
  secrets?: readonly string[];
  /**
   * What a release does to these cells' open outbound WebSockets. `close`
   * (the default): a cell moves to the new release at once, and its
   * sockets end. `hold`: a cell with one open stays on its release until
   * it closes, at most `holdMs` (15 minutes when absent), then moves.
   */
  sockets?: { onRelease: 'close' | 'hold'; holdMs?: number };
  /** The sharing policy's per-cell knobs for these cells (spike 10; the host's defaults otherwise). */
  limits?: {
    /** Calls in flight to one cell before more are refused (`OVERLOADED`). */
    inFlight?: number;
    /** Cores over 5 s before a cell is throttled. */
    cpu?: number;
    /** The share of each second a throttled cell keeps. */
    cpuThrottle?: number;
    /** Seconds at its cap before a throttled cell is fenced. */
    cpuEvictS?: number;
    /** Cells of this namespace one executor process holds. */
    cellsPerProcess?: number;
    /** The memory budget of a process holding this namespace's cells: it takes no more cells past three quarters of it and is killed past all of it (spike 12). */
    memoryMiB?: number;
    /** The most MiB each cell's database may grow to; a write past it fails `SQLITE_FULL` (spike 13). */
    storageMiB?: number;
  };
};

export type Namespace = {
  readonly kind: 'namespace';
  readonly name: string;
  resolve(environment: Environment): NamespacePolicy;
};

/**
 * A typed configuration module, resolved at deploy. Either from the
 * deploy-time environment's variables through a validator (the way
 * recordless.web's `config.ts` reads its environment; in inKibra's layer a
 * Typia validator from a `.schemas.ts` file), or one value per environment
 * name. Policies and resources take configuration from these, so
 * environments differ without code changes. A value that fails validation
 * fails the deploy.
 */
export type Config<T> = {
  readonly kind: 'config';
  readonly name: string;
  resolve(environment: Environment): T;
};

export class ConfigError extends Error {
  constructor(
    readonly config: string,
    readonly errors: readonly unknown[],
  ) {
    super(
      `config ${config}: the deploy-time environment does not validate: ${JSON.stringify(errors).slice(0, 500)}`,
    );
    this.name = 'ConfigError';
  }
}

type FromEnvironment<T> = {
  readonly fromEnvironment: (
    vars: Environment['vars'],
    environment: Environment,
  ) => Validation<T>;
};
const isFromEnvironment = <T>(
  source: FromEnvironment<T> | object,
): source is FromEnvironment<T> =>
  'fromEnvironment' in source &&
  typeof (source as { fromEnvironment?: unknown }).fromEnvironment ===
    'function';

export function config<T>(name: string, source: FromEnvironment<T>): Config<T>;
export function config<T>(
  name: string,
  source: { readonly default: T } & Readonly<Record<string, T>>,
): Config<T>;
export function config<T>(
  name: string,
  source:
    | FromEnvironment<T>
    | ({ readonly default: T } & Readonly<Record<string, T>>),
): Config<T> {
  const value: Config<T> = {
    kind: 'config',
    name,
    resolve: (environment) => {
      if (isFromEnvironment(source)) {
        const parsed = source.fromEnvironment(environment.vars, environment);
        if (!parsed.success) throw new ConfigError(name, parsed.errors);
        return parsed.data;
      }
      const byEnvironment = source as { readonly default: T } & Readonly<
        Record<string, T>
      >;
      return byEnvironment[environment.name] ?? byEnvironment.default;
    },
  };
  resources().configs.set(name, value as Config<unknown>);
  return value;
}

/**
 * A secret's reference. The value never appears in the manifest or in a
 * cell's `env`: the host resolves it from its protected store (and keeps
 * database credentials to itself).
 */
export type SecretRef = { readonly kind: 'secret'; readonly name: string };
export function secret(name: string): SecretRef {
  return { kind: 'secret', name };
}

export function namespace(
  name: string,
  policy: NamespacePolicy | ((environment: Environment) => NamespacePolicy),
): Namespace {
  const value: Namespace = {
    kind: 'namespace',
    name,
    resolve: (environment) =>
      typeof policy === 'function' ? policy(environment) : policy,
  };
  resources().namespaces.set(name, value);
  return value;
}

/** Another deployment, called through the host: routing, policy, gating, deadlines, cycles, caller identity. */
export type Service = {
  readonly kind: 'service';
  readonly name: string;
  readonly deployment: string;
  /** A call to one of the other deployment's cells. */
  call(
    target: CellRef,
    method: string,
    args: unknown[],
    options?: CallOptions,
  ): Promise<unknown>;
  /** A typed handle to one of its cells. */
  cell<M extends Methods>(id: string): { get(key: string): Handle<M> };
  /** A request to its app process (`Bun.serve()`); the caller's identity travels with it. */
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
};

/**
 * `answer`, unless `signal` aborts first: then the caller's `fetch` rejects
 * with the signal's reason, as `fetch` does (a workflow delivery's timeout
 * ends its wait). The other side is not told; what it answers later is
 * dropped.
 */
function untilAborted(
  signal: AbortSignal,
  answer: Promise<Response>,
): Promise<Response> {
  if (signal.aborted) {
    answer.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<Response>((resolve, reject) => {
    const abort = () => {
      answer.catch(() => undefined);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    answer.then(
      (response) => {
        signal.removeEventListener('abort', abort);
        resolve(response);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

export function service(
  name: string,
  options: { deployment: string },
): Service {
  const value: Service = {
    kind: 'service',
    name,
    deployment: options.deployment,
    call: (target, method, args, callOptions) => {
      const serviceCall = runtime().serviceCall;
      if (serviceCall === undefined)
        throw new CapabilityError(`${name}: this process cannot call services`);
      return serviceCall(name, target, method, args, callOptions);
    },
    cell: <M extends Methods>(id: string) => ({
      get: (key: string) =>
        handleOver<M>((method, args) =>
          value.call({ cell: id, key }, method, args),
        ),
    }),
    fetch: (input, init) => {
      const serviceFetch = runtime().serviceFetch;
      if (serviceFetch === undefined)
        throw new CapabilityError(`${name}: this process cannot call services`);
      // A request is passed as it is: Bun's `new Request(request)` drops
      // the content type of one whose body is form data (its boundary),
      // and the other side could no longer read the form.
      const request =
        input instanceof Request && init === undefined
          ? input
          : new Request(input, init);
      return untilAborted(request.signal, serviceFetch(name, request));
    },
  };
  resources().services.set(name, value);
  return value;
}

/** Bun's SQL options for a host-pooled database: a local socket the host proxies, pools and gates. */
export type DatabaseOptions = {
  adapter: 'postgres';
  /** The host's local socket for this cell's process. */
  path: string;
  /** Identifies the cell to the host; the host authenticates to the database itself. */
  username: string;
  password: string;
  database: string;
  /** Unnamed statements: the host pools server connections per transaction. */
  prepare: false;
};

export type Database = {
  readonly kind: 'database';
  readonly name: string;
  readonly adapter: 'postgres';
  readonly url: SecretRef | Config<string>;
  /** Server connections each node keeps for it, per environment (8). */
  readonly pool?: number;
  /** Connection options for any Bun-native driver (`new SQL(db.options())`), inside a cell. */
  options(): DatabaseOptions;
};

export function database(
  name: string,
  options: {
    adapter: 'postgres';
    url: SecretRef | Config<string>;
    pool?: number;
  },
): Database {
  const value: Database = {
    kind: 'database',
    name,
    adapter: options.adapter,
    url: options.url,
    ...(options.pool === undefined ? {} : { pool: options.pool }),
    options: () => {
      const databaseOptions = runtime().databaseOptions;
      if (databaseOptions === undefined)
        throw new CapabilityError(
          `${name}: no database runtime in this process`,
        );
      return databaseOptions(name);
    },
  };
  resources().databases.set(name, value);
  return value;
}

/** An S3-compatible bucket, reached through the mediated `fetch` (so every mutation is gated). */
export type ObjectStore = {
  readonly kind: 'object-store';
  readonly name: string;
  readonly settings: ObjectStoreSettings;
  /** The bucket, inside a cell whose namespace grants it. */
  client(): ObjectStoreClient;
  /** Its endpoint, bucket and credentials as this process was given them (for a client of its own: Bun's S3). */
  resolved(): ResolvedObjectStore;
};
/**
 * A bucket the node keeps for the environment (design:
 * object-stores-on-the-node): an S3-compatible one (`endpoint` its URL,
 * with an access key), or, with `endpoint: 'gs://'`, a Cloud Storage bucket
 * the node reaches with its own identity (no keys). Its credentials stay on
 * the node: cells and the app use it through the node (`client()`, the R2
 * binding). `exposeCredentials` also gives them to the processes granted
 * it, for code that signs for itself (`resolved()`, the `s3` binding).
 */
export type ObjectStoreSettings = {
  endpoint: string | Config<string>;
  bucket: string | Config<string>;
  region?: string;
  accessKeyId?: SecretRef | Config<string>;
  secretAccessKey?: SecretRef | Config<string>;
  /** The keys also reach the processes granted the store. Off by default. */
  exposeCredentials?: boolean;
};
export function objectStore(
  name: string,
  settings: ObjectStoreSettings,
): ObjectStore {
  const value: ObjectStore = {
    kind: 'object-store',
    name,
    settings,
    client: () => nodeObjectStoreClient(name, nodeFetch),
    resolved: () => {
      const resolve = runtime().objectStoreSettings;
      if (resolve === undefined)
        throw new CapabilityError(
          `${name}: no object store runtime in this process`,
        );
      return resolve(name);
    },
  };
  resources().objectStores.set(name, value);
  return value;
}

// ---- live values: flags and settings (no release) ------------------------------

/**
 * What the host holds for the environment and pushes to every process: the
 * live values' version, each flag's state and each setting's value. Changed
 * with `bunx cell flags|settings set`; never secrets.
 */
export type LiveValues = {
  readonly version: number;
  readonly flags: Readonly<Record<string, FlagState>>;
  readonly settings: Readonly<Record<string, SettingState>>;
};
export type FlagState = {
  /** Share of subjects (cells, tenants) with the flag on, 0-100, by a consistent hash. */
  readonly rollout?: number;
  /** Subjects always on. */
  readonly targets?: readonly string[];
  /** The kill switch: off for everyone, whatever else is set. */
  readonly killed?: boolean;
};
export type SettingState = {
  /** The value for everyone outside a rollout. */
  readonly value?: unknown;
  /** A new value for a share of subjects, by the same consistent hash as flags. */
  readonly rollout?: { readonly percent: number; readonly value: unknown };
};

const LIVE = Symbol.for('inkibra-cell.live');
const liveGlobals = globalThis as { [LIVE]?: LiveValues };

/** The runtime installs the host's live values here (and replaces them on every change). */
export function installLiveValues(values: LiveValues): void {
  liveGlobals[LIVE] = values;
}
export function liveValues(): LiveValues {
  return liveGlobals[LIVE] ?? { version: 0, flags: {}, settings: {} };
}

/** A subject's place in a rollout: 0 <= bucket < 100, the same for a name and subject everywhere. */
export function rolloutBucket(name: string, subject: string): number {
  return (
    Number(
      BigInt.asUintN(64, BigInt(Bun.hash(`${name}\u0000${subject}`))) % 10000n,
    ) / 100
  );
}

/** What one evaluation saw: record it where a decision must replay (a workflow step's result). */
export type FlagEvaluation = {
  readonly flag: string;
  readonly enabled: boolean;
  readonly version: number;
  readonly reason:
    'default' | 'killed' | 'target' | 'rollout' | 'outside-rollout';
};

export type Flag = {
  readonly kind: 'flag';
  readonly name: string;
  readonly default: boolean;
  /** Whether the flag is on for `subject` (a cell id, a tenant) now. */
  enabled(subject: string): boolean;
  evaluate(subject: string): FlagEvaluation;
};

export function flag(name: string, options: { default: boolean }): Flag {
  const evaluate = (subject: string): FlagEvaluation => {
    const live = liveValues();
    const state = live.flags[name];
    const answer = (
      enabled: boolean,
      reason: FlagEvaluation['reason'],
    ): FlagEvaluation => ({
      flag: name,
      enabled,
      version: live.version,
      reason,
    });
    if (state === undefined) return answer(options.default, 'default');
    if (state.killed === true) return answer(false, 'killed');
    if (state.targets?.includes(subject) === true)
      return answer(true, 'target');
    if (state.rollout === undefined) return answer(options.default, 'default');
    return rolloutBucket(name, subject) < state.rollout
      ? answer(true, 'rollout')
      : answer(false, 'outside-rollout');
  };
  const value: Flag = {
    kind: 'flag',
    name,
    default: options.default,
    evaluate,
    enabled: (subject) => evaluate(subject).enabled,
  };
  resources().flags.set(name, value);
  return value;
}

export type SettingEvaluation<T> = {
  readonly setting: string;
  readonly value: T;
  readonly version: number;
  readonly source: 'default' | 'value' | 'rollout' | 'invalid-live-value';
};

/**
 * A setting's JSON Schema, as `typia.json.schema<T, '3.1'>()` emits it (in
 * the application's `.schemas.ts`, beside the validator for the same `T`):
 * the root schema and the components its `$ref`s name.
 */
export type SettingSchema = {
  readonly version?: string;
  readonly schema: object;
  readonly components?: object;
};

/**
 * A typed runtime setting: its schema and default live in code; its value
 * changes at runtime (`bunx cell settings set`). The CLI validates a new
 * value against the JSON Schema compiled into the release's manifest (it
 * never runs release code); a cell validates it again on read with the
 * Typia validator for the same type. Percentage rollout as for flags. Never
 * a secret.
 */
export type Setting<T> = {
  readonly kind: 'setting';
  readonly name: string;
  readonly default: T;
  readonly validate: (input: unknown) => Validation<T>;
  readonly schema: SettingSchema;
  /** The value now, for `subject` when a rollout is running. */
  get(subject?: string): T;
  evaluate(subject?: string): SettingEvaluation<T>;
};

export function setting<T>(
  name: string,
  options: {
    validate: (input: unknown) => Validation<T>;
    schema: SettingSchema;
    default: T;
  },
): Setting<T> {
  const evaluate = (subject?: string): SettingEvaluation<T> => {
    const live = liveValues();
    const state = live.settings[name];
    const answer = (
      value: T,
      source: SettingEvaluation<T>['source'],
    ): SettingEvaluation<T> => ({
      setting: name,
      value,
      version: live.version,
      source,
    });
    if (state === undefined) return answer(options.default, 'default');
    const pick = (raw: unknown, source: 'value' | 'rollout') => {
      const checked = options.validate(raw);
      return checked.success
        ? answer(checked.data, source)
        : answer(options.default, 'invalid-live-value');
    };
    if (
      state.rollout !== undefined &&
      subject !== undefined &&
      rolloutBucket(name, subject) < state.rollout.percent
    )
      return pick(state.rollout.value, 'rollout');
    if (state.value === undefined) return answer(options.default, 'default');
    return pick(state.value, 'value');
  };
  const value: Setting<T> = {
    kind: 'setting',
    name,
    default: options.default,
    validate: options.validate,
    schema: options.schema,
    evaluate,
    get: (subject) => evaluate(subject).value,
  };
  resources().settings.set(name, value as Setting<unknown>);
  return value;
}

/** Everything the bundle declared, for the manifest compiler. */
export type Resources = {
  namespaces: Map<string, Namespace>;
  services: Map<string, Service>;
  databases: Map<string, Database>;
  objectStores: Map<string, ObjectStore>;
  configs: Map<string, Config<unknown>>;
  flags: Map<string, Flag>;
  settings: Map<string, Setting<unknown>>;
  /** What `app()` declared, added up. */
  app?: {
    secrets: string[];
    databases: string[];
    objectStores: string[];
    outbound?: 'any' | 'none' | { hosts: string[] };
  };
};

/** What the deployment's app process (its `Bun.serve()` application, or a Worker's handlers) may use. */
export type AppPolicy = {
  /** The secrets it is given as values, in `appEnv()` under their names. */
  secrets?: readonly string[];
  /** The databases (`database()` names) it may connect to. */
  databases?: readonly string[];
  /** The object stores (`objectStore()` names) it may use. */
  objectStores?: readonly string[];
  /**
   * Where its handlers may send requests: host patterns as a namespace's
   * (`api.stripe.com`, `*.example.com`, `10.0.0.5:9000`), `any` or `none`.
   * Without one it sends nowhere: the process has no network, and the
   * node carries its requests to these hosts only. A private address is
   * reached only by naming the host itself, never under `any` or a
   * wildcard, and a cloud's metadata server never.
   */
  outbound?: NamespacePolicy['outbound'];
};

/**
 * Declares what the app process is given. Several declarations add up.
 * Without one it has the deployment's configuration and nothing else.
 */
export function app(policy: AppPolicy): void {
  const declared = resources();
  declared.app = {
    secrets: [
      ...new Set([...(declared.app?.secrets ?? []), ...(policy.secrets ?? [])]),
    ],
    databases: [
      ...new Set([
        ...(declared.app?.databases ?? []),
        ...(policy.databases ?? []),
      ]),
    ],
    objectStores: [
      ...new Set([
        ...(declared.app?.objectStores ?? []),
        ...(policy.objectStores ?? []),
      ]),
    ],
    ...outboundOf(declared.app?.outbound, policy.outbound),
  };
}

/** Two declarations of where the app may send, added up: `any` covers all, hosts join, `none` adds nothing. */
function outboundOf(
  before: 'any' | 'none' | { hosts: string[] } | undefined,
  added: NamespacePolicy['outbound'],
): { outbound?: 'any' | 'none' | { hosts: string[] } } {
  if (added === undefined)
    return before === undefined ? {} : { outbound: before };
  if (before === 'any' || added === 'any') return { outbound: 'any' };
  const hosts = [
    ...(typeof before === 'object' ? before.hosts : []),
    ...(typeof added === 'object' ? added.hosts : []),
  ];
  return {
    outbound: hosts.length === 0 ? 'none' : { hosts: [...new Set(hosts)] },
  };
}

/**
 * In the app process: the deployment's configuration for this environment
 * and the secrets `app()` declares, by name. The host sends it before the
 * application is imported and again when the environment's secrets change,
 * so read it where it is used. Outside the app process: `undefined`.
 */
export function appEnv(): Readonly<Record<string, unknown>> | undefined {
  return globals[RUNTIME]?.appEnv?.();
}

/**
 * In a cell: sends a frame on a client's WebSocket the cell accepted. The
 * app process that holds the socket (on whichever node the client reached)
 * writes it, once the cell's writes before it are durable.
 */
export function socketSend(socket: string, frame: SocketFrame): void {
  const send = runtime().socketSend;
  if (send === undefined)
    throw new CapabilityError('only a cell sends on a WebSocket');
  send(socket, frame);
}

/**
 * In the app process: the client WebSockets it holds for cells. `holder`
 * starts each socket's handle (`<holder>|<n>`); `onFrame` receives what
 * cells send; `count` tells the node how many are open, so the environment
 * does not rest while it holds any. `undefined` where sockets cannot be held.
 */
export function appSockets():
  | {
      holder: string;
      onFrame(handler: (socket: string, frame: SocketFrame) => void): void;
      count(open: number): void;
    }
  | undefined {
  const installed = globals[RUNTIME];
  const holder = installed?.socketHolder?.();
  if (installed === undefined || holder === undefined) return undefined;
  return {
    holder,
    onFrame: (handler) => installed.onSocketFrame?.(handler),
    count: (open) => installed.socketCount?.(open),
  };
}

const SHUTDOWN = Symbol.for('inkibra-cell.app-shutdown');
const shutdownGlobals = globalThis as {
  [SHUTDOWN]?: (() => Promise<unknown>)[];
};

/** In the app process: work to finish before the process leaves (after it stops taking requests). */
export function onAppShutdown(finish: () => Promise<unknown>): void {
  shutdownGlobals[SHUTDOWN] ??= [];
  shutdownGlobals[SHUTDOWN].push(finish);
}

/** The app process's entry: what `onAppShutdown` registered. */
export function appShutdownWork(): (() => Promise<unknown>)[] {
  return shutdownGlobals[SHUTDOWN] ?? [];
}

export function resources(): Resources {
  globals[RESOURCES] ??= {
    namespaces: new Map(),
    services: new Map(),
    databases: new Map(),
    objectStores: new Map(),
    configs: new Map(),
    flags: new Map(),
    settings: new Map(),
  };
  return globals[RESOURCES];
}

// ---- errors --------------------------------------------------------------------

/** Every error the runtime raises to application code carries a stable code. */
function defineErrors() {
  class CellError extends Error {
    constructor(
      readonly code: ErrorCode,
      message: string,
    ) {
      super(message);
      this.name = 'CellError';
    }
  }
  /** A call would re-enter a cell that is already waiting in the same chain. Nothing ran. */
  class CallCycleError extends CellError {
    constructor(message: string) {
      super('CALL_CYCLE', message);
      this.name = 'CallCycleError';
    }
  }
  /** The chain's deadline passed. The callee may still have run. */
  class DeadlineExceededError extends CellError {
    constructor(message: string) {
      super('DEADLINE_EXCEEDED', message);
      this.name = 'DeadlineExceededError';
    }
  }
  /** The output could not be made durable in time; nothing was sent. */
  class OutputGateError extends CellError {
    constructor(message: string) {
      super('OUTPUT_GATE', message);
      this.name = 'OutputGateError';
    }
  }
  /** The executor lost its authority to act; nothing was sent. */
  class FencedError extends CellError {
    constructor(message: string) {
      super('FENCED', message);
      this.name = 'FencedError';
    }
  }
  /** The path is not available inside a cell, or the namespace's policy refuses it. Nothing was sent. */
  class CapabilityError extends CellError {
    constructor(message: string) {
      super('CAPABILITY', message);
      this.name = 'CapabilityError';
    }
  }
  /** The callee has too many calls in flight; nothing ran. Retry later. */
  class OverloadedError extends CellError {
    constructor(message: string) {
      super('OVERLOADED', message);
      this.name = 'OverloadedError';
    }
  }
  /** The call never reached an owner; nothing ran. Retry. */
  class UnavailableError extends CellError {
    constructor(message: string) {
      super('UNAVAILABLE', message);
      this.name = 'UnavailableError';
    }
  }
  /** The call may or may not have run (a lost reply). Retry only an idempotent call. */
  class UnknownOutcomeError extends CellError {
    constructor(message: string) {
      super('UNKNOWN_OUTCOME', message);
      this.name = 'UnknownOutcomeError';
    }
  }
  return {
    CellError,
    CallCycleError,
    DeadlineExceededError,
    OutputGateError,
    FencedError,
    CapabilityError,
    OverloadedError,
    UnavailableError,
    UnknownOutcomeError,
  };
}

// The runtime (shim or app entry) and the application bundle each carry a
// copy of this module; the classes live on the global object so that
// `instanceof` works across both copies.
const ERRORS = Symbol.for('inkibra-cell.errors.v2');
const errorGlobals = globalThis as {
  [ERRORS]?: ReturnType<typeof defineErrors>;
};
errorGlobals[ERRORS] ??= defineErrors();
const errors = errorGlobals[ERRORS];

export const {
  CellError,
  CallCycleError,
  DeadlineExceededError,
  OutputGateError,
  FencedError,
  CapabilityError,
  OverloadedError,
  UnavailableError,
  UnknownOutcomeError,
} = errors;
export type CellError = InstanceType<typeof errors.CellError>;
export type CallCycleError = InstanceType<typeof errors.CallCycleError>;
export type DeadlineExceededError = InstanceType<
  typeof errors.DeadlineExceededError
>;
export type OutputGateError = InstanceType<typeof errors.OutputGateError>;
export type FencedError = InstanceType<typeof errors.FencedError>;
export type CapabilityError = InstanceType<typeof errors.CapabilityError>;
export type OverloadedError = InstanceType<typeof errors.OverloadedError>;
export type UnavailableError = InstanceType<typeof errors.UnavailableError>;
export type UnknownOutcomeError = InstanceType<
  typeof errors.UnknownOutcomeError
>;

/** The callee's own throw, as the caller sees it (`name: message`). */
export type ApplicationError = CellError & { readonly code: 'APPLICATION' };

/** Every way a call can fail, as `$try` answers it. */
export type CallError =
  | CallCycleError
  | DeadlineExceededError
  | OutputGateError
  | FencedError
  | CapabilityError
  | OverloadedError
  | UnavailableError
  | UnknownOutcomeError
  | ApplicationError
  | CellError;

export type CallResult<T> =
  { ok: true; value: T } | { ok: false; error: CallError };

function asCallError(error: unknown): CallError {
  if (error instanceof CellError) return error;
  return new CellError(
    'APPLICATION',
    error instanceof Error ? `${error.name}: ${error.message}` : String(error),
  );
}

export function fromWire(error: WireError): CellError {
  switch (error.code) {
    case 'CALL_CYCLE':
      return new CallCycleError(error.message);
    case 'DEADLINE_EXCEEDED':
      return new DeadlineExceededError(error.message);
    case 'OUTPUT_GATE':
      return new OutputGateError(error.message);
    case 'FENCED':
      return new FencedError(error.message);
    case 'CAPABILITY':
      return new CapabilityError(error.message);
    case 'OVERLOADED':
      return new OverloadedError(error.message);
    case 'UNAVAILABLE':
    case 'NOT_OWNER':
      return new UnavailableError(error.message);
    case 'UNKNOWN_OUTCOME':
      return new UnknownOutcomeError(error.message);
    default:
      return new CellError(error.code, error.message);
  }
}

export function toWire(error: unknown): WireError {
  if (error instanceof CellError)
    return { code: error.code, message: error.message };
  return {
    code: 'APPLICATION',
    message:
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error),
  };
}
