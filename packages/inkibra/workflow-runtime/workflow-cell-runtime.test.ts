import { expect, setSystemTime, test } from 'bun:test';
import type {
  CellAlarm,
  CellAlarmHandler,
  CellAlarmRegistry,
  CellRuntimeContext,
} from '@inkibra/cell';
import initLogger from '@inkibra/logger';
import { ok } from 'neverthrow';
import {
  complete,
  defineWorkflow,
  sleep,
  sleepUntil,
} from '@inkibra/workflow-api';
import { getWorkflowExecution } from '@inkibra/workflow-api/registry';
import {
  cellWorkflowCompletionSchema,
  cellWorkflowInputSchema,
  cellWorkflowSnapshotSchema,
} from './__tests__/workflow-cell-runtime.fixtures.schemas';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import { createWorkflowInstanceFixture } from './__tests__/fixtures/workflow-storage';
import { createWorkflowCellRuntime } from './workflow-cell-runtime';
import { createCellAlarmCoordinator } from '../cell-runtime/cell-alarm-coordinator';

test('joins workflow runtime atomically and preserves ambient queue behavior', async () => {
  const fixture = await createPgliteWorkflowStorageFixture(
    'workflow-cell-runtime-join-test',
  );
  const alarms: CellAlarmRegistry = {
    bindTransaction: () => ({
      schedule: async () => {},
      cancel: async () => {},
      publish: () => {},
    }),
    register: (_name: string, _handler: CellAlarmHandler): CellAlarm => ({
      schedule: async () => {},
      cancel: async () => {},
    }),
  };
  const context: CellRuntimeContext<typeof fixture.driver> = {
    address: 'workflow/local',
    database: fixture.driver,
    alarms,
  };
  const definition = defineWorkflow(
    {
      name: 'joined-owner-test',
      version: '1.0.0',
      input: cellWorkflowInputSchema,
      snapshot: cellWorkflowSnapshotSchema,
      events: {},
      outputs: {},
      completion: cellWorkflowCompletionSchema,
    },
    {
      initialize: (input) => input,
      events: {},
      stages: {
        start: {
          execute: async (snapshot) =>
            ok({ type: 'complete', result: { value: snapshot.value } }),
        },
      },
    },
  );
  const checkedDefinition = getWorkflowExecution(definition);

  try {
    const cell = await createWorkflowCellRuntime({
      context,
      logger: initLogger('workflow-cell-runtime-join-test'),
      definitions: new Map([
        [`${definition.name}:${definition.version}`, checkedDefinition],
      ]),
    });

    const discardedId = 'joined-discarded-instance';
    const rollbackTx = await fixture.driver.beginTransaction({
      isolation: 'serializable',
    });
    const rollbackJoin = cell.joinTransaction(rollbackTx);
    const discardedResult = await definition.start(
      rollbackJoin.runtime,
      { value: 'discard' },
      { instanceId: discardedId },
    );
    expect(discardedResult.isOk()).toBe(true);
    if (discardedResult.isErr()) return;
    const discarded = discardedResult.value;
    expect(discarded.id).toBe(discardedId);
    const discardedRead =
      await rollbackJoin.runtime.getWorkflowInstance(discardedId);
    expect(discardedRead.isOk()).toBe(true);
    if (discardedRead.isErr()) return;
    expect(discardedRead.value).not.toBeNull();
    await rollbackTx.rollback();
    cell.discardPendingQueueWork(rollbackJoin.pendingQueueWork);
    expect(await fixture.storage.getInstance(discardedId)).toBeNull();

    const committedId = 'joined-committed-instance';
    const commitTx = await fixture.driver.beginTransaction({
      isolation: 'serializable',
    });
    const commitJoin = cell.joinTransaction(commitTx);
    const committedResult = await definition.start(
      commitJoin.runtime,
      { value: 'commit' },
      { instanceId: committedId },
    );
    expect(committedResult.isOk()).toBe(true);
    if (committedResult.isErr()) return;
    const committed = committedResult.value;
    expect(committed.id).toBe(committedId);
    const commitResult = await commitTx.commit();
    expect(commitResult.isOk()).toBe(true);
    await cell.commitPendingQueueWork(commitJoin.pendingQueueWork);
    expect(await fixture.storage.getInstance(committedId)).not.toBeNull();

    const ambientResult = await definition.start(cell.runtime, {
      value: 'ambient',
    });
    expect(ambientResult.isOk()).toBe(true);
    if (ambientResult.isErr()) return;
    expect(
      await fixture.storage.getInstance(ambientResult.value.id),
    ).not.toBeNull();
  } finally {
    await fixture.stop();
  }
});

