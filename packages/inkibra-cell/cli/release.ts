// `bunx cell deploy`, `bunx cell rollback` and `bunx cell status`.
//
// A deploy is content-addressed. The bundle is stored once under its
// SHA-256; the release is the bundle plus the manifest compiled for the
// environment from its deploy-time variables. Changing only an environment
// value (a namespace's memory, its outbound hosts) and deploying again
// reuses the stored bundle (nothing is rebuilt or uploaded) and writes a new
// manifest and release record.
//
// **A deploy makes its release the environment's head** with one ledger entry
// (`ledger.ts`): code moves all at once, and behaviour is rolled out by
// flags and settings (`live.ts`). Each node switches its cells to the head a
// few at a time. `rollback` makes the release before it the head again.

import { type AssetOptions, type AssetReference, buildAssets } from './assets';
import { type ContainerImages, resolveContainers } from './containers';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UNVERSIONED } from '../cell/storage';
import { shortestPath } from '../executor/storage-runner';
import { readRoutes } from './environments';
import {
  append,
  appendEntry,
  type CellStorage,
  current,
  type Current,
  entries,
  type EnvState,
  type LedgerEntry,
  saveState,
  who,
} from './ledger';
import { compileManifestIsolated, type Manifest } from './manifest';
import { graphOf, inspectIsolated, type StorageInspection } from './storage';
import {
  type BundleReference,
  keys,
  readJson,
  type Store,
  toJson,
} from './store';

export type ReleaseRecord = {
  release: string;
  deployment: string;
  environment: string;
  bundle: BundleReference;
  /** The release's app (its `Bun.serve()` entry, built), when it has one: each environment runs its own process of it. */
  app?: BundleReference;
  manifest: Manifest;
  /** The release's storage artifact, and the storage version of each cell type that declares one. */
  storage?: { artifact: string; cells: Record<string, string> };
  /** The release's static assets: its index (`assets.ts`), which the nodes serve from. */
  assets?: AssetReference;
  at: string;
  by: string;
};

/** A release's storage does not validate; nothing was written. */
export class StorageProblems extends Error {
  constructor(readonly problems: string[]) {
    super(
      `the release's storage does not validate:\n  ${problems.join('\n  ')}`,
    );
    this.name = 'StorageProblems';
  }
}

export class ReleaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReleaseError';
  }
}

/** Which parts of the manifest differ (a policy-only change names only policy). */
function changedParts(before: Manifest | undefined, after: Manifest): string[] {
  if (before === undefined) return ['everything'];
  const parts: string[] = [];
  for (const key of [
    'cells',
    'namespaces',
    'services',
    'databases',
    'objectStores',
    'config',
    'flags',
    'settings',
  ] as const)
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key]))
      parts.push(key);
  return parts;
}

/**
 * The environment's storage graph after a release, or what stops it.
 * `artifact` is the release's storage artifact (its SHA-256), inspected.
 */
