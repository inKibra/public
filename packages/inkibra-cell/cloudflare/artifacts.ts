// Cloudflare Artifacts on a fleet (docs/artifacts.md). The repositories of
// a deployment's namespaces are cells of it (`artifacts-repo`, one per
// repository, keyed `<namespace>:<lowercased name>`), each with a container
// running real git; each namespace has an index cell (`artifacts-index`).
// The binding (`env.ARTIFACTS`) is ../artifacts's client over cell calls,
// and the deployment's app process answers the git remote,
// `<origin>/git/<namespace>/<repo>.git`, by sending each request to its
// repository's cell.
//
//   { "$binding": "artifacts", "namespace": "default", "origin": "https://artifacts.example.dev",
//     "objectStore": "artifacts", "prefix": "artifacts/", "containerEndpoint": "http://172.17.0.1:9000" }
//   { "$binding": "artifacts", "namespace": "default", "service": "artifacts" }   (another deployment's)

import { ArtifactsError, type Outcome } from '../artifacts/errors';
import { artifactsBinding } from '../artifacts/binding';
import { gitRoute, remoteOf, serveGit } from '../artifacts/git-http';
import { IndexCell, SWEEP_GRACE_MS } from '../artifacts/index-cell';

const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
import { clientPackStore, type PackStore } from '../artifacts/packs';
import {
  type Agent,
  type AttachedPacks,
  type RepoHost,
  RepoCell,
} from '../artifacts/repo';
import {
  type CellContainer,
  type CellOptions,
  CapabilityError,
  nodeFetch,
  resources,
  runtimeCall,
} from '../cell/cell';
import { nodePresign } from '../cell/object-store';
import {
  durableObjectCell,
  durableObjectNamespace,
  objectKey,
} from './workers';

export const ARTIFACTS_REPO_CELL = 'artifacts-repo';
export const ARTIFACTS_INDEX_CELL = 'artifacts-index';

/** What the deployment that hosts a namespace knows of it: from its binding. */
export type ArtifactsSettings = {
  namespace: string;
  /** The git remote's origin: the deployment's hostname (`https://…`). */
  origin: string;
  /** The declared object store the packs live in. */
  objectStore: string;
  /** Object keys start with this (default `artifacts/`). */
  prefix?: string;
  /** The object store's endpoint as the containers reach it, when not the cell's. */
  containerEndpoint?: string;
  /**
   * How long the fleet keeps a cell's versions for restores
   * (`CELLD_LTX_RETENTION_SECS`); unset, forever, and the sweep never
   * deletes a pack any version committed.
   */
  retentionSecs?: number;
  /**
   * How packs reach the repositories' containers: `attached` (default),
   * the node's pack cache: packs linked into the container from the node's
   * cache or streamed from this object store, a push's pack adopted into
   * both; or `presigned`, URLs the cell signs that the container fetches
   * and uploads to itself. `presigned` is kept for a fleet whose nodes
   * predate attach-packs (docs/artifacts.md, "How packs reach the
   * container"). Rows from before attach-packs (no index hash) go by URL
   * either way.
   */
  packs?: 'presigned' | 'attached';
  /**
   * The operator's bound on a repository's size (its live packs), in bytes;
   * a push past it is refused (`artifacts_repository_too_large`). Unset, the
   * default, there is none: Cloudflare documents 1 GB but does not enforce
   * it, and a single customer's monorepo may be larger (docs/artifacts.md,
   * "Differences", row 10).
   */
  maxRepositoryBytes?: number;
  /** Per-push size limit in bytes (default Cloudflare's 64 MiB). */
  maxPushBytes?: number;
};

export type ArtifactsCellOptions = Omit<CellOptions, 'id' | 'container'> & {
  /** The repository container's image: agent/Dockerfile's path (built at deploy) or a built image. */
  image: string;
  instanceType?: string;
};

const repoKey = (namespace: string, name: string) =>
  objectKey(`${namespace}:${name.toLowerCase()}`);
const indexKey = (namespace: string) => objectKey(namespace);