test('restores a waiting workflow future deadline without an immediate wake', async () => {
  const fixture = await createPgliteWorkflowStorageFixture(
    'workflow-cell-runtime-restart-deadline-test',
  );
  let platformAlarm: number | null = null;
  const alarmStorage = {
    getAlarm: async () => platformAlarm,
    setAlarm: async (value: number | Date) => {
      platformAlarm = value instanceof Date ? value.getTime() : value;
    },
    deleteAlarm: async () => {
      platformAlarm = null;
    },
  } satisfies Pick<
    DurableObjectStorage,
    'getAlarm' | 'setAlarm' | 'deleteAlarm'
  >;
  const alarms = createCellAlarmCoordinator(
    alarmStorage,
    fixture.driver,
    initLogger('workflow-cell-runtime-restart-deadline-test'),
  );
  await alarms.initialize();

  const definition = defineWorkflow(
    {
      name: 'restart-deadline',
      version: '1.0.0',
      input: cellWorkflowInputSchema,
      snapshot: cellWorkflowSnapshotSchema,
      events: {},
      outputs: {},
      completion: cellWorkflowCompletionSchema,
    },
    {
      initialize: (input) => input,
      events: {},
      stages: {
        start: {
          execute: async (snapshot) =>
            ok({ type: 'complete', result: { value: snapshot.value } }),
        },
      },
    },
  );
  const future = new Date(Date.now() + 60_000).toISOString();
  const instance = createWorkflowInstanceFixture({
    id: 'restart-deadline-instance',
    workflowName: definition.name,
    definitionKind: 'stage',
    currentStage: 'start',
    now: new Date().toISOString(),
    waitTimeoutAt: future,
    timeoutJobId: 'restart-deadline-timeout',
    waitMode: 'any',
    eventTokens: ['never'],
    input: { value: 'restart' },
    snapshot: { value: 'restart' },
  });
  await fixture.storage.saveInstance(instance);
  await fixture.storage.commitTransition({
    instanceId: instance.id,
    updates: {
      status: 'waiting',
      waitMode: 'any',
      waitTimeoutAt: future,
      timeoutJobId: 'restart-deadline-timeout',
    },
    events: [],
  });
  const persistedBeforeRestart = await fixture.storage.getInstance(instance.id);
  const priorAlarm = alarms.register('workflow-runtime', () => {});
  await priorAlarm.schedule(Date.parse(future));
  const restartedAlarms = createCellAlarmCoordinator(
    alarmStorage,
    fixture.driver,
    initLogger('workflow-cell-runtime-restart-deadline-test'),
  );
  await restartedAlarms.initialize();
  const restartContext: CellRuntimeContext<typeof fixture.driver> = {
    address: 'workflow/restart',
    database: fixture.driver,
    alarms: restartedAlarms,
  };
  try {
    await createWorkflowCellRuntime({
      context: restartContext,
      logger: initLogger('workflow-cell-runtime-restart-deadline-test'),
      definitions: new Map([
        [
          `${definition.name}:${definition.version}`,
          getWorkflowExecution(definition),
        ],
      ]),
    });

    expect(await alarmStorage.getAlarm()).toBe(Date.parse(future));
    expect(await fixture.storage.getInstance(instance.id)).toEqual(
      persistedBeforeRestart,
    );
  } finally {
    await fixture.stop();
  }
});