export function storageAfter(
  before: EnvState['storage'],
  manifest: Manifest,
  previous: Manifest | undefined,
  artifact: { sha256: string; inspection: StorageInspection } | null,
): {
  storage: Record<string, CellStorage> | undefined;
  cells: Record<string, string>;
  problems: string[];
} {
  const problems: string[] = [];
  const storage: Record<string, CellStorage> = structuredClone(before ?? {});
  const cells: Record<string, string> = {};
  for (const [type, entry] of Object.entries(manifest.cells)) {
    const known = storage[type];
    if (entry.storage === undefined) {
      if (known !== undefined)
        problems.push(
          `cell ${type} had a storage version (${known.head}) and now declares none: its cells would have no way forward`,
        );
      continue;
    }
    const version = entry.storage;
    cells[type] = version;
    const defined = artifact?.inspection.versions[version];
    if (artifact === null || defined === undefined) {
      problems.push(
        `cell ${type} declares storage ${version}, which the storage module does not define (pass it with --storage)`,
      );
      continue;
    }
    const versions = { ...(known?.versions ?? {}) };
    // Cells of a type that ran before it declared storage are at "unversioned".
    if (known === undefined && previous?.cells[type] !== undefined)
      versions[UNVERSIONED] = { artifact: '', from: [], fingerprint: '' };
    const bound = versions[version];
    if (bound !== undefined && bound.fingerprint !== defined.fingerprint)
      problems.push(
        `storage version ${version} (cell ${type}) already means another schema in this environment: a changed schema needs a new version id`,
      );
    versions[version] = {
      artifact: artifact.sha256,
      from: defined.from,
      fingerprint: defined.fingerprint,
      ...(defined.noRecovery === undefined
        ? {}
        : { noRecovery: defined.noRecovery }),
    };
    const graph = graphOf(versions);
    for (const at of Object.keys(versions)) {
      if (at === version || shortestPath(graph, at, version) !== null) continue;
      problems.push(
        at === UNVERSIONED
          ? `cell ${type} ran before it declared storage: ${version} needs migration({ from: UNVERSIONED, ... }) for the cells that exist`
          : `cells of ${type} may be at ${at}, and nothing leads from it to ${version}: add migration({ from: '${at}', ... }) to ${version}`,
      );
    }
    storage[type] = { head: version, versions };
  }
  return {
    storage: Object.keys(storage).length === 0 ? undefined : storage,
    cells,
    problems,
  };
}

export type DeployResult = {
  release: string;
  /** The release was already the head: nothing was written. */
  unchanged: boolean;
  bundle: { sha256: string; bytes: number; uploaded: boolean };
  changed: string[];
  /** The ledger entry that made it the head (`null` when unchanged). */
  seq: number | null;
  previous: string | null;
  /** The environment after the deploy: the `basis` of the next one. */
  after: Current;
  /** With `nudge`: whether a node took the nudge (`nudgeRelease`). */
  nudged?: boolean;
};

