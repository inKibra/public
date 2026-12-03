import { describe, expect, test } from 'bun:test';
import type { TypedObjectBase } from './driver';
import { PGlite } from '@electric-sql/pglite';
import initLogger from '@inkibra/logger';
import { drizzle } from 'drizzle-orm/pglite';
import { DrizzleDriver } from './drivers/drizzle-driver';
import { DALErrors, isRetryableTransactionError } from './error-codes';
import { err, ok } from 'neverthrow';
import {
  createDriverTransactionRuntime,
  createStagedEffectContext,
  transactionBoundEffectOutcome,
} from './transaction-runtime';
describe('createStagedEffectContext', () => {
  test('records one succeeded outcome for a handled effect', async () => {
    const effects = createStagedEffectContext({
      'test.effect': async (intent) => ({
        status: 'succeeded',
        kind: intent.kind,
        preview: intent.preview,
        message: 'handled',
      }),
    });

    await effects.call({
      kind: 'test.effect',
      payload: { value: 1 },
      preview: 'Would run test effect',
    });
    await effects.flush();

    expect(effects.getPreviews()).toEqual([{ text: 'Would run test effect' }]);
    expect(effects.getOutcomes()).toEqual([
      {
        status: 'succeeded',
        kind: 'test.effect',
        preview: 'Would run test effect',
        message: 'handled',
      },
    ]);
  });

  test('records failed outcomes for missing and throwing handlers', async () => {
    const effects = createStagedEffectContext({
      'test.throw': async () => {
        throw new Error('boom');
      },
    });

    await effects.call({
      kind: 'test.missing',
      payload: {},
      preview: 'missing',
    });
    await effects.call({
      kind: 'test.throw',
      payload: {},
      preview: 'throwing',
    });
    await effects.flush();

    expect(effects.getOutcomes()).toEqual([
      {
        status: 'failed',
        kind: 'test.missing',
        preview: 'missing',
        message: 'No effect handler registered for kind "test.missing".',
      },
      {
        status: 'failed',
        kind: 'test.throw',
        preview: 'throwing',
        message: 'Effect handler for kind "test.throw" failed: boom',
      },
    ]);
  });
});
test('runs the production transaction lifecycle against a real PGlite transaction', async () => {
  const pglite = new PGlite();
  const driver = DrizzleDriver.fromDb({
    db: drizzle(pglite),
    driverType: 'pglite',
  });
  const logger = initLogger('transaction-runtime-lifecycle-test');
  await driver.ensureCollection(
    logger,
    { name: 'transaction-runtime-test', dals: [{ type: 'TX_TEST' }] },
    { createIfNotExists: true },
  );
  const calls: string[] = [];
  let participantCreations = 0;
  let deferredFlushes = 0;
  let failBeforeCommit = false;
  const runtime = createDriverTransactionRuntime({
    driver,
    logger,
    effectHandlers: {
      deferred: async () => {
        deferredFlushes += 1;
        calls.push('deferred-flush');
        return {
          status: 'succeeded',
          kind: 'deferred',
          preview: 'deferred',
          message: 'flushed',
        };
      },
    },
    participant: () => {
      participantCreations += 1;
      return {
        boundEffectHandlers: {
          bound: async (intent, scope) => {
            const callNumber = calls.filter((call) =>
              call.startsWith('bound:'),
            ).length;
            calls.push(`bound:${callNumber}`);
            if (callNumber === 0) {
              await scope.effects.call({
                kind: 'bound',
                payload: { step: 'reentrant' },
                preview: 'reentrant',
              });
            }
            return transactionBoundEffectOutcome({
              status: 'succeeded',
              kind: intent.kind,
              preview: intent.preview,
              message: 'bound',
            });
          },
        },
        beforeCommit: async (scope) => {
          calls.push('before-commit');
          if (failBeforeCommit) throw new Error('before-commit failed');
          await scope.effects.call({
            kind: 'bound',
            payload: { step: 'precommit' },
            preview: 'precommit',
          });
        },
        settle: async (arm) => {
          calls.push(`settle:${arm}`);
          if (arm === 'committed') throw new Error('settlement failed');
        },
      };
    },
  });

  try {
    const committed = await runtime.begin({ mode: 'commit' });
    await committed.effects.call({
      kind: 'bound',
      payload: { step: 'initial' },
      preview: 'initial',
    });
    await committed.effects.call({
      kind: 'deferred',
      payload: {},
      preview: 'deferred',
    });
    await expect(committed.commit()).rejects.toThrow('settlement failed');
    expect(calls).toEqual([
      'before-commit',
      'bound:0',
      'bound:1',
      'bound:2',
      'settle:committed',
      'deferred-flush',
    ]);
    await committed.rollback();
    expect(calls).toHaveLength(6);
    expect(deferredFlushes).toBe(1);
    expect(participantCreations).toBe(1);

    const preview = await runtime.begin({ mode: 'preview' });
    const previewInsert = await preview.tx.insert(
      logger,
      'transaction-runtime-test',
      {
        id: 'preview-write',
        type: 'TX_TEST',
        created: '2026-01-01T00:00:00.000Z',
        modified: '2026-01-01T00:00:00.000Z',
      },
    );
    expect(previewInsert.isOk()).toBe(true);
    await preview.effects.call({
      kind: 'deferred',
      payload: {},
      preview: 'preview',
    });
    await preview.commit();
    expect(participantCreations).toBe(2);
    expect(deferredFlushes).toBe(1);
    const previewRow = await driver.get<TypedObjectBase>(
      logger,
      'transaction-runtime-test',
      'preview-write',
    );
    expect(previewRow.isOk()).toBe(true);
    if (previewRow.isOk()) expect(previewRow.value.value).toBeUndefined();
    expect(calls.slice(6)).toEqual(['settle:rolled-back']);

    failBeforeCommit = true;
    const failed = await runtime.begin({ mode: 'commit' });
    await failed.effects.call({
      kind: 'deferred',
      payload: {},
      preview: 'rolled-back',
    });
    await expect(failed.commit()).rejects.toThrow('before-commit failed');
    expect(calls.at(-1)).toBe('settle:rolled-back');
    expect(deferredFlushes).toBe(1);
    expect(participantCreations).toBe(3);
  } finally {
    await pglite.close();
  }
});

