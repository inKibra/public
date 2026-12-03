// Moving an environment's cells along their storage graph on purpose
// (docs/cell-migrations.md): `bunx cell migrations pause|resume|run|retire`,
// `bunx cell restore`, `bunx cell recovery list|prune`.
//
// A cell's storage moves when the cell is next used. These commands are for
// when that is not soon enough or not wanted:
//
//   pause / resume   nodes start no migration; a cell behind the head waits
//   run              wakes every cell of the types that declare storage, a
//                    few at a time, so each reaches the head now
//   retire VERSION   `run`, then removes the version from the graph: no
//                    cell may be at it any more
//   restore          brings cells back to their recovery points (the copy
//                    a node keeps of a cell before it migrates it)
//
// Waking a cell goes through any node's internal listener
// (`/cell-wake/<scope>`): celld routes it to the cell's owner, or starts the
// cell where placement puts it.

import { listCells } from './checkpoint';
import { append, type CellStorage, current, entries, who } from './ledger';
import { setEnvironment } from './live';
import type { ReleaseRecord } from './release';
import { keys, readJson, type Store, toJson } from './store';

export class MigrationsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationsError';
  }
}

export const pauseMigrations = (store: Store, d: string, env: string) =>
  setEnvironment(store, d, env, { migrations: 'paused' });
/** Also lifts a node's own pause (it lasts until the environment's state changes). */
export const resumeMigrations = (store: Store, d: string, env: string) =>
  setEnvironment(store, d, env, { migrations: 'on' });

type Woken =
  | { ok: true; storage: { version: string | null; migration?: unknown } }
  | { ok: false; error: { code: string; message?: string } };

/** Wakes one cell through the fleet; the answer says where its storage is, or why it is refused. */
export async function wakeCell(
  nodes: string[],
  scope: string,
  attempt = 0,
): Promise<Woken> {
  let last: Woken = {
    ok: false,
    error: { code: 'UNAVAILABLE', message: 'no node answered' },
  };
  for (let k = 0; k < nodes.length; k++) {
    const node = nodes[(attempt + k) % nodes.length] as string;
    try {
      const response = await fetch(`http://${node}/cell-wake/${scope}`, {
        method: 'POST',
        signal: AbortSignal.timeout(180_000),
      });
      const answer: Woken = await response.json();
      // A refusal is an answer; a node that could not reach the cell is tried past.
      if (
        answer.ok ||
        [
          'MIGRATION_REQUIRED',
          'NO_ENVIRONMENT',
          'CAPABILITY',
          'APPLICATION',
        ].includes(answer.error.code)
      )
        return answer;
      last = answer;
    } catch (error) {
      last = {
        ok: false,
        error: {
          code: 'UNAVAILABLE',
          message: `${node}: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
  }
  return last;
}

/** Puts a cell back to sleep, if its owner will (a cell in use, or with an alarm about to fire, stays). */
async function sleepCell(nodes: string[], scope: string): Promise<void> {
  for (const node of nodes) {
    const response = await fetch(`http://${node}/evict/${scope}`, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    const done = response?.ok === true;
    await response?.body?.cancel();
    if (done) return;
  }
}

async function pool<T>(
  items: T[],
  width: number,
  work: (item: T, index: number) => Promise<boolean>,
) {
  let next = 0;
  let stopped = false;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (!stopped && next < items.length) {
        const index = next++;
        if (!(await work(items[index] as T, index))) stopped = true;
      }
    }),
  );
}

export type RunOptions = {
  store: Store;
  /** Where the fleet's cells live (the same store, in the pilot), and their prefix in it. */
  cells: Store;
  cellsPrefix?: string;
  /** On a shared fleet: what the environment's keys begin with. */
  keyPrefix?: string;
  deployment: string;
  environment: string;
  /** The nodes' internal listeners. */
  nodes: string[];
  /** Only these cell types (default: every type that declares storage). */
  types?: string[];
  concurrency?: number;
  /** Leave the cells awake (default: each is put back to sleep, if its owner will). */
  keepAwake?: boolean;
};

