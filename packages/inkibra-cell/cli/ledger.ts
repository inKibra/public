// The environment's ledger and state (docs/deployment-graph.md).
//
//   deployments/<d>/envs/<env>/ledger/<n>.json   every change to the environment, in order
//   deployments/<d>/envs/<env>/state.json        the state after the newest entry: a cache
//
// **The only commit is creating `ledger/<n>` when it does not exist.** Two
// writers cannot both create it; the loser reads the environment again and
// decides again. A write that was retried after it had landed answers
// "already there": the writer then finds its own operation id in the entry
// and knows it won, so nothing is applied twice.
//
// Each entry carries the state it leaves, and the SHA-256 of the entry before
// it, so the log is a chain. `state.json` holds the state and the number of
// the entry it reflects. It may lag (a writer died between the two objects):
// every reader looks for `ledger/<seq + 1>` and rolls forward, so a lagging
// cache costs a read and loses nothing. Nodes read the same two things.

import { createHash, randomUUID } from 'node:crypto';
import type { FlagState, SettingState } from '../cell/cell';
import { keys, type Store, toJson } from './store';

/** The namespace limits a runtime override may set. */
export const OVERRIDABLE_LIMITS = [
  'inFlight',
  'cpu',
  'cpuThrottle',
  'cpuEvictS',
  'cellsPerProcess',
  'memoryMiB',
  'storageMiB',
] as const;
export type LimitName = (typeof OVERRIDABLE_LIMITS)[number];

/**
 * The environment's switches. `paused` holds every cell's alarms;
 * `effects: 'off'` refuses every outbound effect (fetches, sockets,
 * services, databases) except to `effectsAllow`.
 */
/**
 * `migrations: 'paused'`: nodes start no storage migration (a cell behind
 * the head waits, refused, as it is). `recoveryPoints: 'off'`: no copy of a
 * cell is kept before it migrates.
 */
export type EnvironmentSwitches = {
  paused?: boolean;
  effects?: 'on' | 'off';
  effectsAllow?: string[];
  migrations?: 'on' | 'paused';
  recoveryPoints?: 'on' | 'off';
  /** A debugging session (`cell dev debug`), while it lasts. */
  debug?: DebugSession;
};

/**
 * A debugging session (`cell dev debug`, docs/environments.md, "Debugging"):
 * until `until`, the environment's processes run with Bun's inspector and
 * with its deadlines, stall limit and durability wait relaxed to the
 * session, and a node lets whoever holds the token whose SHA-256 this is
 * attach a debugger. Only an unprotected environment has one.
 */
export type DebugSession = {
  until: string;
  tokenSha256: string;
  by: string;
};

/** What changes without a release: flags, settings, namespace limits and the environment's switches. */
export type Config = {
  /** Counts config changes; nodes push a new version to every process. */
  version: number;
  at: string;
  by: string;
  flags: Record<string, FlagState>;
  settings: Record<string, SettingState>;
  namespaces: Record<string, { limits: Partial<Record<LimitName, number>> }>;
  environment?: EnvironmentSwitches;
  /** Cells an operator stopped (`cell stop`), by scope: none of them runs, on any node, until `cell start`. */
  stopped?: Record<string, CellStop>;
  /** Cells an operator copied here from another environment (`cell copy`, `cell move`), by scope: a node seeds the cell from the copy the first time it starts it. */
  copies?: Record<string, CellCopy>;
  /** Cells an operator retired (`cell retire`), by scope: none of them runs, on any node; one whose data was purged keeps its entry until `cell reuse`. */
  retired?: Record<string, CellRetirement>;
};

/** One cell's copy from another environment: which cell, and the hash of the copy under `envs/<env>/copies/<scope>.sqlite`. */
export type CellCopy = {
  from: string;
  fromEnvironment: string;
  sha256: string;
  bytes: number;
  by: string;
  at: string;
};

/**
 * One cell's retirement (`cell retire`): why, by whom, since when, what
 * became of its alarms, and when its data was removed (`cell purge`). The
 * entry stays after the purge, so the id is not given to a new cell until
 * `cell reuse` removes it.
 */
export type CellRetirement = {
  reason: string;
  by: string;
  at: string;
  /** `dropped`: the cell removed them before it was retired. `kept`: it could not be asked to (they fire late if it is brought back). */
  alarms: 'dropped' | 'kept';
  alarmsKeptBecause?: string;
  purgedAt?: string;
};

/** One cell's stop: why, by whom, since when, and (when it was given a time) until when. */
export type CellStop = {
  reason: string;
  by: string;
  at: string;
  untilMs?: number;
};