test('a staged sleep of hours holds through other wakes and runs once it is due (#1396)', async () => {
  const T0 = Date.parse('2026-01-01T00:00:00.000Z');
  const hour = 60 * 60 * 1000;
  setSystemTime(new Date(T0));
  const fixture = await createPgliteWorkflowStorageFixture(
    'workflow-cell-runtime-long-sleep-test',
  );
  let platformAlarm: number | null = null;
  const alarmStorage = {
    getAlarm: async () => platformAlarm,
    setAlarm: async (value: number | Date) => {
      platformAlarm = value instanceof Date ? value.getTime() : value;
    },
    deleteAlarm: async () => {
      platformAlarm = null;
    },
  } satisfies Pick<
    DurableObjectStorage,
    'getAlarm' | 'setAlarm' | 'deleteAlarm'
  >;
  const logger = initLogger('workflow-cell-runtime-long-sleep-test');
  const alarms = createCellAlarmCoordinator(
    alarmStorage,
    fixture.driver,
    logger,
  );
  await alarms.initialize();
  /** The platform: fire the alarm for as long as it is due. */
  const fireDue = async () => {
    for (let wakes = 0; wakes < 50; wakes++) {
      if (platformAlarm === null || platformAlarm > Date.now()) return;
      await alarms.runDue(Date.now());
    }
    throw new Error('The cell alarm kept firing');
  };
  const runs: string[] = [];
  const definition = defineWorkflow(
    {
      name: 'long-staged-sleep',
      version: '1.0.0',
      input: cellWorkflowInputSchema,
      snapshot: cellWorkflowSnapshotSchema,
      events: {},
      outputs: {},
      completion: cellWorkflowCompletionSchema,
    },
    {
      initialize: (input) => input,
      events: {},
      stages: {
        start: {
          execute: async (snapshot) => {
            runs.push(`${snapshot.value}:start`);
            if (snapshot.value !== 'sleeper')
              return ok(complete({ result: { value: snapshot.value } }));
            return ok(sleep(3 * hour, { snapshot, next: 'finish' }));
          },
        },
        finish: {
          execute: async (snapshot) => {
            runs.push(`${snapshot.value}:finish`);
            return ok(complete({ result: { value: snapshot.value } }));
          },
        },
      },
    },
  );
  try {
    const cell = await createWorkflowCellRuntime({
      context: {
        address: 'workflow/long-sleep',
        database: fixture.driver,
        alarms,
      },
      logger,
      definitions: new Map([
        [
          `${definition.name}:${definition.version}`,
          getWorkflowExecution(definition),
        ],
      ]),
    });
    const started = await definition.start(
      cell.runtime,
      { value: 'sleeper' },
      { instanceId: 'sleeper' },
    );
    if (started.isErr()) throw started.error;
    await fireDue();
    expect(await fixture.storage.getInstance('sleeper')).toMatchObject({
      status: 'waiting',
      currentStage: 'finish',
      waitTimeoutAt: new Date(T0 + 3 * hour).toISOString(),
    });

    // Other work wakes the cell meanwhile; none of it ends the sleep.
    for (const at of [1, 2]) {
      setSystemTime(new Date(T0 + at * hour));
      const other = await definition.start(
        cell.runtime,
        { value: `other-${at}` },
        { instanceId: `other-${at}` },
      );
      if (other.isErr()) throw other.error;
      await fireDue();
    }
    setSystemTime(new Date(T0 + 3 * hour - 1_000));
    await fireDue();
    expect(runs).toEqual(['sleeper:start', 'other-1:start', 'other-2:start']);
    expect(await alarmStorage.getAlarm()).toBe(T0 + 3 * hour);

    setSystemTime(new Date(T0 + 3 * hour));
    await fireDue();
    expect(runs).toEqual([
      'sleeper:start',
      'other-1:start',
      'other-2:start',
      'sleeper:finish',
    ]);
    expect(await fixture.storage.getInstance('sleeper')).toMatchObject({
      status: 'completed',
    });
  } finally {
    setSystemTime();
    await fixture.stop();
  }
});