export type RunResult = {
  cells: number;
  /** Cells now at each version, by type. */
  at: Record<string, Record<string, number>>;
  /** Cells not at their type's head, with why. */
  behind: { scope: string; reason: string }[];
  /** Set when the run stopped because migrations are paused. */
  paused?: string;
  waitedMs: number;
};

/** `migrations run`: every cell of the environment's stored types is woken, `concurrency` at a time. */
export async function runMigrations(options: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const storage =
    (await current(options.store, options.deployment, options.environment))
      .state.storage ?? {};
  const types = (options.types ?? Object.keys(storage)).filter(
    (type) => storage[type] !== undefined,
  );
  const keyPrefix = options.keyPrefix;
  const scopes = (
    await listCells(options.cells, types, options.cellsPrefix)
  ).filter(
    (scope) =>
      keyPrefix === undefined ||
      scope.slice(scope.indexOf(':') + 1).startsWith(keyPrefix),
  );
  const result: RunResult = {
    cells: scopes.length,
    at: {},
    behind: [],
    waitedMs: 0,
  };
  await pool(scopes, options.concurrency ?? 4, async (scope, index) => {
    const type = scope.slice(0, scope.indexOf(':'));
    const woken = await wakeCell(options.nodes, scope, index);
    if (woken.ok) {
      const version = woken.storage.version ?? 'none';
      const counts = result.at[type] ?? {};
      counts[version] = (counts[version] ?? 0) + 1;
      result.at[type] = counts;
      if (version !== storage[type]?.head)
        result.behind.push({ scope, reason: `at ${version}` });
      if (options.keepAwake !== true) await sleepCell(options.nodes, scope);
      return true;
    }
    const reason = `${woken.error.code}: ${woken.error.message ?? ''}`;
    result.behind.push({ scope, reason });
    // Paused (by the operator, or by a node after failures): the rest would only be refused.
    if (
      woken.error.code === 'MIGRATION_REQUIRED' &&
      (woken.error.message ?? '').startsWith('PAUSED')
    ) {
      result.paused = woken.error.message ?? 'paused';
      return false;
    }
    return true;
  });
  result.waitedMs = Date.now() - started;
  return result;
}

/**
 * `migrations retire VERSION`: after a `run`, when no cell of `type` is at
 * `version` any more, the version leaves the graph: nothing leads from it
 * and no node keeps its artifact for it. With `force`, cells that could
 * not be moved are left behind: they are refused (their data is kept)
 * until a release gives them a way forward again.
 */
export async function retireVersion(
  options: RunOptions & { type: string; version: string; force?: boolean },
) {
  const { store, deployment: d, environment: env, type, version } = options;
  const before = (await current(store, d, env)).state.storage?.[type];
  if (before === undefined)
    throw new MigrationsError(`${type} declares no storage in ${d}/${env}`);
  if (before.versions[version] === undefined)
    throw new MigrationsError(
      `${type} has no version ${version} in ${d}/${env}`,
    );
  if (before.head === version)
    throw new MigrationsError(`${version} is ${type}'s head`);
  const ran = await runMigrations({ ...options, types: [type] });
  if (ran.paused !== undefined)
    throw new MigrationsError(`migrations are paused: ${ran.paused}`);
  if (ran.behind.length > 0 && options.force !== true)
    throw new MigrationsError(
      `${ran.behind.length} of ${ran.cells} ${type} cells are not at ${before.head}:\n  ${ran.behind
        .slice(0, 20)
        .map((b) => `${b.scope}: ${b.reason}`)
        .join(
          '\n  ',
        )}\n--force retires ${version} anyway: those cells are refused until a release gives them a way forward`,
    );
  const entry = await append(store, d, env, (now) => {
    const cell = now.state.storage?.[type];
    if (
      cell === undefined ||
      cell.versions[version] === undefined ||
      cell.head === version
    )
      return null;
    const { [version]: _retired, ...rest } = cell.versions;
    const versions: CellStorage['versions'] = Object.fromEntries(
      Object.entries(rest).map(([v, entry]) => {
        const noRecovery = entry.noRecovery?.filter((from) => from !== version);
        const { noRecovery: _dropped, ...kept } = entry;
        return [
          v,
          {
            ...kept,
            from: entry.from.filter((from) => from !== version),
            ...(noRecovery === undefined || noRecovery.length === 0
              ? {}
              : { noRecovery }),
          },
        ];
      }),
    );
    return {
      transition: {
        kind: 'storage-retire',
        type,
        version,
        left: ran.behind.length,
      },
      state: {
        ...now.state,
        storage: {
          ...now.state.storage,
          [type]: { head: cell.head, versions },
        },
      },
    };
  });
  return {
    seq: entry?.n ?? null,
    retired: version,
    cells: ran.cells,
    left: ran.behind,
    versions: Object.keys(
      (await current(store, d, env)).state.storage?.[type]?.versions ?? {},
    ),
  };
}

