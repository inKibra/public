/**
 * Resumable, budget-bounded stored-model upgrades.
 *
 * A model declared with an `upgrade` converts its rows still stored at
 * `fromVersion` one bounded step at a time. Each step walks a keyset cursor
 * over those rows in `(created, id)` order through the framework's
 * `(type, version, created)` index, converts each row in its own short CAS
 * transaction and stops at its row or byte bound. The cursor lives in a
 * DAL-owned marker row in the same collection, so a step resumes after a
 * restart and moves past rows it rejects instead of selecting them again.
 * Soft-deleted rows convert too, and stay deleted: a tombstone that guards a
 * key (a HealthKit sample deleted on the device) must stay visible to reads at
 * the current version. When a pass reaches the end and no row, live or
 * deleted, remains at `fromVersion`, the marker records completion: the proof
 * that the declaration's upgrade can be deleted.
 */
import { defineError, type ErrorDescriptorType } from '@inkibra/error-base';
import { Operators } from '@inkibra/filters';
import type { Logger } from '@inkibra/logger';
import { err, ok, type Result } from 'neverthrow';
import type { ModelBase } from './collection-builder';
import type { DbResult } from './db-result';
import type {
  Cas,
  DalFilter,
  DateTime,
  Driver,
  Transaction,
  TypedObjectBase,
} from './driver';
import {
  DALErrors,
  isDbCasConflict,
  isRetryableTransactionError,
  type DbQueryError,
} from './error-codes';
import { currentReadBudget, utf8ByteLength } from './read-safety';

/** Why a stored conversion left one row at its old version. */
export const UpgradeRowRejected = defineError<
  'DAL_UPGRADE_ROW_REJECTED',
  { readonly reason: string }
>('DAL_UPGRADE_ROW_REJECTED').message<'Stored row upgrade rejected'>();
export type UpgradeRowRejected = ErrorDescriptorType<typeof UpgradeRowRejected>;

/** What a cross-record conversion runs in: the row's own transaction. */
export type UpgradeConversionContext = {
  readonly logger: Logger;
  /** Bind any collection of the same database to it (`collection.bind(tx)`). */
  readonly tx: Transaction;
};

/**
 * Bounds of one step. `maxBytes` is checked against the invocation's read
 * budget (or, without one, the rows the step itself read) before each row,
 * so a step can exceed it by the last row and what its conversion read.
 */
export type UpgradeLimits = {
  readonly maxRows: number;
  readonly maxBytes: number;
};

export type ModelUpgradeState =
  /** The model declares no upgrade. */
  | 'none'
  /** Rows may remain at the old version; another step continues. */
  | 'in-progress'
  /** No row, live or deleted, remains at the old version; the marker records when. */
  | 'complete'
  /**
   * A full pass converted nothing and rows remain: each was rejected (see
   * the step's `rejected`) and needs a person. A later step walks once more.
   */
  | 'stalled';

export type ModelUpgradeStep = {
  readonly model: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly state: ModelUpgradeState;
  /** Rows this step converted. */
  readonly converted: number;
  /** Rows this step left at the old version, and why. */
  readonly rejected: readonly {
    readonly id: string;
    readonly reason: string;
  }[];
  /** Rows a concurrent write changed first; the next pass retries them. */
  readonly conflicts: number;
  /** Live rows still at the old version, counted when a pass ends. */
  readonly remaining?: number;
  /** Old rows this step read, converted or not. */
  readonly rowsRead: number;
  /** Bytes this step read: its rows and what their conversions read. */
  readonly bytesRead: number;
};

export type ModelUpgradeStatus = {
  readonly model: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly state: ModelUpgradeState;
  /** Rows converted over every step so far. */
  readonly converted: number;
  /** Live rows still at the old version (an indexed count). */
  readonly remaining: number;
  readonly completed?: DateTime;
};

/** One model's stored upgrade, on a connection-bound handle. */
export type ModelUpgradeHandle = {
  step(
    logger: Logger,
    limits: UpgradeLimits,
  ): Promise<DbResult<ModelUpgradeStep>>;
  status(logger: Logger): Promise<DbResult<ModelUpgradeStatus>>;
};

/** Every declared upgrade of one collection, stepped in declaration order. */
export type CollectionUpgradeHandle = {
  step(
    logger: Logger,
    limits: UpgradeLimits,
  ): Promise<DbResult<UpgradeStepReport>>;
  status(logger: Logger): Promise<DbResult<readonly ModelUpgradeStatus[]>>;
};

export type UpgradeStepReport = {
  readonly steps: readonly ModelUpgradeStep[];
  /** Some upgrade is still in progress: schedule another step. */
  readonly more: boolean;
};