export async function deploy(options: {
  store: Store;
  /** The built bundle (`bun build`'s output). */
  bundle: string;
  deployment: string;
  environment: string;
  /** The deploy-time environment's variables. */
  vars: Readonly<Record<string, string | undefined>>;
  /** The built storage module (`cell/storage.ts`), when a cell declares storage. */
  storage?: string;
  /** The built app (`Bun.serve()` entry), when the deployment has one. */
  app?: string;
  /** The environment's name, on a fleet, where `environment` is its id: configuration resolves by name. */
  name?: string;
  /**
   * The fleet whose routing table names the environment: a deploy to an
   * id it does not have, or has deleted, is refused.
   */
  fleet?: string;
  /**
   * Store the bundles gzipped (`bundles/<sha256>.js.gz`, about a fifth of
   * the bytes to send); the release record says so, and nodes decompress
   * and check the script against its address. Default true; false for a
   * fleet whose nodes predate it.
   */
  compress?: boolean;
  /**
   * The environment as the caller last saw it: the previous deploy's
   * `after`. The deploy builds on it without reading the ledger first, and
   * reads it only when another writer has moved it since (`appendEntry`).
   */
  basis?: Current;
  /** Where to tell the fleet the release landed (`nudgeRelease`): any URL the fleet serves. */
  nudge?: string;
  /** Where the nodes read container images, for a release that declares containers (`containers.ts`). */
  images?: ContainerImages;
  /** The release's static assets (Wrangler's `assets`): a directory the nodes serve. */
  assets?: AssetOptions;
}): Promise<DeployResult> {
  const { store, deployment, environment } = options;
  const bytes = new Uint8Array(readFileSync(options.bundle));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const appBytes =
    options.app === undefined
      ? null
      : new Uint8Array(readFileSync(options.app));
  const app =
    appBytes === null
      ? null
      : {
          sha256: createHash('sha256').update(appBytes).digest('hex'),
          bytes: appBytes.length,
        };
  // What the environment is now and whether the fleet still has it, read
  // while the manifest compiles; validation decides first: a manifest that
  // does not validate stores nothing.
  const reading = Promise.all([
    options.basis ?? current(store, deployment, environment),
    options.fleet === undefined
      ? null
      : readRoutes(store, options.fleet).then((found) => {
          const route = found?.routes.environments.find(
            (e) => e.deployment === deployment && e.id === environment,
          );
          if (route === undefined || route.state === 'deleted')
            throw new ReleaseError(
              `fleet ${options.fleet} has no environment ${deployment}/${environment}${route === undefined ? '' : `: it was ${route.purgedAt === undefined ? 'deleted' : 'purged'}`}; nothing was written`,
            );
          return route;
        }),
  ]);
  // A refusal surfaces once validation has had its say.
  reading.catch(() => {});
  const declared = await compileManifestIsolated({
    bundle: options.bundle,
    deployment,
    environment: options.name ?? environment,
    vars: options.vars,
  });
  // Its containers' images, built or pulled, named by content and saved for the nodes.
  const { manifest: compiled } = await resolveContainers(
    declared,
    options.images,
  );
  const assets =
    options.assets === undefined ? null : buildAssets(options.assets);
  // A release is its cells' bundle, its manifest, its app and its assets.
  const manifest =
    app === null && assets === null
      ? compiled
      : {
          ...compiled,
          release: createHash('sha256')
            .update(compiled.release)
            .update(app?.sha256 ?? '')
            .update(assets?.reference.sha256 ?? '')
            .digest('hex')
            .slice(0, 32),
        };
  const [before] = await reading;
  if (before.state.head === manifest.release)
    return {
      release: manifest.release,
      unchanged: true,
      bundle: { sha256, bytes: bytes.length, uploaded: false },
      changed: [],
      seq: null,
      previous: before.state.previous,
      after: before,
    };
  const readManifest = (release: string | null) =>
    release === null
      ? Promise.resolve(undefined)
      : readJson<ReleaseRecord>(store, keys.release(deployment, release)).then(
          (record) => record?.manifest,
        );
  // The release before, for what changed; read alongside the uploads unless
  // the storage checks need it first.
  const previousManifest = readManifest(before.state.head);
  previousManifest.catch(() => {});
  // The storage artifact, checked on empty databases against the versions
  // the environment's cells may be at, before anything is written. Without
  // storage, before or now, there is nothing to check.
  const storageInvolved =
    options.storage !== undefined ||
    before.state.storage !== undefined ||
    Object.values(manifest.cells).some((cell) => cell.storage !== undefined);
  let artifact: {
    sha256: string;
    bytes: Uint8Array;
    inspection: StorageInspection;
  } | null = null;
  if (options.storage !== undefined) {
    const artifactBytes = new Uint8Array(readFileSync(options.storage));
    const retained = mkdtempSync(join(tmpdir(), 'cell-storage-'));
    try {
      const hashes = [
        ...new Set(
          Object.values(before.state.storage ?? {}).flatMap((cell) =>
            Object.values(cell.versions).map((v) => v.artifact),
          ),
        ),
      ].filter((hash) => hash !== '');
      const files = (
        await Promise.all(
          hashes.map(async (hash) => {
            const older = await store.get(keys.storage(deployment, hash));
            if (older === null) return null;
            const file = join(retained, `${hash}.js`);
            writeFileSync(file, older);
            return file;
          }),
        )
      ).filter((file) => file !== null);
      artifact = {
        sha256: createHash('sha256').update(artifactBytes).digest('hex'),
        bytes: artifactBytes,
        inspection: await inspectIsolated(
          options.storage,
          files,
          Object.values(manifest.cells).some((cell) => cell.sqliteVec === true),
        ),
      };
    } finally {
      rmSync(retained, { recursive: true, force: true });
    }
    if (artifact.inspection.problems.length > 0)
      throw new StorageProblems(artifact.inspection.problems);
  }
  const planned = storageAfter(
    before.state.storage,
    manifest,
    storageInvolved ? await previousManifest : undefined,
    artifact,
  );
  if (planned.problems.length > 0) throw new StorageProblems(planned.problems);
  // How the bundles are stored: gzipped unless the fleet's nodes predate it.
  const encoding: Pick<BundleReference, 'encoding'> =
    options.compress === false ? {} : { encoding: 'gzip' };
  const record: ReleaseRecord = {
    release: manifest.release,
    deployment,
    environment,
    bundle: { sha256, bytes: bytes.length, ...encoding },
    ...(app === null ? {} : { app: { ...app, ...encoding } }),
    ...(assets === null ? {} : { assets: assets.reference }),
    manifest,
    ...(artifact === null || Object.keys(planned.cells).length === 0
      ? {}
      : { storage: { artifact: artifact.sha256, cells: planned.cells } }),
    at: new Date().toISOString(),
    by: who(),
  };
  // Everything the entry names, at once, before the entry: a node that sees
  // the new head finds its release. A Worker's bundle and app are the same
  // bytes, stored once.
  const stored = (script: Uint8Array) =>
    encoding.encoding === 'gzip'
      ? Bun.gzipSync(new Uint8Array(script), { level: 3 })
      : script;
  const blobs = new Map<string, Uint8Array>([
    [keys.bundle(deployment, sha256, encoding.encoding), stored(bytes)],
  ]);
  if (artifact !== null)
    blobs.set(keys.storage(deployment, artifact.sha256), artifact.bytes);
  if (
    app !== null &&
    appBytes !== null &&
    !blobs.has(keys.bundle(deployment, app.sha256, encoding.encoding))
  )
    blobs.set(
      keys.bundle(deployment, app.sha256, encoding.encoding),
      stored(appBytes),
    );
  const [created] = await Promise.all([
    Promise.all(
      [...blobs].map(([key, value]) =>
        store.put(key, value, { ifAbsent: true }),
      ),
    ),
    assets === null
      ? null
      : (async () => {
          // The bodies before the index that names them.
          const pending = [...assets.blobs];
          await Promise.all(
            Array.from({ length: 8 }, async () => {
              for (
                let next = pending.pop();
                next !== undefined;
                next = pending.pop()
              )
                await store.put(keys.assetBlob(deployment, next[0]), next[1], {
                  ifAbsent: true,
                });
            }),
          );
          await store.put(
            keys.assetIndex(deployment, assets.reference.sha256),
            assets.index,
            { ifAbsent: true },
          );
        })(),
    store.put(keys.release(deployment, manifest.release), toJson(record)),
  ]);
  // The bundle is the first blob: whether it was new.
  const uploaded = created[0] === true;
  let changed: string[] = [];
  const landed = await appendEntry(
    store,
    deployment,
    environment,
    async (now) => {
      if (now.state.head === manifest.release) return null;
      const previous =
        now.state.head === before.state.head
          ? await previousManifest
          : await readManifest(now.state.head);
      changed = changedParts(previous, manifest);
      // Decided against the environment as it is now: another deploy may have landed since the checks.
      const after = storageAfter(
        now.state.storage,
        manifest,
        previous,
        artifact,
      );
      if (after.problems.length > 0) throw new StorageProblems(after.problems);
      return {
        transition: {
          kind: 'deploy',
          release: manifest.release,
          previous: now.state.head,
          bundleUploaded: uploaded,
          changed,
        },
        state: {
          ...now.state,
          head: manifest.release,
          previous: now.state.head,
          ...(after.storage === undefined ? {} : { storage: after.storage }),
        },
      };
    },
    { basis: before },
  );
  if (landed === null) {
    const now = await current(store, deployment, environment);
    return {
      release: manifest.release,
      unchanged: true,
      bundle: { sha256, bytes: bytes.length, uploaded },
      changed: [],
      seq: null,
      previous: now.state.previous,
      after: now,
    };
  }
  // The fleet hears of it while the state cache catches up.
  const [nudged] = await Promise.all([
    options.nudge === undefined
      ? undefined
      : nudgeRelease(options.nudge, deployment, environment),
    saveState(store, deployment, environment, landed.now),
  ]);
  return {
    release: manifest.release,
    unchanged: false,
    bundle: { sha256, bytes: bytes.length, uploaded },
    changed,
    seq: landed.entry.n,
    previous: landed.entry.state.previous,
    after: landed.now,
    ...(nudged === undefined ? {} : { nudged }),
  };
}