/** A recovery point's record: the cell's database as it was at `version`, before a node migrated it towards `to`. */
export type RecoveryPoint = {
  scope: string;
  version: string;
  to: string;
  seq: number;
  epoch: number;
  bytes: number;
  sha256: string;
  at_ms: number;
  node: string;
};

const recoveryPrefix = (d: string, env: string) =>
  `deployments/${d}/envs/${env}/recovery/`;

/** `recovery list`: every recovery point of the environment. */
export async function listRecoveryPoints(
  store: Store,
  d: string,
  env: string,
): Promise<RecoveryPoint[]> {
  const points: RecoveryPoint[] = [];
  for (const key of await store.list(recoveryPrefix(d, env))) {
    if (!key.endsWith('.json') || key.endsWith('/restore.json')) continue;
    const point = await readJson<RecoveryPoint>(store, key);
    if (point !== null) points.push(point);
  }
  return points.sort(
    (a, b) => a.scope.localeCompare(b.scope) || a.at_ms - b.at_ms,
  );
}

/** How long a recovery point is kept. */
export const RECOVERY_KEPT_MS = 7 * 86_400_000;

/** `recovery prune`: removes the recovery points older than `olderThanMs` (7 days). */
export async function pruneRecoveryPoints(
  store: Store,
  d: string,
  env: string,
  options: { olderThanMs?: number; now?: number } = {},
) {
  const cutoff =
    (options.now ?? Date.now()) - (options.olderThanMs ?? RECOVERY_KEPT_MS);
  const old = (await listRecoveryPoints(store, d, env)).filter(
    (point) => point.at_ms < cutoff,
  );
  for (const point of old) {
    const key = `${recoveryPrefix(d, env)}${point.scope}/${point.version}`;
    await store.delete(`${key}.sqlite`);
    await store.delete(`${key}.json`);
  }
  return {
    removed: old.length,
    bytes: old.reduce((n, point) => n + point.bytes, 0),
  };
}

export type RestoreResult = {
  requested: number;
  restored: string[];
  failed: { scope: string; reason: string }[];
  seq: number | null;
};

/** The copy a cell is restored from: its recovery point at a version, or its copy in a checkpoint of its environment. */
export type RestoreRequest = { scope: string } & (
  { version: string } | { checkpoint: string }
);

type Restored =
  | { ok: true; restored: boolean }
  | { ok: false; error: { code: string; message?: string } };