/** A cell call of the hosting deployment, or (with `service`) of another. */
type Caller = (
  target: { cell: string; key: string },
  method: string,
  args: unknown[],
) => Promise<unknown>;

/**
 * How long a call may take: an import, a fork, a compaction or a sweep runs
 * git or object storage for longer than a call's default 10 s.
 */
const LONG_CALL_MS = 15 * 60 * 1000;
const LONG_CALLS = new Set([
  'importRepo',
  'fork',
  'adoptFork',
  'compact',
  'sweep',
  'remove',
]);
const callOptions = (method: string) =>
  LONG_CALLS.has(method) ? { deadlineMs: LONG_CALL_MS } : undefined;

function caller(service: string | undefined): Caller {
  if (service === undefined)
    return (target, method, args) =>
      runtimeCall(target, method, args, callOptions(method));
  return (target, method, args) => {
    const other = resources().services.get(service);
    if (other === undefined)
      throw new CapabilityError(
        `artifacts: no service(${JSON.stringify(service)}) is declared`,
      );
    return other.call(target, method, args, callOptions(method));
  };
}

/** `env.ARTIFACTS` for a namespace: its cells are this deployment's, or `service`'s. */
export function artifactsNamespaceBinding(namespace: string, service?: string) {
  const call = caller(service);
  return artifactsBinding(namespace, {
    repo: (ns, name) => (method, args) =>
      call({ cell: ARTIFACTS_REPO_CELL, key: repoKey(ns, name) }, method, args),
    index: (ns) => (method, args) =>
      call({ cell: ARTIFACTS_INDEX_CELL, key: indexKey(ns) }, method, args),
  });
}

/**
 * The repositories' pack store: the declared object store, through the node
 * (design: object-stores-on-the-node). Its credentials stay on the node,
 * which also signs a presigned URL, at the endpoint the container reaches.
 */
function packStore(settings: ArtifactsSettings): PackStore {
  let store: PackStore | undefined;
  const resolve = () => {
    if (store !== undefined) return store;
    const declared = resources().objectStores.get(settings.objectStore);
    if (declared === undefined)
      throw new Error(
        `artifacts: no objectStore(${JSON.stringify(settings.objectStore)}) is declared`,
      );
    store = clientPackStore(declared.client(), (method, key, ttlS) =>
      nodePresign(
        settings.objectStore,
        nodeFetch,
        method,
        key,
        ttlS,
        settings.containerEndpoint,
      ),
    );
    return store;
  };
  return {
    presign: (method, key, ttl) => resolve().presign(method, key, ttl),
    mark: (key) => resolve().mark(key),
    head: (key) => resolve().head(key),
    delete: (key) => resolve().delete(key),
    list: (prefix) => resolve().list(prefix),
  };
}

const PACK_PATHS = { mount: '/srv/packs', outbox: '/srv/outbox' };

/** The node's pack cache for a repository's container, against its object store. */
function attachedPacks(
  container: CellContainer | undefined,
  store: string,
): AttachedPacks {
  if (container === undefined)
    throw new Error('artifacts: the repository cell has no container');
  return {
    ...PACK_PATHS,
    attach: async (files) => {
      // The node links into a running container's mount: it is started
      // first, as its agent's first request would start it.
      if (!container.running) container.start({ enableInternet: true });
      for (let attempt = 0; ; attempt++) {
        try {
          const report = await container.packs.attach(files, { store });
          return { cached: report.cached, downloaded: report.downloaded };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          if (attempt >= 100 || !/not running|not listening/i.test(message))
            throw error;
          if (!container.running) container.start({ enableInternet: true });
          await Bun.sleep(100);
        }
      }
    },
    adopt: (name, options) =>
      container.packs.adopt(name, { ...options, store }),
  };
}