/**
 * `rollback`: the release before the head becomes the head again. With
 * `from`, only while the head is still that release, so a rollback decided
 * twice (by a controller and a person, say) applies once.
 */
export async function rollback(
  store: Store,
  d: string,
  env: string,
  options: { reason?: string; from?: string } = {},
): Promise<LedgerEntry> {
  const log = await entries(store, d, env);
  let refusal = `${d}/${env} has nothing to roll back to`;
  const entry = await append(store, d, env, async (now) => {
    const { head, previous } = now.state;
    if (options.from !== undefined && options.from !== head) {
      refusal = `${d}/${env}: the head is ${head ?? 'unset'}, not ${options.from}; nothing was rolled back`;
      return null;
    }
    if (head === null || previous === null) return null;
    const reverts =
      log.findLast(
        (e) => e.transition.kind === 'deploy' && e.transition.release === head,
      )?.n ?? null;
    // Each cell type's storage head follows the release. Cells that already
    // migrated past it are ahead of the head and are refused until a release
    // gives them a way forward (docs/deployment-graph.md, "Going back").
    const record = await readJson<ReleaseRecord>(
      store,
      keys.release(d, previous),
    );
    const storage =
      now.state.storage === undefined
        ? undefined
        : structuredClone(now.state.storage);
    for (const [type, cell] of Object.entries(storage ?? {}))
      cell.head =
        record?.storage?.cells[type] ??
        (cell.versions[UNVERSIONED] === undefined ? cell.head : UNVERSIONED);
    return {
      transition: { kind: 'rollback', from: head, to: previous, reverts },
      state: {
        ...now.state,
        head: previous,
        previous: null,
        ...(storage === undefined ? {} : { storage }),
      },
      ...(options.reason === undefined ? {} : { why: options.reason }),
    };
  });
  if (entry === null) throw new ReleaseError(refusal);
  return entry;
}

