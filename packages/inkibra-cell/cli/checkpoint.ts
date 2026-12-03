// Checkpoints and copies, a first version (spike 12):
//
//   bunx cell export <scope> --nodes A,B,C --out FILE      one cell's database, as SQLite
//   bunx cell checkpoint create --deployment D --env E --nodes ... --store URL
//   bunx cell checkpoint list --deployment D --store URL
//   bunx cell backup --deployment D --checkpoint ID --to URL --store URL
//   bunx cell import --deployment D --checkpoint ID --env DEV [--from URL] [--effects-allow H,...] --store URL
//
// **Export** asks the fleet's nodes for the cell (`/cell-export/<scope>` on
// their internal listener). The node running the cell answers with the exact
// epoch it has published; any other answers from the cell's newest replica
// in the bucket (dormant cells are never woken to be copied).
//
// **A checkpoint** is every cell of the deployment exported, each at its own
// durable moment within the checkpoint's window (cells do not share a clock;
// a Durable Object fleet offers no cross-object snapshot either), stored in
// the environment's bucket with a manifest naming the release that wrote
// them: `deployments/<d>/checkpoints/<id>/{manifest.json, cells/<scope>.sqlite}`.
//
// **A backup** copies a checkpoint, and the release record and bundle it
// names, to another store (another bucket, another account, a directory), so
// it survives the environment's bucket. Every file's SHA-256 is checked.
//
// **An import** makes a separate environment from a checkpoint: its head is
// the checkpoint's release (copied with its bundle), and it starts
// **paused** (alarms held) with **effects off** (no
// fetch, socket, service or database leaves, except to `effectsAllow`). Its
// nodes (`INKIBRA_CELL_SEED_CHECKPOINT=<id>`) seed each cell from the
// checkpoint the first time they start it, before its code runs
// (docs/environments.md, "Lazy fork": a fork on a shared fleet seeds the
// same way).
// `bunx cell env set --paused false --effects on` lets it go.

import { createHash } from 'node:crypto';
import { append, current, emptyConfig, who } from './ledger';
import type { ReleaseRecord } from './release';
import { bundleScript, keys, readJson, type Store, toJson } from './store';

export type CheckpointManifest = {
  id: string;
  deployment: string;
  environment: string;
  /** The window the cells were copied in. */
  started: string;
  finished: string;
  /** The environment's head when the checkpoint began. */
  release: string;
  bundle: string;
  cells: Record<
    string,
    {
      bytes: number;
      sha256: string;
      epoch: number;
      source: 'active' | 'replicated';
      node: string;
    }
  >;
  missing: string[];
  by: string;
};

export class CheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointError';
  }
}

const sha256 = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

export type Exported = {
  scope: string;
  bytes: Uint8Array;
  source: 'active' | 'replicated';
  epoch: number;
  node: string;
};

/**
 * One cell's database from the fleet: the node running it, else the newest
 * replica any node can restore. `null` when no node knows the cell.
 */
