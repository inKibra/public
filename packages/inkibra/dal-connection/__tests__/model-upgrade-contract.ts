import type { Logger } from '@inkibra/logger';
import { err, ok } from 'neverthrow';
import type { DbResult } from '../db-result';
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../collection-builder';
import type { DalFilter, Driver } from '../driver';
import { DALErrors } from '../error-codes';
import { UpgradeRowRejected, runPendingUpgrades } from '../model-upgrade';
import { ReadBudget, STANDALONE_READ_BUDGET } from '../read-safety';
import {
  isUpgradeCallV0,
  isUpgradeCallV1,
  isUpgradeNoteV1,
  isUpgradeNoteV2,
} from './model-upgrade-contract.schemas';

/** A note before `body` replaced `text`. */
export type UpgradeNoteV1 = ModelBase & {
  type: 'NOTE';
  version: 1;
  text: string;
};
export type UpgradeNoteV2 = ModelBase & {
  type: 'NOTE';
  version: 2;
  body: string;
};
/** A call whose transcript was inline; the current call keeps it as rows. */
export type UpgradeCallV0 = ModelBase & {
  type: 'CALL';
  version: 0;
  transcript: string[];
};
export type UpgradeCallV1 = ModelBase & {
  type: 'CALL';
  version: 1;
  lines: number;
};
export type UpgradeFragment = ModelBase & {
  type: 'FRAGMENT';
  callId: string;
  text: string;
};

const keep = (filter: DalFilter) => filter;

const notes = (name: string) =>
  defineCollection(name)
    .addModel<
      UpgradeNoteV2,
      Record<never, never>,
      Record<never, never>,
      UpgradeNoteV1,
      readonly []
    >('NOTE', {
      version: 2,
      indexes: {},
      discriminator: isUpgradeNoteV2,
      upgrade: {
        fromVersion: 1,
        fromValueIndexes: [] as const,
        fromDiscriminator: isUpgradeNoteV1,
        transform: ({ text, ...old }) => ({ ...old, version: 2, body: text }),
        transformFilter: keep,
      },
    })
    .build();

const calls = (name: string) =>
  defineCollection(name)
    .addModel<
      UpgradeCallV1,
      Record<never, never>,
      Record<never, never>,
      UpgradeCallV0,
      readonly []
    >('CALL', {
      version: 1,
      indexes: {},
      discriminator: isUpgradeCallV1,
      upgrade: {
        fromVersion: 0,
        fromValueIndexes: [] as const,
        fromDiscriminator: isUpgradeCallV0,
        // Reads before the conversion see the call without its lines.
        transform: ({ transcript, ...old }) => ({
          ...old,
          version: 1,
          lines: transcript.length,
        }),
        convert: async ({ transcript, ...old }, { logger, tx }) => {
          if (transcript.includes('unreadable'))
            return err(
              UpgradeRowRejected.create('Stored row upgrade rejected', {
                reason: 'a transcript line is unreadable',
              }),
            );
          for (const [index, text] of transcript.entries()) {
            const fragment: UpgradeFragment = {
              id: `${old.id}:${index}`,
              type: 'FRAGMENT',
              version: 0,
              created: old.created,
              modified: old.created,
              callId: old.id,
              text,
            };
            const inserted = await tx.insert(logger, name, fragment);
            if (inserted.isErr()) return err(inserted.error);
          }
          return ok({ ...old, version: 1, lines: transcript.length });
        },
        transformFilter: keep,
      },
    })
    .addModel('FRAGMENT', {
      version: 0,
      indexes: {},
      discriminator: discriminatorByType<UpgradeFragment>('FRAGMENT'),
    })
    .build();

function unwrap<T>(result: DbResult<T, unknown>): T {
  if (result.isErr()) throw new Error(JSON.stringify(result.error));
  return result.value.value;
}