/** The DAL-owned row recording one model upgrade's progress. */
export const UPGRADE_MARKER_TYPE = 'dal-upgrade';

export type UpgradeMarker = TypedObjectBase & {
  readonly type: typeof UPGRADE_MARKER_TYPE;
  readonly version: 0;
  readonly model: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  /** The last row this pass reached. Absent: the pass starts from the beginning. */
  readonly cursor?: { readonly created: DateTime; readonly id: string };
  readonly converted: number;
  /** What the current pass did, to tell a stalled pass from a progressing one. */
  readonly pass: { readonly converted: number; readonly conflicts: number };
  readonly stalled?: { readonly remaining: number; readonly at: DateTime };
  readonly completed?: DateTime;
};

/** The stored conversion of one model, as the collection builder retains it. */
export type StoredModelUpgrade = {
  readonly fromVersion: number;
  readonly fromDiscriminator: (data: unknown) => boolean;
  readonly transform: (old: ModelBase) => ModelBase;
  readonly convert?: (
    old: ModelBase,
    context: UpgradeConversionContext,
  ) => Promise<Result<ModelBase, UpgradeRowRejected | DbQueryError>>;
};

export function upgradeMarkerId(type: string, fromVersion: number): string {
  return `${UPGRADE_MARKER_TYPE}:${type}@${fromVersion}`;
}

/** Rows a step selects per page: ids only, so a page costs little. */
const PAGE_SIZE = 50;

/** Spend of one step so far, against its limits. */
class StepSpend {
  private rows = 0;
  private ownBytes = 0;
  private readonly budgetStart = currentReadBudget()?.usage.returnedBytes;

  constructor(private readonly limits: UpgradeLimits) {}

  get rowsLeft(): number {
    return this.limits.maxRows - this.rows;
  }

  get bytes(): number {
    const budget = currentReadBudget();
    const measured =
      budget === undefined || this.budgetStart === undefined
        ? 0
        : budget.usage.returnedBytes - this.budgetStart;
    return Math.max(measured, this.ownBytes);
  }

  get exhausted(): boolean {
    return (
      this.rows >= this.limits.maxRows || this.bytes >= this.limits.maxBytes
    );
  }

  /**
   * Every row a step attempts counts against `maxRows`, whatever its outcome:
   * a read that fails on a concurrent write still advances the cursor.
   */
  attempt(): void {
    this.rows += 1;
  }

  /** The bytes of a row the step read. */
  charge(row: ModelBase): void {
    this.ownBytes += utf8ByteLength(JSON.stringify(row));
  }

  /** A nested step's spend, for limits shared across models. */
  add(step: Pick<ModelUpgradeStep, 'rowsRead' | 'bytesRead'>): void {
    this.rows += step.rowsRead;
    this.ownBytes += step.bytesRead;
  }

  get rowsRead(): number {
    return this.rows;
  }

  /** What is left of these limits, for the next model in the same step. */
  remaining(): UpgradeLimits {
    return {
      maxRows: Math.max(0, this.rowsLeft),
      maxBytes: Math.max(0, this.limits.maxBytes - this.bytes),
    };
  }
}

async function readMarker(
  logger: Logger,
  driver: Driver,
  collection: string,
  id: string,
): Promise<DbResult<StoredMarker | undefined>> {
  const found = await driver.get<TypedObjectBase>(logger, collection, id);
  if (found.isErr()) return err(found.error);
  const stored = found.value.value?.value;
  if (stored === undefined) return ok({ value: undefined });
  const cas = found.value.value?.cas;
  const { validateUpgradeMarker } = await import('./model-upgrade.schemas');
  const marker = validateUpgradeMarker(stored);
  if (!marker.success)
    return err(
      DALErrors.dbQuery(
        `Upgrade marker ${collection}/${id} is not a marker: ${marker.errors
          .slice(0, 3)
          .map((error) => error.path)
          .join(', ')}`,
      ),
    );
  return ok({ value: { marker: marker.data, cas } });
}

type StoredMarker = { readonly marker: UpgradeMarker; readonly cas?: Cas };

/**
 * Writes the marker over the version this step read. Two steps of one upgrade
 * can run at once (two hosts, or a retry beside a slow step). Each converted
 * row is already committed under its own CAS, so a step that loses the marker
 * race keeps the other step's marker (its cursor and pass) and adds only the
 * rows it converted. Cursors are hints: a converted row is no longer old, and
 * completion is decided by a recount, never by a cursor.
 */