export type ReleaseCounts = {
  calls: number;
  errors: Record<string, number>;
  starts: number;
  start_failures: number;
  alarms: number;
  alarm_failures: number;
};

/** What each node writes about itself every few seconds, and at once when it applies a new ledger entry. */
export type HealthReport = {
  node: string;
  session: string;
  at_ms: number;
  /** The ledger entry this node has applied. */
  seq: number;
  /** The release its cells are moving to. */
  head: string | null;
  releases: Record<string, ReleaseCounts>;
  /** Cells on each release (cells still on an older one are waiting their turn to switch). */
  cells: Record<string, number>;
  /** Per release: processes holding cells, their cells and resident MiB, warm ones. */
  processes?: Record<
    string,
    { holding: number; cells: number[]; rss_mib: number[]; warm: number }
  >;
};

const decoder = new TextDecoder();

/** The nodes' latest reports. */
export async function healthReports(
  store: Store,
  d: string,
  env: string,
): Promise<HealthReport[]> {
  const reports: HealthReport[] = [];
  for (const key of await store.list(keys.health(d, env))) {
    if (!key.endsWith('.json')) continue;
    const bytes = await store.get(key);
    if (bytes === null) continue;
    const value: Partial<HealthReport> = JSON.parse(decoder.decode(bytes));
    if (
      typeof value.node === 'string' &&
      typeof value.session === 'string' &&
      typeof value.at_ms === 'number' &&
      typeof value.seq === 'number' &&
      typeof value.releases === 'object' &&
      typeof value.cells === 'object'
    )
      reports.push(value as HealthReport);
  }
  return reports;
}

/** A node counts as serving while its newest report is this recent. */
const NODE_FRESH_MS = 120_000;

/**
 * Tells the fleet a release (or configuration) of `deployment`'s
 * environment `environment` has landed: the node `url` reaches reads the
 * environment's state at once and passes the nudge to every other node,
 * instead of each finding it at its next poll (up to 30 s for an idle
 * environment). Any hostname the fleet serves reaches a node. Best effort:
 * false when no node took it, and the polls still bring the release.
 */