/** Rows stored at an old version, as a previous release wrote them. */
async function storeOld(
  logger: Logger,
  driver: Driver,
  collection: string,
  rows: readonly ModelBase[],
) {
  for (const row of rows) {
    const inserted = await driver.insert(logger, collection, row);
    if (inserted.isErr()) throw new Error(inserted.error.message);
  }
}

function note(id: string, created: string, text: string): UpgradeNoteV1 {
  return { id, type: 'NOTE', version: 1, created, modified: created, text };
}

/**
 * The stored-upgrade contract both drivers keep: resumable bounded steps, a
 * cursor past rejected rows, completion only when no live old row remains,
 * cross-record conversions in the row's own transaction, and the byte bound.
 */
export async function exerciseModelUpgrades(
  driver: Driver,
  logger: Logger,
  /**
   * Whether two steps can run at once. A Durable Object refuses a second
   * driver operation while a step's transaction is open, and its alarms run
   * one at a time, so it has no concurrent steps to reconcile.
   */
  options: { readonly concurrentSteps: boolean } = { concurrentSteps: true },
) {
  const collection = notes('upgrade_steps');
  await collection.initialize(logger, driver, { createIfNotExists: true });
  await storeOld(logger, driver, collection.name, [
    note('n1', '2026-10-01T00:00:00.000Z', 'one'),
    // Two rows share a timestamp: the cursor orders them by id.
    note('n2', '2026-10-02T00:00:00.000Z', 'two'),
    note('n3', '2026-10-02T00:00:00.000Z', 'three'),
    note('n4', '2026-10-03T00:00:00.000Z', 'four'),
    note('n5', '2026-10-04T00:00:00.000Z', 'five'),
    // Not a v1 note: the old discriminator rejects it.
    {
      id: 'n6',
      type: 'NOTE',
      version: 1,
      created: '2026-10-05T00:00:00.000Z',
      modified: '2026-10-05T00:00:00.000Z',
    },
    note('n7', '2026-10-06T00:00:00.000Z', 'seven'),
  ]);
  const deleted = note('n0', '2026-09-30T00:00:00.000Z', 'deleted');
  await storeOld(logger, driver, collection.name, [
    { ...deleted, deleted: '2026-10-01T00:00:00.000Z' },
  ]);
  const model = () => collection.bind(driver).models.NOTE;
  const inserted = await model().insert(logger, {
    id: 'n8',
    type: 'NOTE',
    body: 'current',
  });
  if (inserted.isErr()) throw new Error(inserted.error.message);

  const readBeforeStep = unwrap(await model().get(logger, 'n4'));
  const mixedRead = unwrap(await model().find(logger, { limit: 20 }));
  const limits = { maxRows: 3, maxBytes: 1024 * 1024 };
  const first = unwrap(await model().upgrade.step(logger, limits));
  // A fresh binding resumes from the stored cursor, as a restarted host does.
  const second = unwrap(await model().upgrade.step(logger, limits));
  const third = unwrap(await model().upgrade.step(logger, limits));
  const stalled = unwrap(await model().upgrade.step(logger, limits));
  const stalledStatus = unwrap(await model().upgrade.status(logger));
  // A person repairs the rejected row; the next pass converts it.
  const repaired = await driver.upsert(
    logger,
    collection.name,
    note('n6', '2026-10-05T00:00:00.000Z', 'six'),
  );
  if (repaired.isErr()) throw new Error(repaired.error.message);
  const completed = unwrap(await model().upgrade.step(logger, limits));
  const afterCompletion = unwrap(await model().upgrade.step(logger, limits));
  const status = unwrap(await model().upgrade.status(logger));
  // A writer still on the old release stores an old row after completion:
  // the next step reopens the upgrade and converts it.
  await storeOld(logger, driver, collection.name, [
    note('n9', '2026-10-07T00:00:00.000Z', 'late'),
  ]);
  const reopened = unwrap(await model().upgrade.step(logger, limits));
  // A tombstone converts in place: a current-version lookup that includes
  // deletions still finds it, as an importer's deleted-key guard does.
  const tombstones = unwrap(
    await model().find(logger, { includeDeleted: true, limit: 20 }),
  )
    .filter((row) => row.deleted !== undefined)
    .map((row) => ({ id: row.id, body: row.body }));
  const stored = [];
  for (const id of ['n1', 'n2', 'n3', 'n6', 'n7', 'n0']) {
    const row = unwrap(
      await driver.get<ModelBase & { body?: string }>(
        logger,
        collection.name,
        id,
        { includeDeleted: true },
      ),
    );
    stored.push({
      id,
      version: row?.value.version,
      body: row?.value.body,
      // Drivers spell the instant differently; compare it as an instant.
      deleted:
        row?.value.deleted === undefined
          ? undefined
          : new Date(row.value.deleted).toISOString(),
    });
  }

  // Two steps at once (two hosts, or a retry beside a slow step): the step
  // that loses the marker race adds its conversions to the other's marker.
  const concurrentFacts = options.concurrentSteps
    ? await raceSteps(driver, logger)
    : null;

  // Cross-record conversion, in the row's own transaction.
  const callCollection = calls('upgrade_calls');
  await callCollection.initialize(logger, driver, { createIfNotExists: true });
  const old = (id: string, transcript: string[]): UpgradeCallV0 => ({
    id,
    type: 'CALL',
    version: 0,
    created: `2026-10-0${id.length}T00:00:00.000Z`,
    modified: '2026-10-01T00:00:00.000Z',
    transcript,
  });
  await storeOld(logger, driver, callCollection.name, [
    old('c1', ['hello', 'world']),
    old('c22', ['unreadable']),
  ]);
  const callModels = () => callCollection.bind(driver).models;
  const unconverted = unwrap(await callModels().CALL.get(logger, 'c1'));
  const writeBack =
    unconverted === undefined
      ? undefined
      : await callModels().CALL.replace(logger, unconverted.value, {
          cas: unconverted.cas,
        });
  // Upserting that read back would stamp the current version on it as well.
  const upsertBack =
    unconverted === undefined
      ? undefined
      : await callModels().CALL.upsert(logger, unconverted.value);
  // A fresh value with no version over the same stored old row: refused by
  // the stored row's version, not the caller's.
  const versionlessUpsert = await callModels().CALL.upsert(logger, {
    id: 'c1',
    type: 'CALL',
    lines: 0,
  });
  const report = unwrap(
    await runPendingUpgrades(logger, [callCollection.bind(driver)], {
      maxRows: 10,
      maxBytes: 1024 * 1024,
    }),
  );
  const fragments = unwrap(
    await callModels().FRAGMENT.find(logger, {
      orderBy: { field: 'id', direction: 'ASC' },
    }),
  );
  const call = unwrap(await callModels().CALL.get(logger, 'c1'));

  // The byte bound stops a step after the row that crosses it.
  const large = notes('upgrade_bytes');
  await large.initialize(logger, driver, { createIfNotExists: true });
  await storeOld(
    logger,
    driver,
    large.name,
    ['b1', 'b2', 'b3'].map((id, index) =>
      note(id, `2026-10-0${index + 1}T00:00:00.000Z`, 'x'.repeat(4096)),
    ),
  );
  const ownBytes = unwrap(
    await large
      .bind(driver)
      .models.NOTE.upgrade.step(logger, { maxRows: 10, maxBytes: 4096 }),
  );
  const budget = new ReadBudget(STANDALONE_READ_BUDGET);
  const budgeted = await budget.runInvocation(async () =>
    unwrap(
      await large
        .bind(driver)
        .models.NOTE.upgrade.step(logger, { maxRows: 10, maxBytes: 4096 }),
    ),
  );

  return {
    readBeforeStep: {
      version: readBeforeStep?.value.version,
      body: readBeforeStep?.value.body,
    },
    mixedRead: mixedRead.map((row) => row.id).sort(),
    steps: [first, second, third, stalled, completed, afterCompletion].map(
      (step) => ({
        state: step.state,
        converted: step.converted,
        rejected: step.rejected.map((row) => row.id),
        remaining: step.remaining,
      }),
    ),
    stalledStatus: {
      state: stalledStatus.state,
      remaining: stalledStatus.remaining,
    },
    status: {
      state: status.state,
      converted: status.converted,
      remaining: status.remaining,
      completed: status.completed !== undefined,
    },
    reopened: { state: reopened.state, converted: reopened.converted },
    concurrent: concurrentFacts,
    tombstones,
    stored,
    calls: {
      readBeforeStep: {
        version: unconverted?.value.version,
        lines: unconverted?.value.lines,
      },
      writeBackRefused:
        writeBack !== undefined &&
        writeBack.isErr() &&
        writeBack.error.data.kind === 'invalid-query',
      upsertBackRefused:
        upsertBack !== undefined &&
        upsertBack.isErr() &&
        upsertBack.error.data.kind === 'invalid-query',
      versionlessUpsertRefused:
        versionlessUpsert.isErr() &&
        versionlessUpsert.error.data.kind === 'invalid-query',
      report: report.steps.map((step) => ({
        model: step.model,
        state: step.state,
        converted: step.converted,
        rejected: step.rejected,
      })),
      more: report.more,
      fragments: fragments.map((row) => [row.id, row.text]),
      call: {
        version: call?.value.version,
        lines: call?.value.lines,
        transcript: call !== undefined && 'transcript' in call.value,
      },
    },
    bytes: {
      own: { converted: ownBytes.converted, state: ownBytes.state },
      budgeted: { converted: budgeted.converted, state: budgeted.state },
    },
  };
}