async function writeMarker(
  logger: Logger,
  driver: Driver,
  collection: string,
  marker: UpgradeMarker,
  read: StoredMarker | undefined,
  convertedThisStep: number,
): Promise<DbResult<void>> {
  let next = marker;
  let cas = read?.cas;
  for (let attempt = 0; attempt < 3; attempt++) {
    const value = { ...next, modified: new Date().toISOString() };
    // No marker when this step read: create it, so a step that created one
    // meanwhile makes this a conflict instead of being overwritten.
    const written =
      cas === undefined
        ? await driver.insert(logger, collection, value)
        : await driver.upsert(logger, collection, value, { cas });
    if (written.isOk()) return ok({ value: undefined });
    const fresh = await readMarker(logger, driver, collection, marker.id);
    if (fresh.isErr()) return err(fresh.error);
    const other = fresh.value.value;
    const conflicted =
      isDbCasConflict(written.error) ||
      (cas === undefined && other !== undefined);
    if (!conflicted) return err(written.error);
    if (other === undefined) continue;
    cas = other.cas;
    next = {
      ...other.marker,
      converted: other.marker.converted + convertedThisStep,
      // A recount found nothing old: that holds whatever the other step saw.
      ...(marker.completed === undefined
        ? {}
        : { completed: marker.completed }),
    };
  }
  return err(
    DALErrors.dbQuery(
      `Upgrade marker ${collection}/${marker.id} kept changing under concurrent steps`,
      undefined,
      'cas-conflict',
    ),
  );
}

function newMarker(
  type: string,
  fromVersion: number,
  toVersion: number,
): UpgradeMarker {
  const now = new Date().toISOString();
  return {
    id: upgradeMarkerId(type, fromVersion),
    type: UPGRADE_MARKER_TYPE,
    version: 0,
    created: now,
    modified: now,
    model: type,
    fromVersion,
    toVersion,
    converted: 0,
    pass: { converted: 0, conflicts: 0 },
  };
}

/** Rows of `type` at `fromVersion` after `cursor`, in `(created, id)` order. */
function afterCursor(
  fromVersion: number,
  cursor: UpgradeMarker['cursor'],
): DalFilter {
  const version = { operator: Operators.EQUAL, value: fromVersion } as const;
  if (cursor === undefined) return { version };
  // Each branch is a range on the `(type, version, created)` index.
  return {
    $or: [
      {
        version,
        created: { operator: Operators.GREATER_THAN, value: cursor.created },
      },
      {
        version,
        created: { operator: Operators.EQUAL, value: cursor.created },
        id: { operator: Operators.GREATER_THAN, value: cursor.id },
      },
    ],
  };
}

/** Rows of `type` still stored at `fromVersion`, soft-deleted ones included. */
async function countOld(
  logger: Logger,
  driver: Driver,
  collection: string,
  type: string,
  fromVersion: number,
): Promise<DbResult<number>> {
  const counted = await driver.aggregate(logger, collection, type, {
    query: {
      filter: { version: { operator: Operators.EQUAL, value: fromVersion } },
      includeDeleted: true,
    },
    aggregate: { operation: 'count' },
  });
  if (counted.isErr()) return err(counted.error);
  const result = counted.value.value;
  return ok({ value: result.operation === 'count' ? result.value : 0 });
}

/**
 * Another writer reached the row first: a CAS mismatch, or PostgreSQL
 * refusing a serializable transaction (40001) or breaking a deadlock (40P01)
 * when two steps convert the same row. The row stays for the next pass.
 */
function isConcurrentWrite(error: DbQueryError): boolean {
  return isDbCasConflict(error) || isRetryableTransactionError(error);
}

type RowOutcome =
  | { readonly kind: 'converted' }
  | { readonly kind: 'skipped' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'rejected'; readonly reason: string };