/** One storage version in an environment's graph: where its code is, what it migrates from, and its schema. */
/** `noRecovery`: the versions whose migration into this one takes no recovery point (`migration({ recoveryPoint: false })`). */
export type StorageVersion = {
  artifact: string;
  from: string[];
  fingerprint: string;
  noRecovery?: string[];
};

/** A cell type's storage in an environment: the head's version, and every version a cell may still be at. */
export type CellStorage = {
  head: string;
  versions: Record<string, StorageVersion>;
};

export type EnvState = {
  /** The current release: the code every cell runs. */
  head: string | null;
  /** The release before it: what `rollback` returns to. */
  previous: string | null;
  config: Config;
  /** The storage graph, by cell type (docs/deployment-graph.md). Absent until a release declares storage. */
  storage?: Record<string, CellStorage>;
  /** Which environment of another deployment each `service()` reaches, where it is not the one of the same name (`cli/environments.ts`). */
  services?: Record<string, { environment: string; name: string }>;
  /** The environment's secret set (`cli/secrets.ts`): its address and the names it holds, never a value. */
  secrets?: { set: string; names: string[] };
};

export type Transition =
  | {
      kind: 'create';
      name: string;
      fleet: string;
      fork?: { environment: string; checkpoint: string };
    }
  | {
      kind: 'deploy';
      release: string;
      previous: string | null;
      bundleUploaded: boolean;
      changed: string[];
    }
  | { kind: 'rollback'; from: string; to: string; reverts: number | null }
  | { kind: 'config'; change: unknown }
  | { kind: 'secrets'; set: string; changed: string[]; removed: string[] }
  | { kind: 'services'; deployment: string; environment: string | null }
  | { kind: 'storage-retire'; type: string; version: string; left: number }
  | { kind: 'restore'; cells: number; version?: string }
  | { kind: 'config-rollback'; to: number }
  /** Something an operator did to one cell on its node that the environment's state does not hold (`cell evict`): recorded, nothing changes. */
  | {
      kind: 'operator';
      action: 'evict';
      scope: string;
      outcome: string;
      node?: string;
      reason?: string;
    }
  | {
      kind: 'import';
      checkpoint: string;
      from: string;
      release: string;
      cells: number;
      missing: number;
    }
  | {
      kind: 'checkpoint';
      checkpoint: string;
      cells: number;
      missing: number;
      backup?: string;
    };

export type LedgerEntry = {
  n: number;
  /** SHA-256 of the entry before this one (`null` for the first). */
  prev: string | null;
  /** The operation that wrote it: how a retried write recognises itself. */
  op: string;
  at: string;
  by: string;
  why?: string;
  transition: Transition;
  /** The environment's state after this entry. */
  state: EnvState;
};

export type Current = { seq: number; hash: string | null; state: EnvState };

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

export const who = () =>
  process.env.CELL_ACTOR ?? process.env.USER ?? 'unknown';

export const emptyConfig = (): Config => ({
  version: 0,
  at: new Date(0).toISOString(),
  by: 'none',
  flags: {},
  settings: {},
  namespaces: {},
});
export const emptyState = (): EnvState => ({
  head: null,
  previous: null,
  config: emptyConfig(),
});

const decoder = new TextDecoder();
const hashOf = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');
const parse = <T>(bytes: Uint8Array): T => JSON.parse(decoder.decode(bytes));

async function readEntryBytes(
  store: Store,
  d: string,
  env: string,
  n: number,
): Promise<Uint8Array | null> {
  return store.get(keys.ledgerEntry(d, env, n));
}

/**
 * The environment as it is now: the cached state, rolled forward through
 * every ledger entry after it. Writes the cache back when it was behind.
 */
export async function current(
  store: Store,
  d: string,
  env: string,
): Promise<Current> {
  const cached = await store.getVersioned(keys.state(d, env));
  let now: Current =
    cached === null
      ? { seq: 0, hash: null, state: emptyState() }
      : parse<Current>(cached.bytes);
  const from = now.seq;
  for (;;) {
    const bytes = await readEntryBytes(store, d, env, now.seq + 1);
    if (bytes === null) break;
    const entry = parse<LedgerEntry>(bytes);
    if (entry.n !== now.seq + 1 || entry.prev !== now.hash)
      throw new LedgerError(
        `${d}/${env}: ledger entry ${now.seq + 1} does not follow entry ${now.seq} (the chain is broken)`,
      );
    now = { seq: entry.n, hash: hashOf(bytes), state: entry.state };
  }
  // Best effort: a failed or lost cache write only costs later readers a read.
  if (now.seq !== from)
    await store
      .putIfVersion(keys.state(d, env), toJson(now), cached?.etag ?? null)
      .catch(() => false);
  return now;
}

