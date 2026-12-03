import { describe, expect, spyOn, test } from 'bun:test';
import { createTestDriver } from '@inkibra/dal-connection/create-driver';
import initLogger from '@inkibra/logger';
import { createCellAlarmCoordinator } from './cell-alarm-coordinator';
import { cellAlarmCollection } from './cell-alarm-collection';

type AlarmTime = Parameters<DurableObjectStorage['setAlarm']>[0];

function createStorage(now: () => number) {
  const setAlarmCalls: number[] = [];
  const queuedAlarmEvents: number[] = [];
  let platformAlarm: number | null = null;
  const storage = {
    getAlarm: async () => platformAlarm,
    setAlarm: async (alarm: AlarmTime) => {
      const timestamp = alarm instanceof Date ? alarm.getTime() : alarm;
      setAlarmCalls.push(timestamp);
      queuedAlarmEvents.length = 0;
      queuedAlarmEvents.push(timestamp);
      platformAlarm = Math.max(timestamp, now());
    },
    deleteAlarm: async () => {
      queuedAlarmEvents.length = 0;
      platformAlarm = null;
    },
  } satisfies Pick<
    DurableObjectStorage,
    'getAlarm' | 'setAlarm' | 'deleteAlarm'
  >;
  return {
    storage,
    setAlarmCalls,
    clearQueuedAlarmEvents: () => {
      queuedAlarmEvents.length = 0;
    },
    takeQueuedAlarmEvent: () => {
      const timestamp = queuedAlarmEvents.shift();
      if (timestamp !== undefined) platformAlarm = null;
      return timestamp;
    },
    set platformAlarm(timestamp: number | null) {
      platformAlarm = timestamp;
    },
    get platformAlarm() {
      return platformAlarm;
    },
  };
}

async function createFixture(now: () => number) {
  const driver = await createTestDriver();
  const storage = createStorage(now);
  const logger = initLogger('cell-alarm-coordinator-test');
  const alarms = createCellAlarmCoordinator(
    storage.storage,
    driver,
    logger,
    now,
  );
  await alarms.initialize();
  return {
    driver,
    logger,
    storage: storage.storage,
    alarms,
    setAlarmCalls: storage.setAlarmCalls,
    clearQueuedAlarmEvents: storage.clearQueuedAlarmEvents,
    takeQueuedAlarmEvent: storage.takeQueuedAlarmEvent,
    setPlatformAlarm: (timestamp: number | null) => {
      storage.platformAlarm = timestamp;
    },
    get platformAlarm() {
      return storage.platformAlarm;
    },
  };
}