test('a staged sleepUntil waits for a future deadline and runs at once for a past one (#1396)', async () => {
  const T0 = Date.parse('2026-01-01T00:00:00.000Z');
  setSystemTime(new Date(T0));
  const fixture = await createPgliteWorkflowStorageFixture(
    'workflow-cell-runtime-sleep-until-test',
  );
  let platformAlarm: number | null = null;
  const alarmStorage = {
    getAlarm: async () => platformAlarm,
    setAlarm: async (value: number | Date) => {
      platformAlarm = value instanceof Date ? value.getTime() : value;
    },
    deleteAlarm: async () => {
      platformAlarm = null;
    },
  } satisfies Pick<
    DurableObjectStorage,
    'getAlarm' | 'setAlarm' | 'deleteAlarm'
  >;
  const logger = initLogger('workflow-cell-runtime-sleep-until-test');
  const alarms = createCellAlarmCoordinator(
    alarmStorage,
    fixture.driver,
    logger,
  );
  await alarms.initialize();
  const fireDue = async () => {
    for (let wakes = 0; wakes < 50; wakes++) {
      if (platformAlarm === null || platformAlarm > Date.now()) return;
      await alarms.runDue(Date.now());
    }
    throw new Error('The cell alarm kept firing');
  };
  const future = new Date(T0 + 90_000).toISOString();
  const past = new Date(T0 - 1_000).toISOString();
  const finished: string[] = [];
  const definition = defineWorkflow(
    {
      name: 'staged-sleep-until',
      version: '1.0.0',
      input: cellWorkflowInputSchema,
      snapshot: cellWorkflowSnapshotSchema,
      events: {},
      outputs: {},
      completion: cellWorkflowCompletionSchema,
    },
    {
      initialize: (input) => input,
      events: {},
      stages: {
        start: {
          execute: async (snapshot) =>
            ok(
              sleepUntil(snapshot.value === 'future' ? future : past, {
                snapshot,
                next: 'finish',
              }),
            ),
        },
        finish: {
          execute: async (snapshot) => {
            finished.push(snapshot.value);
            return ok(complete({ result: { value: snapshot.value } }));
          },
        },
      },
    },
  );
  try {
    const cell = await createWorkflowCellRuntime({
      context: {
        address: 'workflow/sleep-until',
        database: fixture.driver,
        alarms,
      },
      logger,
      definitions: new Map([
        [
          `${definition.name}:${definition.version}`,
          getWorkflowExecution(definition),
        ],
      ]),
    });
    for (const value of ['future', 'past']) {
      const started = await definition.start(
        cell.runtime,
        { value },
        { instanceId: value },
      );
      if (started.isErr()) throw started.error;
    }
    await fireDue();
    expect(finished).toEqual(['past']);
    expect(await fixture.storage.getInstance('future')).toMatchObject({
      status: 'waiting',
      currentStage: 'finish',
      waitTimeoutAt: future,
    });
    expect(await alarmStorage.getAlarm()).toBe(Date.parse(future));

    setSystemTime(new Date(T0 + 89_000));
    await fireDue();
    expect(finished).toEqual(['past']);

    setSystemTime(new Date(T0 + 90_000));
    await fireDue();
    expect(finished).toEqual(['past', 'future']);
  } finally {
    setSystemTime();
    await fixture.stop();
  }
});