export type Decision = {
  transition: Transition;
  state: EnvState;
  why?: string;
};

/**
 * Writes the state cache for `now` unless it already reflects as much.
 * Best effort: a lost write only costs later readers a read of the entries
 * after the cache.
 */
export async function saveState(
  store: Store,
  d: string,
  env: string,
  now: Current,
): Promise<void> {
  const cached = await store.getVersioned(keys.state(d, env)).catch(() => null);
  if (cached !== null && parse<Current>(cached.bytes).seq >= now.seq) return;
  await store
    .putIfVersion(keys.state(d, env), toJson(now), cached?.etag ?? null)
    .catch(() => false);
}

/**
 * Appends one entry. `decide` sees the environment as it is and answers the
 * change, or `null` for none; when another writer got there first it is
 * asked again against the new state.
 *
 * `basis`: the environment as the caller last saw it (a deploy that read it
 * already, or the one before in a `cell dev push --watch`). The first
 * attempt builds on it without reading; if the ledger has moved since, that
 * entry number is taken, and the next attempt reads the ledger as usual.
 * `saveState: false` leaves the cache to the caller (`saveState`), which
 * may overlap it with what it does next.
 */
export async function append(
  store: Store,
  d: string,
  env: string,
  decide: (now: Current) => Decision | null | Promise<Decision | null>,
  options: { by?: string; basis?: Current; saveState?: boolean } = {},
): Promise<LedgerEntry | null> {
  const landed = await appendEntry(store, d, env, decide, options);
  if (landed !== null && options.saveState !== false)
    await saveState(store, d, env, landed.now);
  return landed?.entry ?? null;
}

/** `append`, answering the environment after the entry as well. */
export async function appendEntry(
  store: Store,
  d: string,
  env: string,
  decide: (now: Current) => Decision | null | Promise<Decision | null>,
  options: { by?: string; basis?: Current } = {},
): Promise<{ entry: LedgerEntry; now: Current } | null> {
  const op = randomUUID();
  let basis = options.basis;
  for (let attempt = 0; attempt < 50; attempt++) {
    const now = basis ?? (await current(store, d, env));
    basis = undefined;
    const decision = await decide(now);
    if (decision === null) return null;
    const entry: LedgerEntry = {
      n: now.seq + 1,
      prev: now.hash,
      op,
      at: new Date().toISOString(),
      by: options.by ?? who(),
      ...(decision.why === undefined ? {} : { why: decision.why }),
      transition: decision.transition,
      state: decision.state,
    };
    const bytes = toJson(entry);
    if (
      await store.put(keys.ledgerEntry(d, env, entry.n), bytes, {
        ifAbsent: true,
      })
    )
      return {
        entry,
        now: { seq: entry.n, hash: hashOf(bytes), state: entry.state },
      };
    const ours = await readEntryBytes(store, d, env, entry.n);
    if (ours !== null && parse<LedgerEntry>(ours).op === op) {
      const landed = parse<LedgerEntry>(ours);
      return {
        entry: landed,
        now: { seq: landed.n, hash: hashOf(ours), state: landed.state },
      };
    }
  }
  throw new LedgerError(`${d}/${env}: the ledger kept moving; retry`);
}

/** The newest `last` entries, oldest first. */
export async function entries(
  store: Store,
  d: string,
  env: string,
  last?: number,
): Promise<LedgerEntry[]> {
  const { seq } = await current(store, d, env);
  const out: LedgerEntry[] = [];
  for (
    let n = last === undefined ? 1 : Math.max(1, seq - last + 1);
    n <= seq;
    n++
  ) {
    const bytes = await readEntryBytes(store, d, env, n);
    if (bytes !== null) out.push(parse<LedgerEntry>(bytes));
  }
  return out;
}

/** Checks the whole chain: every entry follows the one before it. */
export async function verify(
  store: Store,
  d: string,
  env: string,
): Promise<{ entries: number }> {
  let hash: string | null = null;
  let n = 0;
  for (;;) {
    const bytes = await readEntryBytes(store, d, env, n + 1);
    if (bytes === null) return { entries: n };
    const entry = parse<LedgerEntry>(bytes);
    if (entry.n !== n + 1 || entry.prev !== hash)
      throw new LedgerError(
        `${d}/${env}: ledger entry ${n + 1} does not follow entry ${n}`,
      );
    hash = hashOf(bytes);
    n += 1;
  }
}