/**
 * An Alfred-sized history (#1468): 900 rows of a versioned collection, 12
 * over 1 MB and each of those rewritten into 8 revisions, the rest about
 * 15 KB with 2. Each step runs as one cell invocation does, under
 * production's 16 MiB read budget enforced, with an 8 MiB step bound; the
 * upgrade completes in bounded steps that never exceed it.
 */
export async function exerciseAlfredSizedUpgrade(
  driver: Driver,
  logger: Logger,
) {
  const collection = defineCollection('upgrade_alfred', { versioned: true })
    .addModel<
      UpgradeNoteV2,
      Record<never, never>,
      Record<never, never>,
      UpgradeNoteV1,
      readonly []
    >('NOTE', {
      version: 2,
      indexes: {},
      discriminator: isUpgradeNoteV2,
      upgrade: {
        fromVersion: 1,
        fromValueIndexes: [] as const,
        fromDiscriminator: isUpgradeNoteV1,
        // Large notes keep only their head; the body is bounded.
        transform: ({ text, ...old }) => ({
          ...old,
          version: 2,
          body: text.slice(0, 4096),
        }),
        transformFilter: keep,
      },
    })
    .build();
  await collection.initialize(logger, driver, { createIfNotExists: true });
  const big = 'x'.repeat(1024 * 1024 + 1);
  const small = 'y'.repeat(15 * 1024);
  for (let index = 0; index < 900; index++) {
    const large = index < 12;
    const created = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
    const row = note(
      `n${String(index).padStart(4, '0')}`,
      created,
      large ? big : small,
    );
    const inserted = await driver.insert(logger, collection.name, row);
    if (inserted.isErr()) throw new Error(inserted.error.message);
    let cas = inserted.value.value.cas;
    for (let revision = 1; revision < (large ? 8 : 2); revision++) {
      const replaced = await driver.replace(logger, collection.name, cas, {
        ...row,
        text: `${row.text.slice(0, -1)}${revision}`,
      });
      if (replaced.isErr()) throw new Error(replaced.error.message);
      cas = replaced.value.value.cas;
    }
  }
  const limits = {
    rowsRead: 100_000,
    returnedBytes: 16 * 1024 * 1024,
    maxPageSize: 1_000,
  } as const;
  const steps: { converted: number; returnedBytes: number }[] = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    const budget = new ReadBudget(limits);
    const step = await budget.runInvocation(() =>
      collection.bind(driver).models.NOTE.upgrade.step(logger, {
        maxRows: 10_000,
        maxBytes: 8 * 1024 * 1024,
      }),
    );
    const value = unwrap(step);
    steps.push({
      converted: value.converted,
      returnedBytes: budget.usage.returnedBytes,
    });
    if (value.state !== 'in-progress') break;
  }
  const status = unwrap(
    await collection.bind(driver).models.NOTE.upgrade.status(logger),
  );
  return {
    steps: steps.length,
    converted: steps.reduce((sum, step) => sum + step.converted, 0),
    largestStepBytes: Math.max(...steps.map((step) => step.returnedBytes)),
    status: { state: status.state, remaining: status.remaining },
  };
}