export async function nudgeRelease(
  url: string,
  deployment: string,
  environment: string,
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  const target = new URL('/_cell/release-nudge', url);
  target.searchParams.set('deployment', deployment);
  target.searchParams.set('environment', environment);
  try {
    const answer = await fetch(target, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    await answer.body?.cancel();
    return answer.status === 202;
  } catch {
    return false;
  }
}

/**
 * Waits until every serving node has applied ledger entry `seq` and, with
 * `switched`, has no cell left on another release than `head`.
 */
export async function waitForNodes(
  store: Store,
  d: string,
  env: string,
  seq: number,
  options: { timeoutMs?: number; intervalMs?: number; switched?: string } = {},
): Promise<{
  applied: boolean;
  nodes: { node: string; seq: number; cells: Record<string, number> }[];
  waitedMs: number;
}> {
  const started = Date.now();
  for (;;) {
    const fresh = (await healthReports(store, d, env)).filter(
      (r) => Date.now() - r.at_ms < NODE_FRESH_MS,
    );
    const nodes = fresh.map((r) => ({
      node: r.node,
      seq: r.seq,
      cells: r.cells,
    }));
    const applied =
      fresh.every((r) => r.seq >= seq) &&
      (options.switched === undefined ||
        fresh.every((r) =>
          Object.entries(r.cells).every(
            ([release, n]) => release === options.switched || n === 0,
          ),
        ));
    if (applied || Date.now() - started >= (options.timeoutMs ?? 120_000))
      return { applied, nodes, waitedMs: Date.now() - started };
    await Bun.sleep(options.intervalMs ?? 2_000);
  }
}

/** What a node wrote about one cell's storage: the versions it may be at, and why it is refused, if it is. */
type CensusEntry = {
  versions: string[];
  moving?: boolean;
  refused?: string;
  node?: string;
  at_ms?: number;
};

/**
 * `migrations status`: each cell type's storage head and graph, and the
 * census: how many cells may be at each version, how many are moving, and
 * the cells that are refused, with why.
 */
export async function storageStatus(store: Store, d: string, env: string) {
  const state = (await current(store, d, env)).state;
  const prefix = `deployments/${d}/envs/${env}/census/`;
  const atVersion: Record<string, number> = {};
  const refused: { cell: string; reason: string; node?: string }[] = [];
  let cells = 0;
  let moving = 0;
  for (const key of await store.list(prefix)) {
    if (!key.endsWith('.json')) continue;
    const bytes = await store.get(key);
    if (bytes === null) continue;
    const entry: CensusEntry = JSON.parse(decoder.decode(bytes));
    cells += 1;
    if (entry.moving === true) moving += 1;
    for (const version of entry.versions)
      atVersion[version] = (atVersion[version] ?? 0) + 1;
    if (entry.refused !== undefined)
      refused.push({
        cell: key.slice(prefix.length, -'.json'.length),
        reason: entry.refused,
        ...(entry.node === undefined ? {} : { node: entry.node }),
      });
  }
  return {
    storage: Object.fromEntries(
      Object.entries(state.storage ?? {}).map(([type, cell]) => [
        type,
        {
          head: cell.head,
          versions: Object.fromEntries(
            Object.entries(cell.versions).map(([v, e]) => [v, e.from]),
          ),
        },
      ]),
    ),
    // Cells that have been restored since the census began; a cell that never woke is not in it.
    census: { cells, moving, mayBeAt: atVersion, refused },
  };
}

/** `status`: the environment's state, what each node has applied and runs, and the newest ledger entries. */
export async function status(store: Store, d: string, env: string, last = 20) {
  const now = await current(store, d, env);
  const reports = await healthReports(store, d, env);
  const head =
    now.state.head === null
      ? null
      : await readJson<ReleaseRecord>(store, keys.release(d, now.state.head));
  return {
    seq: now.seq,
    head: now.state.head,
    previous: now.state.previous,
    headBundle: head?.bundle.sha256 ?? null,
    configVersion: now.state.config.version,
    environment: now.state.config.environment ?? {},
    nodes: reports.map((r) => ({
      node: r.node,
      at: new Date(r.at_ms).toISOString(),
      seq: r.seq,
      cells: r.cells,
    })),
    ledger: await entries(store, d, env, last),
  };
}
