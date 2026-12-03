// Changes without a release (spike 11): `bunx cell flags set`,
// `bunx cell settings set`, `bunx cell namespace set`, `bunx cell live rollback`.
//
// Three tiers:
// 1. **Behaviour, instant.** Flags (rollout, targets, kill switch) and typed
//    settings (a value, or a rollout of a new one). A setting's value is
//    validated against the JSON Schema the release's manifest recorded for
//    it (Typia emits it from the setting's type) before it is stored; the CLI
//    never runs release code (spike 12).
// 2. **Operational knobs, instant and audited.** A namespace's `limits` only
//    (memory, CPU, idle eviction, cells per process, in-flight caps): they
//    cannot widen what code may do.
// 3. **Permissions, release only.** Outbound hosts, callers, services,
//    databases, object stores: no runtime override exists; they change with a
//    deploy (`release.ts`).
//
// Every change is one entry in the environment's ledger (`ledger.ts`), which
// carries the full values after it, so `live rollback` restores an earlier
// version as a new one. Nodes follow the environment's state and push the
// values to every process; a cell reads the new values on its next call.
// Settings are never secrets: they are stored in clear and shown in
// `cell status`.

import { Validator } from '@cfworker/json-schema';
import type { FlagState, SettingSchema, SettingState } from '../cell/cell';
import {
  append,
  type CellCopy,
  type CellRetirement,
  type CellStop,
  type Current,
  type Decision,
  type Config,
  current,
  emptyConfig,
  entries,
  type DebugSession,
  type EnvironmentSwitches,
  type LimitName,
  OVERRIDABLE_LIMITS,
  who,
} from './ledger';
import type { ReleaseRecord } from './release';
import { keys, readJson, type Store } from './store';

export class LiveChangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveChangeError';
  }
}

export async function currentLive(
  store: Store,
  d: string,
  env: string,
): Promise<Config> {
  return (await current(store, d, env)).state.config;
}

type Values = Omit<Config, 'version' | 'at' | 'by'>;
type Change = { values: Values; record: unknown; rollbackTo?: number };

/**
 * Appends a config change. `change` sees the values and the head release as
 * they are when the entry is written, so two writers at once each apply to
 * the other's result instead of one overwriting the other.
 */
async function commit(
  store: Store,
  d: string,
  env: string,
  change: (before: Config, release: ReleaseRecord) => Change,
  options: Dry = {},
): Promise<Config> {
  const decide = async (now: Current): Promise<Decision> => {
    if (now.state.head === null)
      throw new LiveChangeError(`${d}/${env} has no release: deploy first`);
    const release = await readJson<ReleaseRecord>(
      store,
      keys.release(d, now.state.head),
    );
    if (release === null)
      throw new LiveChangeError(`release ${now.state.head} has no record`);
    const before = now.state.config;
    const { values, record, rollbackTo } = change(before, release);
    const config: Config = {
      ...values,
      version: before.version + 1,
      at: new Date().toISOString(),
      by: who(),
    };
    return {
      transition:
        rollbackTo === undefined
          ? { kind: 'config', change: record }
          : { kind: 'config-rollback', to: rollbackTo },
      state: { ...now.state, config },
    };
  };
  // A dry run decides against the ledger as it is and writes nothing: what
  // would refuse the change refuses it here too.
  if (options.dryRun === true)
    return (await decide(await current(store, d, env))).state.config;
  const entry = await append(store, d, env, decide);
  if (entry === null) throw new LiveChangeError('the change was not written');
  return entry.state.config;
}

/** `--dry-run`: the change is decided and checked, and not written. */
export type Dry = { dryRun?: boolean };

export async function setFlag(
  store: Store,
  d: string,
  env: string,
  name: string,
  change: FlagState,
): Promise<Config> {
  if (
    change.rollout !== undefined &&
    !(change.rollout >= 0 && change.rollout <= 100)
  )
    throw new LiveChangeError('a rollout is 0-100');
  return commit(store, d, env, (before, release) => {
    if (release.manifest.flags[name] === undefined)
      throw new LiveChangeError(
        `flag ${name} is not declared by release ${release.release}`,
      );
    return {
      values: {
        ...before,
        flags: {
          ...before.flags,
          [name]: { ...before.flags[name], ...change },
        },
      },
      record: { flag: name, set: change },
    };
  });
}

/**
 * The setting's JSON Schema from the release's manifest, as a validator. The
 * root schema carries the components its `$ref`s (`#/components/schemas/...`)
 * point into.
 */