test('a sweeping cell gives settled runs without a deadline the fallback retention and removes them once due (#1469)', async () => {
  const T0 = Date.parse('2026-01-10T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  setSystemTime(new Date(T0));
  const fixture = await createPgliteWorkflowStorageFixture(
    'workflow-cell-runtime-retention-fallback-test',
  );
  let platformAlarm: number | null = null;
  const alarmStorage = {
    getAlarm: async () => platformAlarm,
    setAlarm: async (value: number | Date) => {
      platformAlarm = value instanceof Date ? value.getTime() : value;
    },
    deleteAlarm: async () => {
      platformAlarm = null;
    },
  } satisfies Pick<
    DurableObjectStorage,
    'getAlarm' | 'setAlarm' | 'deleteAlarm'
  >;
  const logger = initLogger('workflow-cell-runtime-retention-fallback-test');
  const alarms = createCellAlarmCoordinator(
    alarmStorage,
    fixture.driver,
    logger,
  );
  await alarms.initialize();
  const fireDue = async () => {
    for (let wakes = 0; wakes < 50; wakes++) {
      if (platformAlarm === null || platformAlarm > Date.now()) return;
      await alarms.runDue(Date.now());
    }
    throw new Error('The cell alarm kept firing');
  };
  const definition = defineWorkflow(
    {
      name: 'retention-fallback',
      version: '1.0.0',
      input: cellWorkflowInputSchema,
      snapshot: cellWorkflowSnapshotSchema,
      events: {},
      outputs: {},
      completion: cellWorkflowCompletionSchema,
    },
    {
      initialize: (input) => input,
      events: {},
      stages: {
        start: {
          execute: async (snapshot) =>
            ok(complete({ result: { value: snapshot.value } })),
        },
      },
    },
  );
  // Settled before retention existed: completed, with no deadline, of a
  // workflow this cell no longer installs.
  setSystemTime(new Date(T0 - 3 * day));
  const settled = await fixture.storage.saveInstance(
    createWorkflowInstanceFixture({
      id: 'settled-before-retention',
      workflowName: 'retired-workflow',
      now: new Date(T0 - 3 * day).toISOString(),
    }),
  );
  await fixture.storage.commitTransition({
    instanceId: settled.id,
    updates: { status: 'completed' },
    events: [],
    terminalOutput: {
      kind: 'terminal',
      name: 'completed',
      payload: {},
      status: 'completed',
    },
    now: new Date(T0 - 3 * day).toISOString(),
  });
  // Settled recently: its deadline is still ahead.
  setSystemTime(new Date(T0 - 1_000));
  const recent = await fixture.storage.saveInstance(
    createWorkflowInstanceFixture({
      id: 'settled-recently',
      workflowName: 'retired-workflow',
      now: new Date(T0 - 1_000).toISOString(),
    }),
  );
  await fixture.storage.commitTransition({
    instanceId: recent.id,
    updates: { status: 'completed' },
    events: [],
    terminalOutput: {
      kind: 'terminal',
      name: 'completed',
      payload: {},
      status: 'completed',
    },
    now: new Date(T0 - 1_000).toISOString(),
  });
  setSystemTime(new Date(T0));
  try {
    const cell = await createWorkflowCellRuntime({
      context: {
        address: 'workflow/retention-fallback',
        database: fixture.driver,
        alarms,
      },
      logger,
      definitions: new Map([
        [
          `${definition.name}:${definition.version}`,
          getWorkflowExecution(definition),
        ],
      ]),
      sweepRetainedInstances: true,
      retentionFallback: {
        historyMs: day,
        receiptMs: 7 * day,
        failedMs: 7 * day,
        pendingEventMs: day,
      },
    });
    // Any work wakes the cell; the sweep rides on that wake.
    const started = await definition.start(
      cell.runtime,
      { value: 'wake' },
      { instanceId: 'wake' },
    );
    if (started.isErr()) throw started.error;
    await fireDue();
    expect(await fixture.storage.getInstance(settled.id)).toBeNull();
    const kept = await fixture.storage.getInstance(recent.id);
    expect(kept?.status).toBe('completed');
    expect(Date.parse(kept?.retainUntil ?? '')).toBe(T0 - 1_000 + day);
  } finally {
    setSystemTime();
    await fixture.stop();
  }
});

for (const scenario of ['no-fallback', 'fallback', 'recreated'] as const)
  test(`the retention backfill continues past one batch${
    scenario === 'no-fallback'
      ? ', and past runs it has no retention for'
      : scenario === 'fallback'
        ? ', with nothing else due'
        : ', when the cell restarts between batches'
  } (#1469)`, async () => {
    const withFallback = scenario !== 'no-fallback';
    const T0 = Date.parse('2026-01-10T00:00:00.000Z');
    const day = 24 * 60 * 60 * 1000;
    setSystemTime(new Date(T0));
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-cell-runtime-retention-backfill-test',
    );
    let platformAlarm: number | null = null;
    const alarmStorage = {
      getAlarm: async () => platformAlarm,
      setAlarm: async (value: number | Date) => {
        platformAlarm = value instanceof Date ? value.getTime() : value;
      },
      deleteAlarm: async () => {
        platformAlarm = null;
      },
    } satisfies Pick<
      DurableObjectStorage,
      'getAlarm' | 'setAlarm' | 'deleteAlarm'
    >;
    const logger = initLogger('workflow-cell-runtime-retention-backfill-test');
    let alarms = createCellAlarmCoordinator(
      alarmStorage,
      fixture.driver,
      logger,
    );
    await alarms.initialize();
    const fireDue = async () => {
      for (let wakes = 0; wakes < 50; wakes++) {
        if (platformAlarm === null || platformAlarm > Date.now()) return;
        await alarms.runDue(Date.now());
      }
      throw new Error('The cell alarm kept firing');
    };
    const definition = defineWorkflow(
      {
        name: 'retention-backfill',
        version: '1.0.0',
        input: cellWorkflowInputSchema,
        snapshot: cellWorkflowSnapshotSchema,
        events: {},
        outputs: {},
        completion: cellWorkflowCompletionSchema,
        retention: {
          historyMs: 24 * 60 * 60 * 1000,
          receiptMs: 7 * 24 * 60 * 60 * 1000,
          failedMs: 7 * 24 * 60 * 60 * 1000,
          pendingEventMs: 24 * 60 * 60 * 1000,
        },
      },
      {
        initialize: (input) => input,
        events: {},
        stages: {
          start: {
            execute: async (snapshot) =>
              ok(complete({ result: { value: snapshot.value } })),
          },
        },
      },
    );
    const retention = {
      historyMs: day,
      receiptMs: 7 * day,
      failedMs: 7 * day,
      pendingEventMs: day,
    };
    const settle = async (id: string, workflowName: string) => {
      const instance = await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id,
          workflowName,
          now: new Date(T0 - 3 * day).toISOString(),
        }),
      );
      await fixture.storage.commitTransition({
        instanceId: instance.id,
        updates: { status: 'completed' },
        events: [],
        terminalOutput: {
          kind: 'terminal',
          name: 'completed',
          payload: {},
          status: 'completed',
        },
        now: new Date(T0 - 3 * day).toISOString(),
      });
      return instance.id;
    };
    // Settled before retention existed, with no deadline: more than one batch
    // of a workflow this cell no longer installs, then one it does install.
    setSystemTime(new Date(T0 - 3 * day));
    const retired: string[] = [];
    for (let index = 0; index < 120; index += 1)
      retired.push(
        await settle(
          `a-retired-${String(index).padStart(3, '0')}`,
          'retired-workflow',
        ),
      );
    const installed = await settle('z-installed', definition.name);
    setSystemTime(new Date(T0));
    const drain = async () => {
      // The continuation is a second out; follow it until the cell is idle.
      for (let wake = 0; wake < 10; wake += 1) {
        await fireDue();
        if (platformAlarm === null || platformAlarm > Date.now() + 60_000)
          return;
        setSystemTime(new Date(Date.now() + 2_000));
      }
      throw new Error('The backfill never finished');
    };
    try {
      const cell = await createWorkflowCellRuntime({
        context: {
          address: 'workflow/retention-backfill',
          database: fixture.driver,
          alarms,
        },
        logger,
        definitions: new Map([
          [
            `${definition.name}:${definition.version}`,
            getWorkflowExecution(definition),
          ],
        ]),
        sweepRetainedInstances: true,
        ...(withFallback ? { retentionFallback: retention } : {}),
      });
      const started = await definition.start(
        cell.runtime,
        { value: 'wake' },
        { instanceId: 'wake' },
      );
      if (started.isErr()) throw started.error;
      if (scenario === 'recreated') {
        // One batch of 100, then the cell is evicted and starts again before
        // its continuation runs: the new instance keeps the continuation.
        await fireDue();
        alarms = createCellAlarmCoordinator(
          alarmStorage,
          fixture.driver,
          logger,
        );
        await alarms.initialize();
        await createWorkflowCellRuntime({
          context: {
            address: 'workflow/retention-backfill',
            database: fixture.driver,
            alarms,
          },
          logger,
          definitions: new Map([
            [
              `${definition.name}:${definition.version}`,
              getWorkflowExecution(definition),
            ],
          ]),
          sweepRetainedInstances: true,
          retentionFallback: retention,
        });
        expect(platformAlarm).not.toBeNull();
        setSystemTime(new Date(Date.now() + 2_000));
      }
      await drain();
      // The run that has a retention is reached behind a full batch.
      expect(await fixture.storage.getInstance(installed)).toBeNull();
      if (withFallback) {
        // All 120 get a deadline and leave, though one wake handles 100.
        for (const id of retired)
          expect(await fixture.storage.getInstance(id)).toBeNull();
      } else {
        // Nothing to apply to the retired runs: they stay, without a deadline.
        expect(
          await fixture.storage.getInstance(retired[0] ?? ''),
        ).not.toBeNull();
        expect(
          await fixture.storage.getInstance(retired[119] ?? ''),
        ).not.toBeNull();
      }
    } finally {
      setSystemTime();
      await fixture.stop();
    }
  });