/** Converts one row in its own transaction; `skipped` when it is no longer old. */
async function convertRow(
  logger: Logger,
  driver: Driver,
  collection: string,
  type: string,
  toVersion: number,
  upgrade: StoredModelUpgrade,
  id: string,
  spend: StepSpend,
): Promise<DbResult<RowOutcome>> {
  spend.attempt();
  await using tx = await driver.beginTransaction();
  const found = await tx.get<ModelBase>(logger, collection, id, {
    includeDeleted: true,
  });
  if (found.isErr())
    return isConcurrentWrite(found.error)
      ? ok({ value: { kind: 'conflict' } })
      : err(found.error);
  const stored = found.value.value;
  if (
    stored === undefined ||
    stored.value.type !== type ||
    stored.value.version !== upgrade.fromVersion
  )
    return ok({ value: { kind: 'skipped' } });
  spend.charge(stored.value);
  if (!upgrade.fromDiscriminator(stored.value))
    return ok({
      value: {
        kind: 'rejected',
        reason: 'the old model does not recognize the stored row',
      },
    });
  let current: ModelBase;
  if (upgrade.convert === undefined) {
    current = upgrade.transform(stored.value);
  } else {
    const converted = await upgrade.convert(stored.value, { logger, tx });
    if (converted.isErr()) {
      if (UpgradeRowRejected.is(converted.error))
        return ok({
          value: { kind: 'rejected', reason: converted.error.data.reason },
        });
      if (isConcurrentWrite(converted.error))
        return ok({ value: { kind: 'conflict' } });
      return err(converted.error);
    }
    current = converted.value;
  }
  const { deleted } = stored.value;
  const replaced = await tx.replace(
    logger,
    collection,
    stored.cas,
    {
      ...current,
      id: stored.value.id,
      type: stored.value.type,
      version: toVersion,
      created: stored.value.created,
      modified: new Date().toISOString(),
      ...(deleted === undefined ? {} : { deleted }),
    },
    { includeDeleted: true },
  );
  if (replaced.isErr()) {
    if (isConcurrentWrite(replaced.error))
      return ok({ value: { kind: 'conflict' } });
    return err(replaced.error);
  }
  const committed = await tx.commit();
  if (committed.isErr()) {
    // A concurrent writer won: the row stays for the next pass.
    logger.warn('Stored upgrade commit failed; retrying next pass', {
      collection,
      id,
      error: committed.error,
    });
    return ok({ value: { kind: 'conflict' } });
  }
  return ok({ value: { kind: 'converted' } });
}

/** One bounded step of one model's stored upgrade. */
export async function stepModelUpgrade(
  logger: Logger,
  driver: Driver,
  collection: string,
  type: string,
  toVersion: number,
  upgrade: StoredModelUpgrade,
  limits: UpgradeLimits,
): Promise<DbResult<ModelUpgradeStep>> {
  const markerId = upgradeMarkerId(type, upgrade.fromVersion);
  const read = await readMarker(logger, driver, collection, markerId);
  if (read.isErr()) return err(read.error);
  const stored = read.value.value;
  let marker =
    stored?.marker ?? newMarker(type, upgrade.fromVersion, toVersion);
  const base = {
    model: type,
    fromVersion: upgrade.fromVersion,
    toVersion,
  };
  if (marker.completed !== undefined) {
    // A writer still on the old release can store an old row after the
    // marker completed: recount, and reopen the upgrade when one appeared.
    const left = await countOld(
      logger,
      driver,
      collection,
      type,
      upgrade.fromVersion,
    );
    if (left.isErr()) return err(left.error);
    if (left.value.value === 0)
      return ok({
        value: {
          ...base,
          state: 'complete',
          converted: 0,
          rejected: [],
          conflicts: 0,
          remaining: 0,
          rowsRead: 0,
          bytesRead: 0,
        },
      });
    const { completed: _completed, cursor: _cursor, ...reopened } = marker;
    marker = reopened;
  }
  const spend = new StepSpend(limits);
  const rejected: { id: string; reason: string }[] = [];
  let converted = 0;
  let conflicts = 0;
  const finish = async (
    state: ModelUpgradeState,
    remaining?: number,
  ): Promise<DbResult<ModelUpgradeStep>> => {
    const written = await writeMarker(
      logger,
      driver,
      collection,
      marker,
      stored,
      converted,
    );
    if (written.isErr()) return err(written.error);
    return ok({
      value: {
        ...base,
        state,
        converted,
        rejected,
        conflicts,
        ...(remaining === undefined ? {} : { remaining }),
        rowsRead: spend.rowsRead,
        bytesRead: spend.bytes,
      },
    });
  };
  while (!spend.exhausted) {
    const page = await driver.select<ModelBase, 'id' | 'created'>(
      logger,
      collection,
      type,
      ['id', 'created'],
      {
        filter: afterCursor(upgrade.fromVersion, marker.cursor),
        includeDeleted: true,
        orderBy: [
          { field: 'created', direction: 'ASC' },
          { field: 'id', direction: 'ASC' },
        ],
        limit: Math.max(1, Math.min(PAGE_SIZE, spend.rowsLeft)),
      },
    );
    if (page.isErr()) return err(page.error);
    if (page.value.value.length === 0) {
      // The pass reached the end: count what is left.
      const remaining = await countOld(
        logger,
        driver,
        collection,
        type,
        upgrade.fromVersion,
      );
      if (remaining.isErr()) return err(remaining.error);
      const at = new Date().toISOString();
      const left = remaining.value.value;
      const { cursor: _cursor, stalled: _stalled, ...rest } = marker;
      if (left === 0) {
        marker = { ...rest, completed: at };
        return finish('complete', 0);
      }
      const progressed = marker.pass.converted > 0 || marker.pass.conflicts > 0;
      marker = {
        ...rest,
        pass: { converted: 0, conflicts: 0 },
        ...(progressed ? {} : { stalled: { remaining: left, at } }),
      };
      return finish(progressed ? 'in-progress' : 'stalled', left);
    }
    for (const row of page.value.value) {
      if (spend.exhausted) break;
      const outcome = await convertRow(
        logger,
        driver,
        collection,
        type,
        toVersion,
        upgrade,
        row.id,
        spend,
      );
      if (outcome.isErr()) {
        // Keep the progress made before the failure.
        const written = await writeMarker(
          logger,
          driver,
          collection,
          marker,
          stored,
          converted,
        );
        if (written.isErr())
          logger.warn('Upgrade marker write failed after a step error', {
            collection,
            error: written.error,
          });
        return err(outcome.error);
      }
      const result = outcome.value.value;
      if (result.kind === 'converted') converted += 1;
      if (result.kind === 'conflict') conflicts += 1;
      if (result.kind === 'rejected')
        rejected.push({ id: row.id, reason: result.reason });
      marker = {
        ...marker,
        cursor: { created: row.created, id: row.id },
        converted: marker.converted + (result.kind === 'converted' ? 1 : 0),
        pass: {
          converted:
            marker.pass.converted + (result.kind === 'converted' ? 1 : 0),
          conflicts:
            marker.pass.conflicts + (result.kind === 'conflict' ? 1 : 0),
        },
      };
    }
  }
  return finish('in-progress');
}