export function settingSchemaValidator(
  schema: SettingSchema,
): (value: unknown) => { valid: true } | { valid: false; errors: string[] } {
  const validator = new Validator(
    { ...schema.schema, components: schema.components ?? {} },
    '2020-12',
    false,
  );
  return (value) => {
    const result = validator.validate(value);
    return result.valid
      ? { valid: true }
      : {
          valid: false,
          errors: result.errors.map((e) => `${e.instanceLocation}: ${e.error}`),
        };
  };
}

/**
 * `settings set <name> key=value ...`: the given fields over the current
 * value (or the default), validated against the code's schema. With
 * `rollout`, the new value goes to that share of subjects only.
 */
export async function setSetting(
  store: Store,
  d: string,
  env: string,
  name: string,
  fields: Record<string, unknown>,
  options: { rollout?: number; replace?: boolean } = {},
): Promise<Config> {
  if (
    options.rollout !== undefined &&
    !(options.rollout >= 0 && options.rollout <= 100)
  )
    throw new LiveChangeError('a rollout is 0-100');
  return commit(store, d, env, (before, release) => {
    const declared = release.manifest.settings[name];
    if (declared === undefined)
      throw new LiveChangeError(
        `setting ${name} is not declared by release ${release.release}`,
      );
    const now = before.settings[name];
    const base =
      options.replace === true ? {} : (now?.value ?? declared.default);
    const candidate =
      typeof base === 'object' && base !== null && !Array.isArray(base)
        ? { ...base, ...fields }
        : (fields.value ?? fields);
    const checked = settingSchemaValidator(declared.schema)(candidate);
    if (!checked.valid)
      throw new LiveChangeError(
        `setting ${name}: the value does not validate against the release's schema: ${checked.errors.join('; ').slice(0, 500)}`,
      );
    const state: SettingState =
      options.rollout === undefined
        ? { value: candidate }
        : {
            ...(now?.value === undefined ? {} : { value: now.value }),
            rollout: { percent: options.rollout, value: candidate },
          };
    return {
      values: { ...before, settings: { ...before.settings, [name]: state } },
      record: { setting: name, set: state },
    };
  });
}

/** `namespace set <ns> limits.<name>=<n> ...`: limits only (tier 2); anything else is a release. */
export async function setNamespaceLimits(
  store: Store,
  d: string,
  env: string,
  namespace: string,
  assignments: Record<string, string>,
): Promise<Config> {
  const limits: Partial<Record<LimitName, number>> = {};
  for (const [path, raw] of Object.entries(assignments)) {
    const name = path.startsWith('limits.')
      ? path.slice('limits.'.length)
      : null;
    if (
      name === null ||
      !(OVERRIDABLE_LIMITS as readonly string[]).includes(name)
    )
      throw new LiveChangeError(
        `${path}: only a namespace's limits change without a release (${OVERRIDABLE_LIMITS.map((l) => `limits.${l}`).join(', ')}); permissions change with a deploy`,
      );
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0)
      throw new LiveChangeError(`${path}: a limit is a positive number`);
    limits[name as LimitName] = value;
  }
  return commit(store, d, env, (before, release) => {
    if (release.manifest.namespaces[namespace] === undefined)
      throw new LiveChangeError(
        `namespace ${namespace} is not declared by release ${release.release}`,
      );
    const namespaces = {
      ...before.namespaces,
      [namespace]: {
        limits: { ...before.namespaces[namespace]?.limits, ...limits },
      },
    };
    return { values: { ...before, namespaces }, record: { namespace, limits } };
  });
}

/** `live rollback [--to N]`: restores config version N (default: the one before) as a new version. */
export async function rollbackLive(
  store: Store,
  d: string,
  env: string,
  to?: number,
): Promise<Config> {
  const log = await entries(store, d, env);
  return commit(store, d, env, (before) => {
    const target = to ?? before.version - 1;
    if (target < 0 || target >= before.version)
      throw new LiveChangeError(`no live version ${target} to roll back to`);
    const restored =
      target === 0
        ? emptyConfig()
        : log.findLast((entry) => entry.state.config.version === target)?.state
            .config;
    if (restored === undefined)
      throw new LiveChangeError(`live version ${target} is missing`);
    return {
      values: {
        flags: restored.flags,
        settings: restored.settings,
        namespaces: restored.namespaces,
        ...(restored.environment === undefined
          ? {}
          : { environment: restored.environment }),
      },
      record: { rollbackTo: target },
      rollbackTo: target,
    };
  });
}