/** The repository's container as the agent's HTTP: started when first needed, waited for until it listens. */
export function containerAgent(container: CellContainer | undefined): Agent {
  if (container === undefined)
    throw new Error('artifacts: the repository cell has no container');
  return {
    async fetch(path, init) {
      if (!container.running) container.start({ enableInternet: true });
      const port = container.getTcpPort(8080);
      for (let attempt = 0; ; attempt++) {
        try {
          return await port.fetch(`http://agent${path}`, init);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          if (
            attempt >= 300 ||
            !/not listening|not running|connection refused|ECONNREFUSED/i.test(
              message,
            )
          )
            throw error;
          if (!container.running) container.start({ enableInternet: true });
          await Bun.sleep(100);
        }
      }
    },
    async destroy() {
      if (container.running) await container.destroy();
    },
  };
}

type Methods = Record<string, (...args: never[]) => unknown>;

/** Every repository of the namespaces in `settings`: one cell type, its container the git agent. */
/** A repository or index cell's key: they are always addressed by name. */
function cellKey(id: { readonly name: string | undefined }): string {
  if (id.name === undefined)
    throw new Error('artifacts: a repository cell is addressed by name');
  return id.name;
}

export function artifactsRepoCell(
  settings: readonly ArtifactsSettings[],
  options: ArtifactsCellOptions,
) {
  const byNamespace = new Map(settings.map((each) => [each.namespace, each]));
  const call = caller(undefined);
  const { image, instanceType, ...cellOptions } = options;
  return durableObjectCell(
    ARTIFACTS_REPO_CELL,
    (state) => {
      // The cell's key names its namespace; the host is that namespace's.
      const key = cellKey(state.id);
      const namespace = key.slice(0, key.indexOf(':'));
      const own = byNamespace.get(namespace);
      if (own === undefined)
        throw new Error(
          `artifacts: this deployment hosts no namespace ${namespace}`,
        );
      const host: RepoHost = {
        storage: state.storage as unknown as RepoHost['storage'],
        agent: containerAgent(state.container),
        ...(own.packs !== 'presigned'
          ? { attached: attachedPacks(state.container, own.objectStore) }
          : {}),
        waitUntil: (promise) => state.waitUntil(promise),
        ...(own.maxRepositoryBytes === undefined && own.maxPushBytes === undefined
          ? {}
          : {
              limits: {
                ...(own.maxRepositoryBytes === undefined
                  ? {}
                  : { repositoryBytes: own.maxRepositoryBytes }),
                ...(own.maxPushBytes === undefined
                  ? {}
                  : { pushBytes: own.maxPushBytes }),
              },
            }),
        setAlarm: (at) => state.storage.setAlarm(at),
        packs: packStore(own),
        packPrefix: own.prefix ?? 'artifacts/',
        remote: (ns, name) => remoteOf(own.origin, ns, name),
        peers: {
          repo: (ns, name) => ({
            adoptFork: async (args) =>
              (await call(
                { cell: ARTIFACTS_REPO_CELL, key: repoKey(ns, name) },
                'adoptFork',
                [args],
              )) as Outcome<never>,
          }),
          index: (ns) => ({
            register: async (entry) =>
              (await call(
                { cell: ARTIFACTS_INDEX_CELL, key: indexKey(ns) },
                'register',
                [entry],
              )) as Outcome<null>,
            unregister: (name, id) =>
              call(
                { cell: ARTIFACTS_INDEX_CELL, key: indexKey(ns) },
                'unregister',
                [name, id],
              ),
          }),
        },
      };
      const repo = new RepoCell(host);
      return {
        repo,
        fetch: (request: Request) => repo.fetch(request),
        alarm: () => repo.alarm(),
      };
    },
    ({ repo }): Methods => {
      const methods: Methods = {};
      for (const method of [
        'create',
        'open',
        'remove',
        'listing',
        'namedPacks',
        'confirmRegistration',
        'importRepo',
        'fork',
        'adoptFork',
        'info',
        'createToken',
        'listTokens',
        'revokeToken',
        'readBlob',
        'readTree',
        'readCommit',
        'readFile',
        'log',
        'compact',
      ] as const)
        methods[method] = (...args: never[]) =>
          (repo[method] as (...a: never[]) => unknown).apply(repo, args);
      return methods;
    },
    {
      ...cellOptions,
      container: {
        image,
        ...(instanceType === undefined ? {} : { instanceType }),
        // Where the node links packs and takes them from (used by `attached`).
        packs: PACK_PATHS,
      },
    },
  );
}