/** A model upgrade's recorded progress and its remaining rows. */
export async function modelUpgradeStatus(
  logger: Logger,
  driver: Driver,
  collection: string,
  type: string,
  toVersion: number,
  fromVersion: number,
): Promise<DbResult<ModelUpgradeStatus>> {
  const read = await readMarker(
    logger,
    driver,
    collection,
    upgradeMarkerId(type, fromVersion),
  );
  if (read.isErr()) return err(read.error);
  const marker = read.value.value?.marker;
  const remaining = await countOld(
    logger,
    driver,
    collection,
    type,
    fromVersion,
  );
  if (remaining.isErr()) return err(remaining.error);
  return ok({
    value: {
      model: type,
      fromVersion,
      toVersion,
      state:
        marker?.completed !== undefined && remaining.value.value === 0
          ? 'complete'
          : marker?.stalled !== undefined
            ? 'stalled'
            : 'in-progress',
      converted: marker?.converted ?? 0,
      remaining: remaining.value.value,
      ...(marker?.completed === undefined
        ? {}
        : { completed: marker.completed }),
    },
  });
}

/** Steps each upgrade in turn within one set of limits. */
export async function stepUpgrades(
  logger: Logger,
  upgrades: readonly Pick<ModelUpgradeHandle, 'step'>[],
  limits: UpgradeLimits,
): Promise<DbResult<UpgradeStepReport>> {
  const steps: ModelUpgradeStep[] = [];
  const spend = new StepSpend(limits);
  for (const upgrade of upgrades) {
    if (spend.exhausted) return ok({ value: { steps, more: true } });
    const stepped = await upgrade.step(logger, spend.remaining());
    if (stepped.isErr()) return err(stepped.error);
    const step = stepped.value.value;
    if (step.state === 'none') continue;
    steps.push(step);
    spend.add(step);
  }
  return ok({
    value: {
      steps,
      more: steps.some((step) => step.state === 'in-progress'),
    },
  });
}

/**
 * One bounded step over several collections' declared upgrades: what a host
 * runs per alarm or job until `more` is false.
 */
export async function runPendingUpgrades(
  logger: Logger,
  collections: readonly { readonly upgrade: CollectionUpgradeHandle }[],
  limits: UpgradeLimits,
): Promise<DbResult<UpgradeStepReport>> {
  const steps: ModelUpgradeStep[] = [];
  const spend = new StepSpend(limits);
  for (const { upgrade } of collections) {
    if (spend.exhausted) return ok({ value: { steps, more: true } });
    const stepped = await upgrade.step(logger, spend.remaining());
    if (stepped.isErr()) return err(stepped.error);
    for (const step of stepped.value.value.steps) {
      steps.push(step);
      spend.add(step);
    }
  }
  return ok({
    value: {
      steps,
      more: steps.some((step) => step.state === 'in-progress'),
    },
  });
}