/** Two steps race on one marker, then steps run until the upgrade completes. */
async function raceSteps(driver: Driver, logger: Logger) {
  const concurrent = notes('upgrade_concurrent');
  await concurrent.initialize(logger, driver, { createIfNotExists: true });
  await storeOld(
    logger,
    driver,
    concurrent.name,
    Array.from({ length: 6 }, (_, index) =>
      note(`k${index}`, `2026-10-0${index + 1}T00:00:00.000Z`, `k${index}`),
    ),
  );
  const concurrentModel = () => concurrent.bind(driver).models.NOTE;
  const racing = await Promise.all([
    concurrentModel().upgrade.step(logger, { maxRows: 3, maxBytes: 1 << 20 }),
    concurrentModel().upgrade.step(logger, { maxRows: 3, maxBytes: 1 << 20 }),
  ]);
  let racedConverted = racing
    .map((step) => unwrap(step).converted)
    .reduce((sum, count) => sum + count, 0);
  for (let pass = 0; pass < 6; pass++) {
    const step = unwrap(
      await concurrentModel().upgrade.step(logger, {
        maxRows: 10,
        maxBytes: 1 << 20,
      }),
    );
    racedConverted += step.converted;
    if (step.state === 'complete') break;
  }
  const racedStatus = unwrap(await concurrentModel().upgrade.status(logger));
  return {
    state: racedStatus.state,
    remaining: racedStatus.remaining,
    // The marker counts every row any step converted, once.
    converted: racedStatus.converted,
    stepsConverted: racedConverted,
  };
}