describe('transact', () => {
  const collection = 'transact-test';
  const row = (id: string) => ({
    id,
    type: 'TX_TEST',
    created: '2026-01-01T00:00:00.000Z',
    modified: '2026-01-01T00:00:00.000Z',
  });

  async function setup() {
    const pglite = new PGlite();
    const driver = DrizzleDriver.fromDb({
      db: drizzle(pglite),
      driverType: 'pglite',
    });
    const logger = initLogger('transact-test');
    await driver.ensureCollection(
      logger,
      { name: collection, dals: [{ type: 'TX_TEST' }] },
      { createIfNotExists: true },
    );
    // A deferred trigger raises a genuine serialization failure at COMMIT for
    // the next scheduled attempts. Sequence calls survive the rollback.
    await pglite.exec(`
      CREATE SEQUENCE commit_conflict_calls;
      SELECT nextval('commit_conflict_calls');
      CREATE TABLE commit_conflicts_until (call bigint NOT NULL);
      INSERT INTO commit_conflicts_until VALUES (0);
      CREATE FUNCTION raise_commit_conflict() RETURNS trigger AS $$
      BEGIN
        IF nextval('commit_conflict_calls') <=
          (SELECT call FROM commit_conflicts_until) THEN
          RAISE EXCEPTION 'forced commit conflict' USING ERRCODE = '40001';
        END IF;
        RETURN NULL;
      END $$ LANGUAGE plpgsql;
      CREATE CONSTRAINT TRIGGER commit_conflict AFTER INSERT ON "${collection}"
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        EXECUTE FUNCTION raise_commit_conflict();
    `);
    const scheduleCommitConflicts = (count: number) =>
      pglite.exec(`UPDATE commit_conflicts_until
        SET call = (SELECT last_value FROM commit_conflict_calls) + ${count}`);
    const settlements: string[] = [];
    const runtime = createDriverTransactionRuntime({
      driver,
      logger,
      isolation: 'serializable',
      participant: () => ({
        settle: async (arm) => {
          settlements.push(arm);
        },
      }),
    });
    const stored = async (id: string) => {
      const found = await driver.get(logger, collection, id);
      return found.isOk() ? found.value.value?.value.id : 'read failed';
    };
    return {
      pglite,
      logger,
      runtime,
      settlements,
      stored,
      scheduleCommitConflicts,
    };
  }

  test('Ok commits, Err and throws roll back, each settling its participant once', async () => {
    const { pglite, logger, runtime, settlements, stored } = await setup();
    try {
      const committed = await runtime.transact({}, async (tx) => {
        const inserted = await tx.insert(logger, collection, row('ok'));
        return inserted.map(() => 'saved');
      });
      expect(committed._unsafeUnwrap()).toBe('saved');
      const failed = await runtime.transact({}, async (tx) => {
        await tx.insert(logger, collection, row('err'));
        return err(DALErrors.dbQuery('domain rejection', { code: '23505' }));
      });
      expect(failed._unsafeUnwrapErr().message).toContain('domain rejection');
      await expect(
        Promise.resolve(
          runtime.transact({}, async (tx) => {
            await tx.insert(logger, collection, row('thrown'));
            throw new Error('unexpected');
          }),
        ),
      ).rejects.toThrow('unexpected');
      expect(await stored('ok')).toBe('ok');
      expect(await stored('err')).toBeUndefined();
      expect(await stored('thrown')).toBeUndefined();
      expect(settlements).toEqual(['committed', 'rolled-back', 'rolled-back']);
    } finally {
      await pglite.close();
    }
  });

  test('a failed rollback settlement keeps the work failure beside it', async () => {
    const { pglite, logger } = await setup();
    try {
      const driver = DrizzleDriver.fromDb({
        db: drizzle(pglite),
        driverType: 'pglite',
      });
      const runtime = createDriverTransactionRuntime({
        driver,
        logger,
        participant: () => ({
          settle: async (arm) => {
            if (arm === 'rolled-back') throw new Error('settlement failed');
          },
        }),
      });
      const thrown = new Error('work threw');
      const rejection = await Promise.resolve(
        runtime.transact({}, async () => {
          throw thrown;
        }),
      ).catch((error: unknown) => error);
      expect(rejection).toBeInstanceOf(AggregateError);
      if (!(rejection instanceof AggregateError))
        throw new Error('Expected an aggregate rejection');
      expect(rejection.errors[0]).toBe(thrown);
      expect(String(rejection.errors[1])).toContain('settlement failed');
      const rejected = DALErrors.dbQuery('domain rejection', {
        code: '23505',
      });
      const failure = await Promise.resolve(
        runtime.transact({}, async () => err(rejected)),
      ).catch((error: unknown) => error);
      if (!(failure instanceof AggregateError))
        throw new Error('Expected an aggregate rejection');
      expect(failure.errors[0]).toBe(rejected);
    } finally {
      await pglite.close();
    }
  });

  test('exists reports SQL failures as values, so a serialization failure retries the attempt', async () => {
    const { pglite, logger, runtime } = await setup();
    try {
      const driver = DrizzleDriver.fromDb({
        db: drizzle(pglite),
        driverType: 'pglite',
      });
      const missing = await driver.exists(logger, 'no_such_collection', 'x');
      expect(missing.isErr()).toBe(true);
      (await driver.insert(logger, collection, row('present')))._unsafeUnwrap();
      // Reads of the collection fail once with 40001; row security applies
      // only to a non-superuser, so the session switches role.
      await pglite.exec(`
        CREATE SEQUENCE exists_reads;
        CREATE FUNCTION fail_exists_read() RETURNS boolean AS $$
        BEGIN
          IF nextval('exists_reads') = 1 THEN
            RAISE EXCEPTION 'could not serialize access' USING ERRCODE = '40001';
          END IF;
          RETURN true;
        END;
        $$ LANGUAGE plpgsql;
        CREATE ROLE exists_reader;
        GRANT ALL ON ALL TABLES IN SCHEMA public TO exists_reader;
        GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO exists_reader;
        ALTER TABLE "${collection}" ENABLE ROW LEVEL SECURITY;
        CREATE POLICY fail_exists_read ON "${collection}"
          USING (fail_exists_read()) WITH CHECK (true);
        SET ROLE exists_reader;
      `);
      let attempts = 0;
      const result = await runtime.transact({}, async (tx) => {
        attempts += 1;
        const found = await tx.exists(logger, collection, 'present');
        return found.map((value) => value.value);
      });
      expect(result._unsafeUnwrap()).toBe(true);
      expect(attempts).toBe(2);
    } finally {
      await pglite.close();
    }
  });

  test('a serialization failure from the work or at COMMIT repeats the whole attempt', async () => {
    const {
      pglite,
      logger,
      runtime,
      settlements,
      stored,
      scheduleCommitConflicts,
    } = await setup();
    try {
      let attempts = 0;
      const fromWork = await runtime.transact({}, async (tx) => {
        attempts += 1;
        const inserted = await tx.insert(
          logger,
          collection,
          row(`work-${attempts}`),
        );
        if (inserted.isErr()) return err(inserted.error);
        return attempts === 1
          ? err(DALErrors.dbQuery('conflict', { code: '40001' }))
          : ok(attempts);
      });
      expect(fromWork._unsafeUnwrap()).toBe(2);
      expect(await stored('work-1')).toBeUndefined();
      expect(await stored('work-2')).toBe('work-2');

      await scheduleCommitConflicts(1);
      attempts = 0;
      const atCommit = await runtime.transact({}, async (tx) => {
        attempts += 1;
        const inserted = await tx.insert(
          logger,
          collection,
          row(`commit-${attempts}`),
        );
        return inserted.map(() => attempts);
      });
      expect(atCommit._unsafeUnwrap()).toBe(2);
      expect(await stored('commit-1')).toBeUndefined();
      expect(await stored('commit-2')).toBe('commit-2');
      expect(settlements).toEqual([
        'rolled-back',
        'committed',
        'rolled-back',
        'committed',
      ]);

      // Persistent conflict: the bound gives up with the typed commit failure.
      await scheduleCommitConflicts(4);
      attempts = 0;
      const exhausted = await runtime.transact({}, async (tx) => {
        attempts += 1;
        const inserted = await tx.insert(
          logger,
          collection,
          row(`exhausted-${attempts}`),
        );
        return inserted.map(() => attempts);
      });
      const failure = exhausted._unsafeUnwrapErr();
      expect(attempts).toBe(4);
      expect(failure.code).toBe('TX_COMMIT_FAILED');
      expect(isRetryableTransactionError(failure)).toBe(true);

      // Work that serializes on a shared row may ask for more attempts.
      attempts = 0;
      const patient = await runtime.transact({ attempts: 7 }, async () => {
        attempts += 1;
        return attempts < 7
          ? err(DALErrors.dbQuery('conflict', { code: '40001' }))
          : ok(attempts);
      });
      expect(patient._unsafeUnwrap()).toBe(7);
    } finally {
      await pglite.close();
    }
  });
});