/** `env set [--paused true|false] [--effects on|off] [--effects-allow host,...]` (spike 12). */
/**
 * A cell of environment `env` of `d` has the scope `TYPE:d$env$KEY` (the
 * key as the cell's code named it, `cell cells list` shows it). Nodes match
 * a stop or a retirement by the whole scope, so one written for another
 * shape (`TYPE:KEY`) would be recorded and stop nothing.
 */
export function scopeOf(verb: string, d: string, env: string, scope: string) {
  const colon = scope.indexOf(':');
  if (colon <= 0 || !scope.slice(colon + 1).startsWith(`${d}$${env}$`))
    throw new LiveChangeError(
      `${verb}: ${scope} is not a cell of ${d}/${env}: its scope is TYPE:${d}$${env}$KEY`,
    );
}

/**
 * `cell stop SCOPE`: the cell does not run, on any node, until `startCell`
 * (or for `forMs`). The node that runs it puts it to sleep once what it is
 * doing has ended; callers are answered `CELL_STOPPED` with the reason; its
 * alarm stays armed and fires when it may run again. The stop is one entry
 * in the environment's ledger, like every change without a release.
 */
export async function stopCell(
  store: Store,
  d: string,
  env: string,
  scope: string,
  stop: { reason: string; forMs?: number },
  options: Dry = {},
): Promise<Config> {
  if (stop.reason.trim() === '')
    throw new LiveChangeError('stop: say why (--reason)');
  scopeOf('stop', d, env, scope);
  return commit(
    store,
    d,
    env,
    (before) => {
      const entry: CellStop = {
        reason: stop.reason,
        by: who(),
        at: new Date().toISOString(),
        ...(stop.forMs === undefined
          ? {}
          : { untilMs: Date.now() + stop.forMs }),
      };
      return {
        values: { ...before, stopped: { ...before.stopped, [scope]: entry } },
        record: { stop: { scope, ...entry } },
      };
    },
    options,
  );
}

/** `cell start SCOPE`: removes the stop. The cell wakes at its next call, or when its alarm is next tried. */
export async function startCell(
  store: Store,
  d: string,
  env: string,
  scope: string,
  options: Dry = {},
): Promise<Config> {
  return commit(
    store,
    d,
    env,
    (before) => {
      if (before.stopped?.[scope] === undefined)
        throw new LiveChangeError(`${scope} is not stopped`);
      const { [scope]: _removed, ...stopped } = before.stopped;
      return { values: { ...before, stopped }, record: { start: { scope } } };
    },
    options,
  );
}

export async function setEnvironment(
  store: Store,
  d: string,
  env: string,
  change: EnvironmentSwitches,
): Promise<Config> {
  return commit(store, d, env, (before) => ({
    values: { ...before, environment: { ...before.environment, ...change } },
    record: { environment: change },
  }));
}

/** `cell dev debug`: the environment's debugging session begins (or replaces the one it had). */
export async function openDebugSession(
  store: Store,
  d: string,
  env: string,
  session: DebugSession,
): Promise<Config> {
  return commit(store, d, env, (before) => ({
    values: {
      ...before,
      environment: { ...before.environment, debug: session },
    },
    record: { debug: { opened: { until: session.until, by: session.by } } },
  }));
}

/**
 * The session `tokenSha256` names ends, if it is still the environment's:
 * one that another `cell dev debug` replaced is that one's to end. Answers
 * whether it ended.
 */
export async function endDebugSession(
  store: Store,
  d: string,
  env: string,
  tokenSha256: string,
): Promise<boolean> {
  try {
    await commit(store, d, env, (before) => {
      if (before.environment?.debug?.tokenSha256 !== tokenSha256)
        throw new LiveChangeError("the session is not the environment's");
      const { debug: _ended, ...environment } = before.environment;
      return {
        values: { ...before, environment },
        record: { debug: { ended: true } },
      };
    });
    return true;
  } catch (error) {
    if (error instanceof LiveChangeError) return false;
    throw error;
  }
}

/**
 * `cell retire SCOPE`: the cell does not run, on any node, and is not
 * expected back. As a stop, it is one entry in the environment's ledger and
 * every node refuses the cell before anything is claimed for it (callers
 * get `CELL_RETIRED` and the reason). Its data stays until `purgeCell`.
 */