describe('createCellAlarmCoordinator', () => {
  test('same-deadline schedule during an active handler survives acknowledgement', async () => {
    const now = 60_000;
    const fixture = await createFixture(() => now);
    try {
      let executions = 0;
      const alarm = fixture.alarms.register('same-deadline', async () => {
        executions += 1;
        if (executions === 1) await alarm.schedule(now - 1);
      });
      await alarm.schedule(now - 1);
      await fixture.alarms.runDue(now);
      expect(executions).toBe(2);
      expect(fixture.platformAlarm).toBeNull();
    } finally {
      await fixture.driver.disconnect();
    }
  });

  test('future deadlines are not rewritten by healthy restore', async () => {
    const now = 70_000;
    const fixture = await createFixture(() => now);
    try {
      const alarm = fixture.alarms.register('future', () => {});
      await alarm.schedule(now + 5_000);
      fixture.setAlarmCalls.length = 0;
      await fixture.alarms.restore();
      expect(fixture.setAlarmCalls).toEqual([]);
      expect(fixture.platformAlarm).toBe(now + 5_000);
    } finally {
      await fixture.driver.disconnect();
    }
  });

  test('cold restore rearms matching stale alarm and dispatches persisted due work', async () => {
    let now = 100_000;
    const scheduledAt = 105_000;
    const fixture = await createFixture(() => now);
    try {
      const original = fixture.alarms.register('cold-matching', () => {});
      await original.schedule(scheduledAt);
      const before = (
        await cellAlarmCollection
          .bind(fixture.driver)
          .models.CELL_ALARM.get(
            initLogger('cell-alarm-coordinator-test'),
            'cold-matching',
          )
      )._unsafeUnwrap().value;
      fixture.clearQueuedAlarmEvents();
      fixture.setAlarmCalls.length = 0;
      now = 110_000;

      let executions = 0;
      const restored = createCellAlarmCoordinator(
        fixture.storage,
        fixture.driver,
        initLogger('cell-alarm-coordinator-test'),
        () => now,
      );
      await restored.initialize();
      restored.register('cold-matching', async (receivedAt) => {
        executions += 1;
        expect(receivedAt).toBe(scheduledAt);
      });
      await restored.restore();

      const afterRestore = (
        await cellAlarmCollection
          .bind(fixture.driver)
          .models.CELL_ALARM.get(
            initLogger('cell-alarm-coordinator-test'),
            'cold-matching',
          )
      )._unsafeUnwrap().value;
      expect(afterRestore?.value.generation).toBe(before?.value.generation);
      expect(fixture.setAlarmCalls).toEqual([scheduledAt]);
      expect(fixture.takeQueuedAlarmEvent()).toBe(scheduledAt);

      await restored.runDue(now);
      expect(executions).toBe(1);
      expect(
        (
          await cellAlarmCollection
            .bind(fixture.driver)
            .models.CELL_ALARM.get(
              initLogger('cell-alarm-coordinator-test'),
              'cold-matching',
            )
        )._unsafeUnwrap().value,
      ).toBeUndefined();
    } finally {
      await fixture.driver.disconnect();
    }
  });

  test('cold restore rearms when native alarm is earlier than persisted due work', async () => {
    let now = 100_000;
    const scheduledAt = 105_000;
    const staleNativeAt = 104_000;
    const fixture = await createFixture(() => now);
    try {
      const original = fixture.alarms.register('cold-earlier-native', () => {});
      await original.schedule(scheduledAt);
      const before = (
        await cellAlarmCollection
          .bind(fixture.driver)
          .models.CELL_ALARM.get(
            initLogger('cell-alarm-coordinator-test'),
            'cold-earlier-native',
          )
      )._unsafeUnwrap().value;
      fixture.clearQueuedAlarmEvents();
      fixture.setAlarmCalls.length = 0;
      fixture.setPlatformAlarm(staleNativeAt);
      now = 110_000;

      let executions = 0;
      const restored = createCellAlarmCoordinator(
        fixture.storage,
        fixture.driver,
        initLogger('cell-alarm-coordinator-test'),
        () => now,
      );
      await restored.initialize();
      restored.register('cold-earlier-native', async (receivedAt) => {
        executions += 1;
        expect(receivedAt).toBe(scheduledAt);
      });
      await restored.restore();

      const afterRestore = (
        await cellAlarmCollection
          .bind(fixture.driver)
          .models.CELL_ALARM.get(
            initLogger('cell-alarm-coordinator-test'),
            'cold-earlier-native',
          )
      )._unsafeUnwrap().value;
      expect(afterRestore?.value.generation).toBe(before?.value.generation);
      expect(fixture.setAlarmCalls).toEqual([scheduledAt]);
      expect(fixture.takeQueuedAlarmEvent()).toBe(scheduledAt);

      await restored.runDue(now);
      expect(executions).toBe(1);
      expect(
        (
          await cellAlarmCollection
            .bind(fixture.driver)
            .models.CELL_ALARM.get(
              initLogger('cell-alarm-coordinator-test'),
              'cold-earlier-native',
            )
        )._unsafeUnwrap().value,
      ).toBeUndefined();
    } finally {
      await fixture.driver.disconnect();
    }
  });

  test('rollback cannot leave the platform claiming a nonexistent alarm', async () => {
    const now = 80_000;
    const fixture = await createFixture(() => now);
    try {
      const transaction = await fixture.driver.beginTransaction({
        isolation: 'serializable',
      });
      const bound = fixture.alarms.bindTransaction(transaction);
      await bound.schedule('rolled-back', now + 10_000);
      expect(fixture.platformAlarm).toBe(now + 10_000);
      const rollback = await transaction.rollback();
      expect(rollback.isOk()).toBe(true);
      await fixture.alarms.restore();
      expect(fixture.platformAlarm).toBeNull();
    } finally {
      await fixture.driver.disconnect();
    }
  });

  test('successful run can reschedule the same name at the same timestamp', async () => {
    let now = 90_000;
    const scheduledAt = now - 1;
    const fixture = await createFixture(() => now);
    try {
      let executions = 0;
      const alarm = fixture.alarms.register('reusable', async (receivedAt) => {
        executions += 1;
        expect(receivedAt).toBe(scheduledAt);
      });

      await alarm.schedule(now - 1);
      await fixture.alarms.runDue(now);
      expect(executions).toBe(1);
      expect(fixture.platformAlarm).toBeNull();

      await alarm.schedule(now - 1);
      expect(fixture.platformAlarm).toBe(now);
      now += 1;
      await fixture.alarms.runDue(now);
      expect(executions).toBe(2);
      expect(fixture.platformAlarm).toBeNull();
    } finally {
      await fixture.driver.disconnect();
    }
  });

  test('#1452: each failing handler is logged with its alarm and error before the run rejects', async () => {
    const now = 120_000;
    const fixture = await createFixture(() => now);
    const logged = spyOn(fixture.logger, 'error');
    try {
      const jobFailure = new Error('Workflow definition x@1 is not installed.');
      const workflow = fixture.alarms.register('workflow-runtime', async () => {
        throw new AggregateError([jobFailure], 'Workflow cell jobs failed.');
      });
      const other = fixture.alarms.register('other', async () => {
        throw new Error('other handler failed');
      });
      let healthyRuns = 0;
      const healthy = fixture.alarms.register('healthy', async () => {
        healthyRuns += 1;
      });
      for (const alarm of [workflow, other, healthy])
        await alarm.schedule(now - 1);

      const run = fixture.alarms.runDue(now);
      await expect(run).rejects.toBeInstanceOf(AggregateError);
      expect(healthyRuns).toBe(1);
      const failures = logged.mock.calls
        .filter(([message]) => message === 'Cell alarm handler failed')
        .map(([, data]) => data);
      expect(failures).toHaveLength(2);
      expect(failures).toContainEqual(
        expect.objectContaining({
          alarm: 'workflow-runtime',
          // The aggregate a handler throws keeps each of its causes.
          error: expect.objectContaining({
            message: 'Workflow cell jobs failed.',
            errors: [
              expect.objectContaining({
                message: 'Workflow definition x@1 is not installed.',
              }),
            ],
          }),
        }),
      );
      expect(failures).toContainEqual(
        expect.objectContaining({
          alarm: 'other',
          error: expect.objectContaining({ message: 'other handler failed' }),
        }),
      );
    } finally {
      logged.mockRestore();
      await fixture.driver.disconnect();
    }
  });

  test('a due alarm without a registered handler fails the run with CellAlarmHandlerMissing naming it', async () => {
    const now = 130_000;
    const fixture = await createFixture(() => now);
    try {
      await fixture.alarms.register('retired', () => {}).schedule(now - 1);
      // A later release no longer registers it.
      const next = createCellAlarmCoordinator(
        fixture.storage,
        fixture.driver,
        initLogger('cell-alarm-coordinator-test'),
        () => now,
      );
      await next.initialize();
      const failure = await next.runDue(now).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (!(failure instanceof AggregateError))
        throw new Error('expected the run to reject');
      expect(failure.errors).toEqual([
        expect.objectContaining({
          code: 'CELL_ALARM_HANDLER_MISSING',
          data: { alarm: 'retired' },
        }),
      ]);
    } finally {
      await fixture.driver.disconnect();
    }
  });

  test('explicit cancel allows rescheduling the same name', async () => {
    const now = 100_000;
    const scheduledAt = now + 5_000;
    const fixture = await createFixture(() => now);
    try {
      let executions = 0;
      const alarm = fixture.alarms.register('cancel-and-reuse', async () => {
        executions += 1;
      });

      await alarm.schedule(scheduledAt);
      await alarm.cancel();
      expect(fixture.platformAlarm).toBeNull();

      await alarm.schedule(scheduledAt);
      expect(fixture.platformAlarm).toBe(scheduledAt);
      await fixture.alarms.runDue(scheduledAt);
      expect(executions).toBe(1);
      expect(fixture.platformAlarm).toBeNull();
    } finally {
      await fixture.driver.disconnect();
    }
  });

  test('reconstructed coordinator restores a schedule over a tombstone', async () => {
    const now = 110_000;
    const scheduledAt = now + 5_000;
    const fixture = await createFixture(() => now);
    try {
      const original = fixture.alarms.register('reconstructed', () => {});
      await original.schedule(scheduledAt);
      await original.cancel();

      let executions = 0;
      const restored = createCellAlarmCoordinator(
        fixture.storage,
        fixture.driver,
        initLogger('cell-alarm-coordinator-test'),
        () => now,
      );
      await restored.initialize();
      const alarm = restored.register('reconstructed', async () => {
        executions += 1;
      });
      await alarm.schedule(scheduledAt);
      await restored.restore();
      expect(fixture.platformAlarm).toBe(scheduledAt);

      await restored.runDue(scheduledAt);
      expect(executions).toBe(1);
      expect(fixture.platformAlarm).toBeNull();
    } finally {
      await fixture.driver.disconnect();
    }
  });

  test('rollback of tombstone restoration leaves it deleted and unfirable', async () => {
    const now = 120_000;
    const scheduledAt = now + 5_000;
    const fixture = await createFixture(() => now);
    try {
      let executions = 0;
      const alarm = fixture.alarms.register('rolled-back-reuse', async () => {
        executions += 1;
      });
      await alarm.schedule(now + 1_000);
      await alarm.cancel();

      const transaction = await fixture.driver.beginTransaction({
        isolation: 'serializable',
      });
      const bound = fixture.alarms.bindTransaction(transaction);
      await bound.schedule('rolled-back-reuse', scheduledAt);
      expect(fixture.platformAlarm).toBe(scheduledAt);
      const rollback = await transaction.rollback();
      expect(rollback.isOk()).toBe(true);

      await fixture.alarms.restore();
      expect(fixture.platformAlarm).toBeNull();
      expect(
        (
          await cellAlarmCollection
            .bind(fixture.driver)
            .models.CELL_ALARM.get(
              initLogger('cell-alarm-coordinator-test'),
              'rolled-back-reuse',
            )
        )._unsafeUnwrap().value,
      ).toBeUndefined();
      expect(
        (
          await cellAlarmCollection
            .bind(fixture.driver)
            .models.CELL_ALARM.get(
              initLogger('cell-alarm-coordinator-test'),
              'rolled-back-reuse',
              { includeDeleted: true },
            )
        )._unsafeUnwrap().value?.value.deleted,
      ).toBeDefined();

      await fixture.alarms.runDue(scheduledAt);
      expect(executions).toBe(0);
      expect(fixture.platformAlarm).toBeNull();
    } finally {
      await fixture.driver.disconnect();
    }
  });
});