/**
 * `restore`: each cell is brought back to a copy of it: its recovery point
 * (the copy a node kept before migrating it) or its copy in a checkpoint.
 * What the cell holds now gives way to the copy, so **writes since the
 * copy are lost**. A request is left beside the cell's recovery points; the
 * ledger entry lifts the cells' refusals; then each cell's owner is asked
 * (`/cell-restore/<scope>` on a node's internal listener): a cell that is
 * not at the head is restored as it starts, one running at the head is
 * closed, restored and reopened. A copy behind the head is then migrated
 * to it like any cell (or left refused there, with why).
 */
export async function restoreCells(options: {
  store: Store;
  deployment: string;
  environment: string;
  nodes: string[];
  requests: RestoreRequest[];
  concurrency?: number;
}): Promise<RestoreResult> {
  const { store, deployment: d, environment: env, requests } = options;
  if (requests.length === 0)
    return { requested: 0, restored: [], failed: [], seq: null };
  const requestKey = (scope: string) =>
    `${recoveryPrefix(d, env)}${scope}/restore.json`;
  for (const request of requests) {
    const { scope, ...from } = request;
    await store.put(
      requestKey(scope),
      toJson({ ...from, requestedAt: new Date().toISOString(), by: who() }),
    );
  }
  const versions = [
    ...new Set(
      requests.map((request) => ('version' in request ? request.version : '')),
    ),
  ];
  const entry = await append(store, d, env, (now) => ({
    transition: {
      kind: 'restore',
      cells: requests.length,
      ...(versions.length === 1 && versions[0] !== ''
        ? { version: versions[0] as string }
        : {}),
    },
    state: now.state,
  }));
  const result: RestoreResult = {
    requested: requests.length,
    restored: [],
    failed: [],
    seq: entry?.n ?? null,
  };
  const done = async (scope: string) =>
    (await readJson<{ done?: { ok: boolean } }>(store, requestKey(scope)))?.done
      ?.ok === true;
  await pool(requests, options.concurrency ?? 4, async (request, index) => {
    let last = 'no node restored it';
    // The cell's owner does it. A node that has not read the entry yet still
    // refuses the cell, and one that does not run it says so: ask around for a while.
    for (
      let attempt = 0;
      attempt < 120 && !(await done(request.scope));
      attempt++
    ) {
      const node = options.nodes[
        (index + attempt) % options.nodes.length
      ] as string;
      try {
        const response = await fetch(
          `http://${node}/cell-restore/${request.scope}`,
          { method: 'POST', signal: AbortSignal.timeout(180_000) },
        );
        const answer: Restored = await response.json();
        if (!answer.ok)
          last = `${answer.error.code}: ${answer.error.message ?? ''}`;
      } catch (error) {
        last = `${node}: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (!(await done(request.scope))) await Bun.sleep(250);
    }
    if (await done(request.scope)) result.restored.push(request.scope);
    else result.failed.push({ scope: request.scope, reason: last });
    return true;
  });
  result.restored.sort();
  return result;
}

/**
 * The recovery points a rollback's `--restore` uses: of the cells that were
 * migrated away from what is the head again, under the release that was
 * rolled back. (A cell that slept through that release has no such point,
 * and needs none.)
 */
export async function pointsOfRollback(
  store: Store,
  d: string,
  env: string,
): Promise<RecoveryPoint[]> {
  const now = await current(store, d, env);
  const rollback = (await entries(store, d, env, 200)).findLast(
    (entry) => entry.transition.kind === 'rollback',
  );
  if (rollback === undefined || rollback.transition.kind !== 'rollback')
    throw new MigrationsError(`${d}/${env} has not been rolled back`);
  const reverted = rollback.transition.reverts ?? 0;
  const undone = await readJson<ReleaseRecord>(
    store,
    keys.release(d, rollback.transition.from),
  );
  return (await listRecoveryPoints(store, d, env)).filter((point) => {
    const type = point.scope.slice(0, point.scope.indexOf(':'));
    return (
      point.seq >= reverted &&
      point.seq < rollback.n &&
      point.version === now.state.storage?.[type]?.head &&
      point.to === undone?.storage?.cells[type]
    );
  });
}