/**
 * A step whose row reads all fail on concurrent writes (PostgreSQL 40001)
 * still stops at `maxRows`: every attempted row counts, whatever its outcome.
 */
export async function exerciseConflictBound(driver: Driver, logger: Logger) {
  const collection = notes('upgrade_conflict_bound');
  await collection.initialize(logger, driver, { createIfNotExists: true });
  await storeOld(
    logger,
    driver,
    collection.name,
    Array.from({ length: 5 }, (_, index) =>
      note(`b${index}`, `2026-10-0${index + 1}T00:00:00.000Z`, `b${index}`),
    ),
  );
  const serializationFailure = DALErrors.dbQuery(
    'could not serialize access due to concurrent update',
    { code: '40001' },
  );
  const forward = <T extends object>(target: T, prop: string | symbol) => {
    const value: unknown = Reflect.get(target, prop);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  // Every transaction's point read fails as a concurrent writer's would.
  const conflicting = new Proxy(driver, {
    get(target, prop) {
      if (prop !== 'beginTransaction') return forward(target, prop);
      return async (...args: Parameters<Driver['beginTransaction']>) => {
        const tx = await target.beginTransaction(...args);
        return new Proxy(tx, {
          get(inner, innerProp) {
            if (innerProp === 'get')
              return async () => err(serializationFailure);
            return forward(inner, innerProp);
          },
        });
      };
    },
  });
  const step = unwrap(
    await collection
      .bind(conflicting)
      .models.NOTE.upgrade.step(logger, { maxRows: 2, maxBytes: 1 << 20 }),
  );
  return {
    state: step.state,
    rowsRead: step.rowsRead,
    conflicts: step.conflicts,
    converted: step.converted,
  };
}