export async function exportCell(
  nodes: string[],
  scope: string,
): Promise<Exported | null> {
  let replicated: Exported | null = null;
  const errors: string[] = [];
  for (const node of nodes) {
    let response: Response;
    try {
      response = await fetch(`http://${node}/cell-export/${scope}`, {
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      errors.push(
        `${node}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (response.status === 404) {
      await response.arrayBuffer();
      continue;
    }
    if (!response.ok) {
      errors.push(
        `${node}: ${response.status} ${(await response.text()).slice(0, 200)}`,
      );
      continue;
    }
    const exported: Exported = {
      scope,
      bytes: new Uint8Array(await response.arrayBuffer()),
      source:
        response.headers.get('x-cell-export-source') === 'active'
          ? 'active'
          : 'replicated',
      epoch: Number(response.headers.get('x-cell-export-epoch') ?? 0),
      node,
    };
    // The owner's copy is the exact published state; a replica can be older.
    if (exported.source === 'active') return exported;
    if (replicated === null || exported.epoch > replicated.epoch)
      replicated = exported;
  }
  if (replicated === null && errors.length === nodes.length)
    throw new CheckpointError(
      `export ${scope}: no node answered: ${errors.join('; ')}`,
    );
  return replicated;
}

/** Every cell the fleet's bucket holds (`<prefix>cells/<scope>/...`), of the release's classes. */
export async function listCells(
  cells: Store,
  classes: string[],
  prefix = '',
): Promise<string[]> {
  const scopes = new Set<string>();
  for (const key of await cells.list(`${prefix}cells/`)) {
    const scope = key.slice(`${prefix}cells/`.length).split('/')[0];
    if (scope !== undefined && classes.includes(scope.split(':')[0] ?? ''))
      scopes.add(scope);
  }
  return [...scopes].sort();
}

async function pool<T>(
  items: T[],
  width: number,
  work: (item: T) => Promise<void>,
) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) await work(items[next++] as T);
    }),
  );
}

/** `checkpoint create`. */
export async function createCheckpoint(options: {
  store: Store;
  /** Where the fleet's cells live (the same bucket, at its root, in the pilot). */
  cells: Store;
  deployment: string;
  environment: string;
  nodes: string[];
  /** Only these cells (default: every cell of the release's classes). */
  only?: string[];
  /** The fleet's prefix in its bucket (`fleets/<env>/`), when it has one. */
  cellsPrefix?: string;
  /** On a shared fleet: what the environment's keys begin with (`<deployment>$<environment id>$`). Only its cells are copied. */
  keyPrefix?: string;
}): Promise<CheckpointManifest> {
  const { store, deployment: d, environment: env } = options;
  const head = (await current(store, d, env)).state.head;
  if (head === null) throw new CheckpointError(`${d}/${env} has no release`);
  const record = await readJson<ReleaseRecord>(store, keys.release(d, head));
  if (record === null)
    throw new CheckpointError(`release ${head} has no record`);
  const started = new Date();
  const id = `${started
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')}-${env}`;
  const keyPrefix = options.keyPrefix;
  const scopes = (
    options.only ??
    (await listCells(
      options.cells,
      Object.keys(record.manifest.cells),
      options.cellsPrefix,
    ))
  ).filter(
    (scope) =>
      keyPrefix === undefined ||
      scope.slice(scope.indexOf(':') + 1).startsWith(keyPrefix),
  );
  const cells: CheckpointManifest['cells'] = {};
  const missing: string[] = [];
  await pool(scopes, 8, async (scope) => {
    const exported = await exportCell(options.nodes, scope);
    if (exported === null) {
      missing.push(scope);
      return;
    }
    await store.put(
      `${keys.checkpoint(d, id)}/cells/${scope}.sqlite`,
      exported.bytes,
    );
    cells[scope] = {
      bytes: exported.bytes.length,
      sha256: sha256(exported.bytes),
      epoch: exported.epoch,
      source: exported.source,
      node: exported.node,
    };
  });
  const manifest: CheckpointManifest = {
    id,
    deployment: d,
    environment: env,
    started: started.toISOString(),
    finished: new Date().toISOString(),
    release: head,
    bundle: record.bundle.sha256,
    cells,
    missing: missing.sort(),
    by: who(),
  };
  await store.put(`${keys.checkpoint(d, id)}/manifest.json`, toJson(manifest));
  await append(store, d, env, (now) => ({
    transition: {
      kind: 'checkpoint',
      checkpoint: id,
      cells: Object.keys(cells).length,
      missing: missing.length,
    },
    state: now.state,
  }));
  return manifest;
}

export async function listCheckpoints(
  store: Store,
  d: string,
): Promise<
  { id: string; environment: string; cells: number; release: string }[]
> {
  const out: {
    id: string;
    environment: string;
    cells: number;
    release: string;
  }[] = [];
  for (const key of await store.list(`deployments/${d}/checkpoints/`)) {
    const id = key.slice(`deployments/${d}/checkpoints/`.length).split('/')[0];
    if (id === undefined || out.some((c) => c.id === id)) continue;
    const manifest = await readJson<CheckpointManifest>(
      store,
      `${keys.checkpoint(d, id)}/manifest.json`,
    );
    if (manifest !== null)
      out.push({
        id,
        environment: manifest.environment,
        cells: Object.keys(manifest.cells).length,
        release: manifest.release,
      });
  }
  return out;
}

async function readCheckpoint(
  store: Store,
  d: string,
  id: string,
): Promise<CheckpointManifest> {
  const manifest = await readJson<CheckpointManifest>(
    store,
    `${keys.checkpoint(d, id)}/manifest.json`,
  );
  if (manifest === null)
    throw new CheckpointError(`checkpoint ${id} is not in ${store.url}`);
  return manifest;
}

/** Copies a checkpoint, its release record and its bundle; every cell's bytes checked against the manifest. */
async function copyCheckpoint(
  from: Store,
  to: Store,
  d: string,
  id: string,
): Promise<{ manifest: CheckpointManifest; bytes: number }> {
  const manifest = await readCheckpoint(from, d, id);
  let bytes = 0;
  await pool(Object.entries(manifest.cells), 8, async ([scope, cell]) => {
    const key = `${keys.checkpoint(d, id)}/cells/${scope}.sqlite`;
    const data = await from.get(key);
    if (data === null) throw new CheckpointError(`${key} is missing`);
    if (sha256(data) !== cell.sha256)
      throw new CheckpointError(`${key} does not match its manifest`);
    await to.put(key, data);
    bytes += data.length;
  });
  const record = await readJson<ReleaseRecord>(
    from,
    keys.release(d, manifest.release),
  );
  if (record === null)
    throw new CheckpointError(`release ${manifest.release} has no record`);
  await to.put(keys.release(d, manifest.release), toJson(record));
  // The bundle as the release stores it (gzipped or not), checked as the script.
  const key = keys.bundle(d, record.bundle.sha256, record.bundle.encoding);
  const bundle = await from.get(key);
  if (
    bundle === null ||
    sha256(bundleScript(bundle, record.bundle.encoding)) !==
      record.bundle.sha256
  )
    throw new CheckpointError(
      `bundle ${record.bundle.sha256} is missing or damaged`,
    );
  await to.put(key, bundle, { ifAbsent: true });
  bytes += bundle.length;
  await to.put(`${keys.checkpoint(d, id)}/manifest.json`, toJson(manifest));
  return { manifest, bytes };
}

/** `backup`: a checkpoint, with what restoring it needs, in another store. */
export async function backupCheckpoint(
  from: Store,
  to: Store,
  d: string,
  id: string,
) {
  const { manifest, bytes } = await copyCheckpoint(from, to, d, id);
  await append(from, d, manifest.environment, (now) => ({
    transition: {
      kind: 'checkpoint',
      checkpoint: id,
      backup: to.url,
      cells: Object.keys(manifest.cells).length,
      missing: 0,
    },
    state: now.state,
  }));
  return {
    checkpoint: id,
    to: to.url,
    cells: Object.keys(manifest.cells).length,
    bytes,
  };
}

/**
 * `import`: a separate environment from a checkpoint, paused with effects
 * off. `from` is where the checkpoint is (the source environment's store, a
 * backup); `to` is the new environment's store.
 */
export async function importCheckpoint(options: {
  from: Store;
  to: Store;
  deployment: string;
  checkpoint: string;
  environment: string;
  effectsAllow?: string[];
}) {
  const { from, to, deployment: d, checkpoint: id, environment: env } = options;
  if ((await current(to, d, env)).seq !== 0)
    throw new CheckpointError(
      `${d}/${env} already exists; import into a new environment`,
    );
  const { manifest } =
    from === to
      ? { manifest: await readCheckpoint(from, d, id) }
      : await copyCheckpoint(from, to, d, id);
  if (manifest.environment === env)
    throw new CheckpointError(
      'import into a separate environment, not the one the checkpoint came from',
    );
  const at = new Date().toISOString();
  // One entry: the release and the switches together, so no node ever sees
  // the imported release without "paused, effects off".
  const entry = await append(to, d, env, (now) =>
    now.seq !== 0
      ? null
      : {
          transition: {
            kind: 'import',
            checkpoint: id,
            from: manifest.environment,
            release: manifest.release,
            cells: Object.keys(manifest.cells).length,
            missing: manifest.missing.length,
          },
          state: {
            head: manifest.release,
            previous: null,
            config: {
              ...emptyConfig(),
              version: 1,
              at,
              by: who(),
              environment: {
                paused: true,
                effects: 'off',
                effectsAllow: options.effectsAllow ?? [],
              },
            },
          },
        },
  );
  if (entry === null)
    throw new CheckpointError(`${d}/${env} got a release while importing`);
  await to.put(
    `deployments/${d}/envs/${env}/import.json`,
    toJson({
      checkpoint: id,
      from: from.url,
      environment: manifest.environment,
      at,
      by: who(),
    }),
  );
  return {
    environment: env,
    release: manifest.release,
    checkpoint: id,
    cells: Object.keys(manifest.cells).length,
    live: {
      paused: true,
      effects: 'off',
      effectsAllow: options.effectsAllow ?? [],
    },
  };
}