export async function retireCell(
  store: Store,
  d: string,
  env: string,
  scope: string,
  retirement: {
    reason: string;
    alarms: 'dropped' | 'kept';
    alarmsKeptBecause?: string;
  },
  options: Dry = {},
): Promise<Config> {
  if (retirement.reason.trim() === '')
    throw new LiveChangeError('retire: say why (--reason)');
  scopeOf('retire', d, env, scope);
  return commit(
    store,
    d,
    env,
    (before) => {
      if (before.retired?.[scope] !== undefined)
        throw new LiveChangeError(`${scope} is already retired`);
      const entry: CellRetirement = {
        reason: retirement.reason,
        by: who(),
        at: new Date().toISOString(),
        alarms: retirement.alarms,
        ...(retirement.alarmsKeptBecause === undefined
          ? {}
          : { alarmsKeptBecause: retirement.alarmsKeptBecause }),
      };
      return {
        values: { ...before, retired: { ...before.retired, [scope]: entry } },
        record: { retire: { scope, ...entry } },
      };
    },
    options,
  );
}

/** `cell unretire SCOPE`: removes the retirement of a cell whose data is still there. Alarms it dropped do not come back. */
export async function unretireCell(
  store: Store,
  d: string,
  env: string,
  scope: string,
  options: Dry = {},
): Promise<Config> {
  return commit(
    store,
    d,
    env,
    (before) => {
      const entry = before.retired?.[scope];
      if (entry === undefined)
        throw new LiveChangeError(`${scope} is not retired`);
      if (entry.purgedAt !== undefined)
        throw new LiveChangeError(
          `${scope} was purged at ${entry.purgedAt}: its data is gone (\`cell reuse\` gives the id to a new cell)`,
        );
      const { [scope]: _removed, ...retired } = before.retired ?? {};
      return {
        values: { ...before, retired },
        record: { unretire: { scope } },
      };
    },
    options,
  );
}

/** Marks a retired cell purged, once its objects are gone (`cli/retire.ts`). */
export async function markCellPurged(
  store: Store,
  d: string,
  env: string,
  scope: string,
  removed: { objects: number },
): Promise<Config> {
  return commit(store, d, env, (before) => {
    const entry = before.retired?.[scope];
    if (entry === undefined)
      throw new LiveChangeError(`${scope} is not retired`);
    const purgedAt = entry.purgedAt ?? new Date().toISOString();
    return {
      values: {
        ...before,
        retired: { ...before.retired, [scope]: { ...entry, purgedAt } },
      },
      record: { purge: { scope, ...removed } },
    };
  });
}

/** `cell reuse SCOPE`: gives a purged cell's id back: the next call to it starts a new, empty cell. */
export async function reuseCell(
  store: Store,
  d: string,
  env: string,
  scope: string,
  options: Dry = {},
): Promise<Config> {
  return commit(
    store,
    d,
    env,
    (before) => {
      const entry = before.retired?.[scope];
      if (entry === undefined)
        throw new LiveChangeError(`${scope} is not retired`);
      if (entry.purgedAt === undefined)
        throw new LiveChangeError(
          `${scope} still has its data: \`cell unretire\` brings it back as it was, \`cell purge\` removes it`,
        );
      const { [scope]: _removed, ...retired } = before.retired ?? {};
      // (A copy that seeded the purged cell does not seed the new one.)
      const { [scope]: _copy, ...copies } = before.copies ?? {};
      return {
        values: { ...before, retired, copies },
        record: { reuse: { scope } },
      };
    },
    options,
  );
}

/**
 * Records a copy of another environment's cell for `scope` (`cli/copy.ts`
 * has put its bytes in the bucket): a node seeds the cell from it the
 * first time it starts it. With `hold`, the cell is stopped in the same
 * entry, so no node starts it before an operator says so.
 */
export async function recordCopy(
  store: Store,
  d: string,
  env: string,
  scope: string,
  copy: Omit<CellCopy, 'by' | 'at'>,
  hold: string | null,
  options: Dry = {},
): Promise<Config> {
  return commit(
    store,
    d,
    env,
    (before) => {
      if (before.copies?.[scope] !== undefined)
        throw new LiveChangeError(
          `${scope} already has a copy recorded (of ${before.copies[scope].from})`,
        );
      if (before.retired?.[scope] !== undefined)
        throw new LiveChangeError(`${scope} is retired in ${env}`);
      const at = new Date().toISOString();
      const entry: CellCopy = { ...copy, by: who(), at };
      return {
        values: {
          ...before,
          copies: { ...before.copies, [scope]: entry },
          ...(hold === null
            ? {}
            : {
                stopped: {
                  ...before.stopped,
                  [scope]: { reason: hold, by: who(), at },
                },
              }),
        },
        record: { copy: { scope, ...entry, held: hold !== null } },
      };
    },
    options,
  );
}