/** Each namespace's index. */
export function artifactsIndexCell(
  settings: readonly ArtifactsSettings[],
  options: Omit<CellOptions, 'id'> = {},
) {
  const byNamespace = new Map(settings.map((each) => [each.namespace, each]));
  const call = caller(undefined);
  return durableObjectCell(
    ARTIFACTS_INDEX_CELL,
    (state) => {
      const namespace = cellKey(state.id);
      const own = byNamespace.get(namespace);
      if (own === undefined)
        throw new Error(
          `artifacts: this deployment hosts no namespace ${namespace}`,
        );
      const index = new IndexCell({
        storage: state.storage as unknown as RepoHost['storage'],
        packs: packStore(own),
        packPrefix: own.prefix ?? 'artifacts/',
        repo: (ns, name) => ({
          namedPacks: async () =>
            (await call(
              { cell: ARTIFACTS_REPO_CELL, key: repoKey(ns, name) },
              'namedPacks',
              [],
            )) as Outcome<string[]>,
          confirmRegistration: async () =>
            (await call(
              { cell: ARTIFACTS_REPO_CELL, key: repoKey(ns, name) },
              'confirmRegistration',
              [],
            )) as Outcome<boolean>,
        }),
      });
      // The sweep runs once a day, on the index's alarm.
      const sweepAgain = () =>
        state.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
      void state.storage
        .getAlarm()
        .then((at) => (at === null ? sweepAgain() : undefined))
        .catch((error) => console.error('artifacts: arming the sweep:', error));
      return {
        index,
        fetch: async () => new Response('not found', { status: 404 }),
        async alarm() {
          const swept = await index.sweep(
            namespace,
            SWEEP_GRACE_MS,
            own.retentionSecs === undefined ? null : own.retentionSecs * 1000,
          );
          if ('ok' in swept)
            console.log(
              `artifacts: swept ${namespace}: ${swept.value.deleted.length} deleted, ${swept.value.kept} kept`,
            );
          else console.error('artifacts: sweep:', swept);
          await sweepAgain();
        },
      };
    },
    ({ index }): Methods => ({
      register: (...args: never[]) =>
        index.register(
          ...(args as unknown as Parameters<IndexCell['register']>),
        ),
      unregister: (...args: never[]) =>
        index.unregister(
          ...(args as unknown as Parameters<IndexCell['unregister']>),
        ),
      page: (...args: never[]) =>
        index.page(...(args as unknown as Parameters<IndexCell['page']>)),
      sweep: (...args: never[]) =>
        index.sweep(...(args as unknown as Parameters<IndexCell['sweep']>)),
    }),
    options,
  );
}

/** The app process's git route for the namespaces this deployment hosts; undefined for any other request. */
export function artifactsGitRoute(
  namespaces: ReadonlySet<string> | ReadonlyMap<string, { maxPushBytes?: number }>,
) {
  // A push or a clone may run for minutes: git's own timeouts govern it.
  const repos = durableObjectNamespace({
    cell: ARTIFACTS_REPO_CELL,
    prefix: '',
    deadlineMs: LONG_CALL_MS,
  });
  const names = namespaces instanceof Map ? new Set(namespaces.keys()) : namespaces;
  const limitOf = (namespace: string) =>
    namespaces instanceof Map ? namespaces.get(namespace)?.maxPushBytes : undefined;
  return (request: Request): Promise<Response> | undefined => {
    if (names.size === 0) return undefined;
    const route = gitRoute(new URL(request.url), names);
    if (route === null) return undefined;
    const limit = limitOf(route.namespace);
    return serveGit(
      request,
      route,
      (namespace, name) => repos.getByName(`${namespace}:${name}`),
      limit === undefined ? undefined : { maxPushBytes: limit },
    );
  };
}

export { ArtifactsError };
