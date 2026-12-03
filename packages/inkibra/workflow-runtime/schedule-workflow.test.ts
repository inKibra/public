import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { CellRuntimeContext } from '@inkibra/cell';
import { CellAddress } from '@inkibra/cell';
import { ReadBudget } from '@inkibra/dal-connection/read-safety';
import initLogger from '@inkibra/logger';
import {
  applyWorkflowScheduleOverride,
  createWorkflowScheduleClient,
  schedule,
  toWorkflowScheduleConfig,
  workflow,
  workflowScheduleAddress,
  workflowScheduleInstanceId,
  workflowScheduleWorkflowName,
  workflowScheduleWorkflowVersion,
  type WorkflowRetentionPolicy,
  type WorkflowScheduleConfig,
  type WorkflowScheduleSnapshot,
} from '@inkibra/workflow-api';
import { getWorkflowExecution } from '@inkibra/workflow-api/registry';
import { workflowScheduleSnapshotSchema } from '@inkibra/workflow-api/type-workflow-schedule.schemas';
import { ok } from 'neverthrow';
import { createCellAlarmCoordinator } from '../cell-runtime/cell-alarm-coordinator';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import { createRoutedWorkflowTransport } from './__tests__/fixtures/routed-workflow-transport';
import { createWorkflowInstanceFixture } from './__tests__/fixtures/workflow-storage';
import type { ScheduleProbePlan } from './__tests__/schedule-workflow.fixtures';
import {
  scheduleProbeCompletionSchema,
  scheduleProbeInputSchema,
  scheduleProbePlanSchema,
} from './__tests__/schedule-workflow.fixtures.schemas';
import {
  boundedScheduleDueAt,
  checkWorkflowScheduleTiming,
  nextScheduleWait,
  workflowScheduleRetryWaitMs,
} from './schedule-workflow';
import {
  createWorkflowCellRuntime,
  type WorkflowCellSchedules,
} from './workflow-cell-runtime';

const retention: WorkflowRetentionPolicy = {
  historyMs: 5 * 60_000,
  receiptMs: 60_000,
  failedMs: 5 * 60_000,
  pendingEventMs: 60_000,
};
const T0 = Date.parse('2026-01-01T00:03:00.000Z');

/** Each occurrence takes the next plan; it records when it started. */
const plans: ScheduleProbePlan[] = [];
/** Set by tests whose run is meant to throw inside a cell job. */
let tolerateJobFailures = false;
const starts: number[] = [];

const probe = workflow(
  {
    name: 'schedule-probe',
    version: '1',
    input: scheduleProbeInputSchema,
    events: {},
    outputs: {},
    retention,
    completion: scheduleProbeCompletionSchema,
  },
  async ({ input, step }) => {
    const plan = await step.run(
      { name: 'plan', schema: scheduleProbePlanSchema },
      async (): Promise<ScheduleProbePlan> => {
        starts.push(Date.now());
        return plans.shift() ?? { outcome: 'idle', holdMs: 0 };
      },
    );
    if (plan.holdMs > 0) await step.sleep('hold', plan.holdMs);
    if (plan.outcome === 'fail')
      return step.fail({ type: 'failure', reason: 'probe failed' });
    if (plan.outcome === 'throw') throw new Error('probe threw');
    return ok(
      plan.outcome === 'idle'
        ? { status: 'idle' }
        : { status: 'worked', detail: { label: input.label } },
    );
  },
  { placement: () => CellAddress.create('workflow', 'schedule-test') },
);

/** The same workflow at a new version, as after a deploy that bumped it. */
const probeV2 = workflow(
  {
    name: 'schedule-probe',
    version: '2',
    input: scheduleProbeInputSchema,
    events: {},
    outputs: {},
    retention,
    completion: scheduleProbeCompletionSchema,
  },
  async ({ step }) => {
    await step.run(
      { name: 'plan', schema: scheduleProbePlanSchema },
      async (): Promise<ScheduleProbePlan> => {
        starts.push(Date.now());
        return { outcome: 'idle', holdMs: 0 };
      },
    );
    return ok({ status: 'idle' });
  },
  { placement: () => CellAddress.create('workflow', 'schedule-test') },
);

function adaptive(
  scheduleId: string,
  baseMs: number,
  capMs: number,
  retryAfterMs = 30_000,
): WorkflowScheduleConfig {
  return {
    scheduleId,
    workflowName: probe.name,
    workflowVersion: probe.version,
    input: { label: scheduleId },
    timing: { kind: 'adaptive', baseMs, capMs },
    retryAfterMs,
    timeoutMs: 2 * 3_600_000,
    nudgeDelayMs: 0,
  };
}

function schedules(
  enabled: WorkflowScheduleConfig[],
  extra: Partial<WorkflowCellSchedules> = {},
): WorkflowCellSchedules {
  return {
    enabled,
    disabled: [],
    retiredInstanceIds: [],
    retention,
    ...extra,
  };
}

async function createHarness(name: string) {
  const fixture = await createPgliteWorkflowStorageFixture(name);
  const logger = initLogger(name);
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
  const wakes: { at: number; rows: number }[] = [];
  async function boot(cellSchedules: WorkflowCellSchedules | undefined) {
    const alarms = createCellAlarmCoordinator(
      alarmStorage,
      fixture.driver,
      logger,
    );
    await alarms.initialize();
    const context: CellRuntimeContext<typeof fixture.driver> = {
      address: 'workflow/schedule-test',
      database: fixture.driver,
      alarms,
    };
    const cell = await createWorkflowCellRuntime({
      context,
      logger,
      definitions: new Map([
        [`${probe.name}:${probe.version}`, getWorkflowExecution(probe)],
        [`${probeV2.name}:${probeV2.version}`, getWorkflowExecution(probeV2)],
      ]),
      schedules: cellSchedules,
      sweepRetainedInstances: true,
    });
    /** Runs every alarm due at the current (fake) time. */
    async function drain(): Promise<void> {
      for (let round = 0; round < 500; round++) {
        if (platformAlarm === null || platformAlarm > Date.now()) return;
        const budget = new ReadBudget(
          {
            rowsRead: 10_000_000,
            returnedBytes: 4_000_000_000,
            maxPageSize: 10_000,
          },
          undefined,
          'diagnostic',
        );
        await budget
          .run(() => alarms.runDue(Date.now()))
          .catch((error) => {
            if (!tolerateJobFailures) throw error;
          });
        wakes.push({
          at: Date.now(),
          rows: budget.usage.rowsRead + budget.usage.rowsReturned,
        });
      }
      throw new Error('Cell alarms did not settle');
    }
    const client = createWorkflowScheduleClient({
      address: 'workflow/schedule-test',
      transport: createRoutedWorkflowTransport(cell, logger),
    });
    return { cell, client, drain };
  }
  /** A run an earlier deploy started, at the id this schedule uses first. */
  async function seedOccurrence(
    scheduleId: string,
    occurrence: number,
    version: string,
  ) {
    const id = `${scheduleId}:${T0.toString(36)}.${occurrence}`;
    const now = new Date(T0).toISOString();
    await fixture.storage.saveInstance({
      ...createWorkflowInstanceFixture({
        id,
        workflowName: probe.name,
        version,
        now,
        input: { label: scheduleId },
      }),
      parent: {
        instanceId: workflowScheduleInstanceId(scheduleId),
        workflowName: workflowScheduleWorkflowName,
        workflowVersion: workflowScheduleWorkflowVersion,
        eventName: 'occurrenceSettled',
        token: `workflow-schedule:${scheduleId}:settled:${id}`,
      },
    });
    await fixture.storage.commitTransition({
      instanceId: id,
      updates: {
        status: 'waiting',
        waitTimeoutAt: new Date(T0 + 10 * 60_000).toISOString(),
        timeoutJobId: `seeded-${id}`,
      },
      events: [],
    });
  }
  async function advanceTo(at: number, drain: () => Promise<void>) {
    setSystemTime(new Date(at));
    await drain();
  }
  /** Advances to each next wake until `done` holds. */
  async function runUntil(
    done: () => boolean,
    drain: () => Promise<void>,
    limit = 1000,
  ) {
    for (let step = 0; step < limit && !done(); step++) {
      if (platformAlarm === null) throw new Error('No alarm is scheduled');
      await advanceTo(Math.max(platformAlarm, Date.now()), drain);
    }
    if (!done()) throw new Error('Condition not reached');
  }
  async function snapshot(
    scheduleId: string,
  ): Promise<WorkflowScheduleSnapshot> {
    const instance = await fixture.storage.getInstance(
      workflowScheduleInstanceId(scheduleId),
    );
    const validated = workflowScheduleSnapshotSchema.validate(
      instance?.snapshot,
    );
    if (!validated.success) throw new Error('Scheduler snapshot missing');
    return validated.data;
  }
  async function activeOccurrences(): Promise<number> {
    const running = await fixture.storage.listRunningInstances({
      workflowName: probe.name,
    });
    const waiting = await fixture.storage.listWaitingInstancesWithTimeout({
      workflowName: probe.name,
    });
    return running.length + waiting.length;
  }
  return {
    fixture,
    boot,
    bootWithoutSchedules: () => boot(undefined),
    seedOccurrence,
    advanceTo,
    runUntil,
    snapshot,
    activeOccurrences,
    wakes,
    nextAlarm: () => platformAlarm,
  };
}

function relativeStarts(): number[] {
  return starts.map((at) => (at - T0) / 1000);
}

describe('workflow schedules', () => {
  afterEach(() => {
    tolerateJobFailures = false;
    plans.length = 0;
    starts.length = 0;
    setSystemTime();
  });

  test('adaptive schedules double idle intervals to the cap and reset after work', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-adaptive');
    try {
      const { client, drain } = await harness.boot(
        schedules([adaptive('adaptive', 60_000, 240_000)]),
      );
      plans.push(
        ...(['idle', 'idle', 'idle', 'worked', 'idle', 'idle'] as const).map(
          (outcome) => ({ outcome, holdMs: 0 }),
        ),
      );
      const ensured = await client.ensure('local');
      expect(ensured._unsafeUnwrap()).toEqual({
        started: ['adaptive'],
        running: [],
        stopped: [],
        retained: [],
      });
      await drain();
      await harness.runUntil(() => starts.length >= 6, drain);
      expect(relativeStarts()).toEqual([0, 120, 360, 600, 660, 780]);
      const snapshot = await harness.snapshot('adaptive');
      expect(snapshot.last?.outcome).toBe('idle');
      expect(snapshot.intervalMs).toBe(240_000);
    } finally {
      await harness.fixture.stop();
    }
  });

  test('a failed occurrence waits onFailure.retryAfter and keeps the interval', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-failure');
    try {
      const { client, drain } = await harness.boot(
        schedules([adaptive('failing', 60_000, 600_000, 45_000)]),
      );
      plans.push(
        { outcome: 'idle', holdMs: 0 },
        { outcome: 'fail', holdMs: 0 },
        { outcome: 'idle', holdMs: 0 },
      );
      await client.ensure('local');
      await drain();
      await harness.runUntil(() => starts.length >= 4, drain);
      // idle → 120s; failure → retry after 45s at the same interval; idle → 240s.
      expect(relativeStarts()).toEqual([0, 120, 165, 405]);
      expect((await harness.snapshot('failing')).last?.outcome).toBe('idle');
    } finally {
      await harness.fixture.stop();
    }
  });

  test('cron schedules run at fixed times whatever the outcome', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-cron');
    try {
      const { client, drain } = await harness.boot(
        schedules([
          {
            ...adaptive('cron', 60_000, 60_000, 120_000),
            timing: { kind: 'cron', cron: '*/10 * * * *', timezone: 'UTC' },
          },
        ]),
      );
      plans.push(
        { outcome: 'worked', holdMs: 0 },
        { outcome: 'idle', holdMs: 0 },
        { outcome: 'fail', holdMs: 0 },
        { outcome: 'idle', holdMs: 0 },
      );
      await client.ensure('local');
      await drain();
      expect(starts).toEqual([]);
      await harness.runUntil(() => starts.length >= 5, drain);
      // 00:10, 00:20, 00:30 fails → retry 00:32, then back on 00:40.
      expect(relativeStarts()).toEqual([420, 1020, 1620, 1740, 2220]);
    } finally {
      await harness.fixture.stop();
    }
  });

  test('cron retries back off and stop at maxRetries until the next cron time', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-cron-retries');
    try {
      const { client, drain } = await harness.boot(
        schedules([
          {
            ...adaptive('cron-retries', 60_000, 60_000, 15 * 60_000),
            timing: { kind: 'cron', cron: '0 * * * *', timezone: 'UTC' },
            maxRetries: 2,
            retryBackoff: { kind: 'multiplier', factor: 2 },
          },
        ]),
      );
      plans.push(
        ...(
          ['fail', 'fail', 'fail', 'fail', 'fail', 'idle', 'idle'] as const
        ).map((outcome) => ({ outcome, holdMs: 0 })),
      );
      await client.ensure('local');
      await drain();
      await harness.runUntil(() => starts.length >= 7, drain);
      // 01:00 fails → 01:15, 01:45 (15m, then 30m); two retries spent, so
      // 02:00; it fails → 02:15, 02:45 idle → 03:00.
      expect(relativeStarts()).toEqual([
        3420, 4320, 6120, 7020, 7920, 9720, 10620,
      ]);
      expect((await harness.snapshot('cron-retries')).retry).toBeUndefined();
    } finally {
      await harness.fixture.stop();
    }
  });

  test('a cron retry never passes the next cron time, which starts the count again', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-cron-retry-cap');
    try {
      const { client, drain } = await harness.boot(
        schedules([
          {
            ...adaptive('cron-cap', 60_000, 60_000, 15 * 60_000),
            timing: { kind: 'cron', cron: '0 * * * *', timezone: 'UTC' },
            retryBackoff: { kind: 'multiplier', factor: 3 },
          },
        ]),
      );
      plans.push(
        ...(['fail', 'fail', 'fail', 'idle'] as const).map((outcome) => ({
          outcome,
          holdMs: 0,
        })),
      );
      await client.ensure('local');
      await drain();
      await harness.runUntil(() => starts.length >= 4, drain);
      // 01:00 fails → 01:15 fails → the 45m retry would pass 02:00, so 02:00;
      // it fails → 02:15 (the first retry's wait again).
      expect(relativeStarts()).toEqual([3420, 4320, 7020, 7920]);
      const snapshot = await harness.snapshot('cron-cap');
      expect(snapshot.last?.outcome).toBe('idle');
      expect(snapshot.retry).toBeUndefined();
    } finally {
      await harness.fixture.stop();
    }
  });

  test('a nudge runs a waiting schedule at once and resets its interval', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-nudge');
    try {
      const { client, drain } = await harness.boot(
        schedules([adaptive('nudged', 60_000, 3_600_000)]),
      );
      await client.ensure('local');
      await drain();
      await harness.runUntil(() => starts.length >= 4, drain);
      // 0, 120, 360, 840: the interval is now 960s.
      expect(relativeStarts()).toEqual([0, 120, 360, 840]);
      await harness.advanceTo(T0 + 900_000, drain);
      const nudged = await client.nudge('nudged');
      expect(nudged._unsafeUnwrap().resumedInstances).toBe(1);
      await drain();
      expect(relativeStarts().at(-1)).toBe(900);
      await harness.runUntil(() => starts.length >= 6, drain);
      // The nudged run resets to base: idle → 120s, then 240s.
      expect(relativeStarts().slice(4)).toEqual([900, 1020]);
    } finally {
      await harness.fixture.stop();
    }
  });

  test('nudges during a running occurrence coalesce into one follow-up and occurrences never overlap', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-coalesce');
    try {
      const { client, drain } = await harness.boot(
        schedules([adaptive('busy', 60_000, 3_600_000)]),
      );
      plans.push(
        { outcome: 'worked', holdMs: 30_000 },
        { outcome: 'idle', holdMs: 0 },
      );
      await client.ensure('local');
      await drain();
      expect(relativeStarts()).toEqual([0]);
      await harness.advanceTo(T0 + 10_000, drain);
      expect(
        (await client.nudge('busy'))._unsafeUnwrap().resumedInstances,
      ).toBe(1);
      await drain();
      await harness.advanceTo(T0 + 20_000, drain);
      expect(
        (await client.nudge('busy'))._unsafeUnwrap().resumedInstances,
      ).toBe(1);
      await drain();
      expect(relativeStarts()).toEqual([0]);
      expect(await harness.activeOccurrences()).toBe(1);
      await harness.advanceTo(T0 + 30_000, drain);
      // The occurrence settled; both nudges became exactly one immediate run.
      expect(relativeStarts()).toEqual([0, 30]);
      expect(await harness.activeOccurrences()).toBe(0);
      await harness.runUntil(() => starts.length >= 3, drain);
      expect(relativeStarts()).toEqual([0, 30, 150]);
    } finally {
      await harness.fixture.stop();
    }
  });

  test('with a nudge delay, a burst of nudges batches into one run and steady nudges never starve it', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-nudge-delay');
    try {
      const { client, drain } = await harness.boot(
        schedules([
          {
            ...adaptive('batched', 300_000, 86_400_000),
            nudgeDelayMs: 120_000,
          },
        ]),
      );
      await client.ensure('local');
      await drain();
      // The first run is idle: the next is due at 600s.
      expect(relativeStarts()).toEqual([0]);
      const nudgeAt = async (seconds: number) => {
        await harness.advanceTo(T0 + seconds * 1000, drain);
        expect(
          (await client.nudge('batched'))._unsafeUnwrap().resumedInstances,
        ).toBe(1);
        await drain();
      };
      // A burst: the first nudge sets the run 120s later; the rest join it.
      await nudgeAt(60);
      await nudgeAt(120);
      await nudgeAt(170);
      expect(relativeStarts()).toEqual([0]);
      await harness.advanceTo(T0 + 180_000, drain);
      expect(relativeStarts()).toEqual([0, 180]);
      // A nudge every minute: a run every two minutes, never postponed.
      for (const seconds of [240, 300, 360, 420, 480, 540])
        await nudgeAt(seconds);
      await harness.advanceTo(T0 + 600_000, drain);
      expect(relativeStarts()).toEqual([0, 180, 360, 480, 600]);
      // Served nudges reset to base: idle → 600s, so the next run is at 1200s.
      await harness.runUntil(() => starts.length >= 6, drain);
      expect(relativeStarts().at(-1)).toBe(1200);
    } finally {
      await harness.fixture.stop();
    }
    // About sixteen advance/nudge/drain cycles against real PGlite storage:
    // 3-5s locally, and past the 5s default on a loaded CI runner.
  }, 15_000);

  test('with a nudge delay, a nudge during a run starts the next one that long after the nudge', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-nudge-delay-running');
    try {
      const { client, drain } = await harness.boot(
        schedules([
          { ...adaptive('held', 300_000, 86_400_000), nudgeDelayMs: 120_000 },
        ]),
      );
      plans.push({ outcome: 'worked', holdMs: 60_000 });
      await client.ensure('local');
      await drain();
      await harness.advanceTo(T0 + 10_000, drain);
      expect(
        (await client.nudge('held'))._unsafeUnwrap().resumedInstances,
      ).toBe(1);
      await drain();
      await harness.advanceTo(T0 + 60_000, drain);
      // Settled at 60s: not at once, not at the 300s base, but 10s + 120s.
      expect(relativeStarts()).toEqual([0]);
      expect(await harness.activeOccurrences()).toBe(0);
      await harness.runUntil(() => starts.length >= 2, drain);
      expect(relativeStarts()).toEqual([0, 130]);
    } finally {
      await harness.fixture.stop();
    }
  });

  test('ensure is idempotent, stops disabled and retired instances, and undeclared schedules end themselves', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-ensure');
    try {
      const first = await harness.boot(
        schedules([
          adaptive('kept', 60_000, 60_000),
          adaptive('dropped', 60_000, 60_000),
        ]),
      );
      // A retired loop whose definition is no longer installed, mid-sleep.
      await harness.fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'legacy-loop',
          workflowName: 'retired-loop',
          now: new Date(T0).toISOString(),
        }),
      );
      await harness.fixture.storage.commitTransition({
        instanceId: 'legacy-loop',
        updates: {
          status: 'waiting',
          waitTimeoutAt: new Date(T0 + 86_400_000).toISOString(),
        },
        events: [],
      });
      await first.drain();
      expect((await first.client.ensure('local'))._unsafeUnwrap()).toEqual({
        started: ['kept', 'dropped'],
        running: [],
        stopped: [],
        retained: [],
      });
      expect((await first.client.ensure('local'))._unsafeUnwrap()).toEqual({
        started: [],
        running: ['kept', 'dropped'],
        stopped: [],
        retained: [],
      });
      await first.drain();

      // Redeploy: `kept` disabled here, `dropped` no longer declared at all.
      const second = await harness.boot(
        schedules([], {
          disabled: ['kept'],
          retiredInstanceIds: ['legacy-loop'],
        }),
      );
      expect((await second.client.ensure('local'))._unsafeUnwrap()).toEqual({
        started: [],
        running: [],
        stopped: [workflowScheduleInstanceId('kept'), 'legacy-loop'],
        retained: [],
      });
      expect(
        (await second.client.ensure('local'))._unsafeUnwrap().stopped,
      ).toEqual([]);
      const dropped = async () =>
        harness.fixture.storage.getInstance(
          workflowScheduleInstanceId('dropped'),
        );
      for (let wake = 0; wake < 5; wake++) {
        if ((await dropped())?.status === 'completed') break;
        const next = harness.nextAlarm();
        if (next === null) break;
        await harness.advanceTo(Math.max(next, Date.now()), second.drain);
      }
      expect((await dropped())?.status).toBe('completed');
      // An undeclared schedule ends itself (`removed`) on its next wake.
      expect((await dropped())?.retainUntil).toBeDefined();
      const legacy = await harness.fixture.storage.getInstance('legacy-loop');
      expect(legacy?.status).toBe('cancelled');
      // Its definition is gone; the schedules' retention still removes it.
      expect(legacy?.retainUntil).toBeDefined();

      // Enabling again restarts the ended schedule with fresh occurrence ids.
      const third = await harness.boot(
        schedules([adaptive('kept', 60_000, 60_000)]),
      );
      expect((await third.client.ensure('local'))._unsafeUnwrap()).toEqual({
        started: ['kept'],
        running: [],
        stopped: [],
        retained: [],
      });
    } finally {
      await harness.fixture.stop();
    }
  });

  test('a deploy that shortens the cadence wakes the waiting scheduler onto the new bound', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-reconfigure');
    try {
      const first = await harness.boot(
        schedules([adaptive('shrinking', 60_000, 3_600_000)]),
      );
      await first.client.ensure('local');
      await first.drain();
      await harness.runUntil(() => starts.length >= 4, first.drain);
      // 0, 120, 360, 840: the next run is 960s after the last.
      expect(relativeStarts()).toEqual([0, 120, 360, 840]);
      await harness.advanceTo(T0 + 900_000, first.drain);
      const second = await harness.boot(
        schedules([adaptive('shrinking', 60_000, 120_000)]),
      );
      expect((await second.client.ensure('local'))._unsafeUnwrap()).toEqual({
        started: [],
        running: ['shrinking'],
        stopped: [],
        retained: [],
      });
      await second.drain();
      await harness.runUntil(() => starts.length >= 5, second.drain);
      // Bounded by the new 120s cap from the last run (840 + 120), not 1800.
      expect(relativeStarts().at(-1)).toBe(960);
    } finally {
      await harness.fixture.stop();
    }
  });

  test('a run whose version is no longer installed is cancelled and the next run uses the declared version', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-version-retired');
    try {
      // Left by an earlier deploy at the id the scheduler will use first.
      await harness.seedOccurrence('versioned', 0, '0');
      const { client, drain } = await harness.boot(
        schedules([adaptive('versioned', 60_000, 60_000, 30_000)]),
      );
      await client.ensure('local');
      await drain();
      const snapshot = await harness.snapshot('versioned');
      expect(
        (
          await harness.fixture.storage.getInstance(
            `versioned:${snapshot.generation}.0`,
          )
        )?.status,
      ).toBe('cancelled');
      expect(snapshot.last).toMatchObject({ occurrence: 0, outcome: 'failed' });
      await harness.runUntil(() => starts.length >= 1, drain);
      expect(relativeStarts()).toEqual([30]);
      const next = await harness.fixture.storage.getInstance(
        `versioned:${snapshot.generation}.1`,
      );
      expect(next?.version).toBe('1');
    } finally {
      await harness.fixture.stop();
    }
  });

  test('a run of another installed version is carried to completion, not cancelled', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-version-carrier');
    try {
      await harness.seedOccurrence('carried', 0, probeV2.version);
      const { client, drain } = await harness.boot(
        schedules([adaptive('carried', 60_000, 60_000, 30_000)]),
      );
      await client.ensure('local');
      await drain();
      const snapshot = await harness.snapshot('carried');
      const carried = `carried:${snapshot.generation}.0`;
      expect((await harness.fixture.storage.getInstance(carried))?.status).toBe(
        'waiting',
      );
      // The carried run finishes on its own (at 10 minutes) and settles
      // the schedule, which then starts the declared version.
      await harness.runUntil(() => starts.length >= 2, drain);
      expect(relativeStarts()).toEqual([600, 660]);
      expect((await harness.fixture.storage.getInstance(carried))?.status).toBe(
        'completed',
      );
      expect(
        (
          await harness.fixture.storage.getInstance(
            `carried:${snapshot.generation}.1`,
          )
        )?.version,
      ).toBe('1');
    } finally {
      await harness.fixture.stop();
    }
  });

  test('a run that throws settles the schedule at once, not at its guard', async () => {
    setSystemTime(new Date(T0));
    tolerateJobFailures = true;
    const harness = await createHarness('schedule-throw');
    try {
      plans.push({ outcome: 'throw', holdMs: 0 });
      const { client, drain } = await harness.boot(
        schedules([adaptive('throwing', 60_000, 60_000, 30_000)]),
      );
      await client.ensure('local');
      await drain();
      expect((await harness.snapshot('throwing')).last).toMatchObject({
        occurrence: 0,
        outcome: 'failed',
      });
      await harness.runUntil(() => starts.length >= 2, drain);
      expect(relativeStarts()).toEqual([0, 30]);
    } finally {
      await harness.fixture.stop();
    }
  });

  test('a run past its timeout is cancelled and counted as a failure', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-timeout');
    try {
      plans.push({ outcome: 'worked', holdMs: 3 * 3_600_000 });
      const { client, drain } = await harness.boot(
        schedules([
          {
            ...adaptive('stuck', 60_000, 60_000, 30_000),
            timeoutMs: 3_600_000,
          },
        ]),
      );
      await client.ensure('local');
      await drain();
      await harness.runUntil(() => starts.length >= 2, drain);
      const snapshot = await harness.snapshot('stuck');
      expect(
        (
          await harness.fixture.storage.getInstance(
            `stuck:${snapshot.generation}.0`,
          )
        )?.status,
      ).toBe('cancelled');
      // Cancelled within a guard interval of its 1h timeout, then retried
      // after `retryAfter`.
      const [, second] = relativeStarts();
      expect(second).toBeGreaterThanOrEqual(3600 + 30);
      expect(second).toBeLessThanOrEqual(3600 + 30 + 60);
      expect(await harness.activeOccurrences()).toBeLessThanOrEqual(1);
    } finally {
      await harness.fixture.stop();
    }
  });

  test('removing or disabling a schedule ends its running run too', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-stop-run');
    try {
      plans.push(
        { outcome: 'worked', holdMs: 3_600_000 },
        { outcome: 'worked', holdMs: 3_600_000 },
      );
      const first = await harness.boot(
        schedules([
          adaptive('removed', 60_000, 60_000),
          adaptive('disabled', 60_000, 60_000),
        ]),
      );
      await first.client.ensure('local');
      await first.drain();
      expect(await harness.activeOccurrences()).toBe(2);
      const removedSnapshot = await harness.snapshot('removed');
      const disabledSnapshot = await harness.snapshot('disabled');
      // Redeploy without `removed`, with `disabled` switched off. This cell
      // hosts no enabled schedule any more.
      const second = await harness.boot(
        schedules([], { disabled: ['disabled'] }),
      );
      await second.client.ensure('local');
      expect(
        (
          await harness.fixture.storage.getInstance(
            `disabled:${disabledSnapshot.generation}.0`,
          )
        )?.status,
      ).toBe('cancelled');
      // The removed schedule ends itself (and its run) at its next wake.
      await harness.advanceTo(T0 + 16 * 60_000, second.drain);
      expect(
        (
          await harness.fixture.storage.getInstance(
            `removed:${removedSnapshot.generation}.0`,
          )
        )?.status,
      ).toBe('cancelled');
      expect(
        (
          await harness.fixture.storage.getInstance(
            workflowScheduleInstanceId('removed'),
          )
        )?.status,
      ).toBe('completed');
      expect(await harness.activeOccurrences()).toBe(0);
    } finally {
      await harness.fixture.stop();
    }
  });

  test('a scheduler left in a cell that hosts no schedules still ends itself', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-orphan-cell');
    try {
      const first = await harness.boot(
        schedules([adaptive('orphan', 60_000, 60_000)]),
      );
      await first.client.ensure('local');
      await first.drain();
      // Redeploy: this cell is given no schedules at all.
      const second = await harness.bootWithoutSchedules();
      await harness.advanceTo(T0 + 5 * 60_000, second.drain);
      expect(
        (
          await harness.fixture.storage.getInstance(
            workflowScheduleInstanceId('orphan'),
          )
        )?.status,
      ).toBe('completed');
    } finally {
      await harness.fixture.stop();
    }
  });

  test('scheduler reads and history stay flat across many occurrences and retention removes settled ones', async () => {
    setSystemTime(new Date(T0));
    const harness = await createHarness('schedule-flat');
    try {
      const { client, drain } = await harness.boot(
        schedules([adaptive('steady', 60_000, 60_000)]),
      );
      await client.ensure('local');
      await drain();
      await harness.runUntil(() => starts.length >= 80, drain, 5000);
      // Rows read by everything the cell did at each occurrence's start time.
      const occurrenceWakes = starts.map((at) => ({
        rows: harness.wakes
          .filter((wake) => wake.at === at)
          .reduce((sum, wake) => sum + wake.rows, 0),
      }));
      const early = occurrenceWakes.slice(5, 15);
      const late = occurrenceWakes.slice(-10);
      const mean = (values: { rows: number }[]) =>
        values.reduce((sum, wake) => sum + wake.rows, 0) / values.length;
      console.log('rows per occurrence wake', {
        early: mean(early),
        late: mean(late),
      });
      expect(late.length).toBe(10);
      expect(mean(late)).toBeLessThanOrEqual(mean(early) * 1.2 + 5);

      const history = await harness.fixture.storage.getEvents(
        workflowScheduleInstanceId('steady'),
      );
      expect(history.length).toBeLessThan(40);

      const snapshot = await harness.snapshot('steady');
      expect(snapshot.occurrence).toBeGreaterThanOrEqual(80);
      const occurrence = (n: number) =>
        harness.fixture.storage.getInstance(
          `steady:${snapshot.generation}.${n}`,
        );
      // Retention (5 minutes) has removed early occurrences and their history.
      expect(await occurrence(0)).toBeNull();
      expect(
        await harness.fixture.storage.getEvents(
          `steady:${snapshot.generation}.0`,
        ),
      ).toEqual([]);
      expect(await occurrence(snapshot.occurrence - 1)).not.toBeNull();
    } finally {
      await harness.fixture.stop();
    }
  }, 300_000);
});

describe('schedule declarations', () => {
  test('schedule() parses durations, places on the workflow cell, and applies overrides', () => {
    const declared = schedule(probe, {
      id: 'probe',
      input: { label: 'p' },
      every: { base: '1m', cap: '15m' },
      onFailure: { retryAfter: '5m' },
    })._unsafeUnwrap();
    expect(toWorkflowScheduleConfig(declared)).toEqual({
      scheduleId: 'probe',
      workflowName: 'schedule-probe',
      workflowVersion: '1',
      input: { label: 'p' },
      timing: { kind: 'adaptive', baseMs: 60_000, capMs: 900_000 },
      retryAfterMs: 300_000,
      timeoutMs: 3_600_000,
      nudgeDelayMs: 0,
    });
    expect(workflowScheduleAddress(declared)._unsafeUnwrap()).toBe(
      'workflow/schedule-test',
    );
    const preview = applyWorkflowScheduleOverride(declared, {
      base: '5m',
      cap: '1h',
    })._unsafeUnwrap();
    expect(preview.timing).toEqual({
      kind: 'adaptive',
      baseMs: 300_000,
      capMs: 3_600_000,
    });
    expect(
      applyWorkflowScheduleOverride(
        schedule(probe, {
          id: 'batched',
          input: { label: 'p' },
          every: { base: '5m', cap: '1d' },
          nudge: { delay: '2m' },
          onFailure: { retryAfter: '5m' },
        })._unsafeUnwrap(),
        { nudgeDelay: '30s' },
      )._unsafeUnwrap().nudgeDelayMs,
    ).toBe(30_000);
    expect(
      applyWorkflowScheduleOverride(declared, {
        enabled: false,
      })._unsafeUnwrap().enabled,
    ).toBe(false);
    expect(
      applyWorkflowScheduleOverride(declared, { cron: '0 * * * *' }).isErr(),
    ).toBe(true);
    expect(
      schedule(probe, {
        id: 'bad',
        input: { label: 'p' },
        every: { base: '1h', cap: '1m' },
        onFailure: { retryAfter: '5m' },
      }).isErr(),
    ).toBe(true);
    const cron = schedule(probe, {
      id: 'hourly',
      input: { label: 'p' },
      cron: '0 * * * *',
      onFailure: { retryAfter: '15m' },
    })._unsafeUnwrap();
    expect(cron.timing).toEqual({
      kind: 'cron',
      cron: '0 * * * *',
      timezone: 'UTC',
    });
  });

  test('checkWorkflowScheduleTiming rejects an unreadable cron or timezone', () => {
    const cron = (expression: string, timezone: string) =>
      checkWorkflowScheduleTiming({
        scheduleId: 'cron',
        timing: { kind: 'cron', cron: expression, timezone },
      });
    expect(cron('0 * * * *', 'UTC').isOk()).toBe(true);
    expect(cron('0 * * * *', 'America/New_York').isOk()).toBe(true);
    expect(cron('every hour', 'UTC').isErr()).toBe(true);
    expect(cron('0 * * * *', 'Mars/Olympus_Mons').isErr()).toBe(true);
  });

  test('nextScheduleWait clamps a reconfigured interval into the new bounds', () => {
    const now = new Date(T0);
    const config = adaptive('clamp', 60_000, 120_000);
    expect(
      nextScheduleWait(config, { intervalMs: 3_600_000 }, 'idle', now),
    ).toEqual({
      intervalMs: 120_000,
      dueAt: new Date(T0 + 120_000),
    });
    expect(
      nextScheduleWait(config, { intervalMs: 120_000 }, 'worked', now),
    ).toEqual({
      intervalMs: 60_000,
      dueAt: new Date(T0 + 60_000),
    });
  });

  test('retry waits follow the backoff: a multiplier, or intervals whose last repeats', () => {
    const wait = (
      retryBackoff: WorkflowScheduleConfig['retryBackoff'],
      retries: number[],
    ) =>
      retries.map((retry) =>
        workflowScheduleRetryWaitMs(
          { retryAfterMs: 15 * 60_000, retryBackoff },
          retry,
        ),
      );
    expect(wait(undefined, [1, 2, 5])).toEqual([900_000, 900_000, 900_000]);
    expect(wait({ kind: 'multiplier', factor: 2 }, [1, 2, 3])).toEqual([
      900_000, 1_800_000, 3_600_000,
    ]);
    expect(
      wait(
        { kind: 'intervals', intervalsMs: [1_800_000, 7_200_000] },
        [1, 2, 3, 4],
      ),
    ).toEqual([900_000, 1_800_000, 7_200_000, 7_200_000]);
    // A multiplier never grows a wait past the longest schedule duration.
    expect(wait({ kind: 'multiplier', factor: 10 }, [40])).toEqual([
      30 * 24 * 3_600_000,
    ]);
  });

  test('nextScheduleWait counts retries per scheduled run and caps them at the next cron time', () => {
    const now = new Date(T0);
    const adaptiveRetries: WorkflowScheduleConfig = {
      ...adaptive('retries', 60_000, 600_000, 30_000),
      maxRetries: 2,
      retryBackoff: { kind: 'multiplier', factor: 2 },
    };
    // First and second retries back off; the third failure waits the interval.
    expect(
      nextScheduleWait(adaptiveRetries, { intervalMs: 240_000 }, 'failed', now),
    ).toEqual({
      intervalMs: 240_000,
      dueAt: new Date(T0 + 30_000),
      retry: 1,
    });
    expect(
      nextScheduleWait(
        adaptiveRetries,
        { intervalMs: 240_000, retry: 1 },
        'failed',
        now,
      ),
    ).toEqual({ intervalMs: 240_000, dueAt: new Date(T0 + 60_000), retry: 2 });
    expect(
      nextScheduleWait(
        adaptiveRetries,
        { intervalMs: 240_000, retry: 2 },
        'failed',
        now,
      ),
    ).toEqual({ intervalMs: 240_000, dueAt: new Date(T0 + 240_000) });
    // A retry that succeeds ends the count.
    expect(
      nextScheduleWait(
        adaptiveRetries,
        { intervalMs: 240_000, retry: 1 },
        'worked',
        now,
      ),
    ).toEqual({ intervalMs: 60_000, dueAt: new Date(T0 + 60_000) });
    // maxRetries 0: a failure waits for the next scheduled run.
    expect(
      nextScheduleWait(
        { ...adaptiveRetries, maxRetries: 0 },
        { intervalMs: 240_000 },
        'failed',
        now,
      ),
    ).toEqual({ intervalMs: 240_000, dueAt: new Date(T0 + 240_000) });

    // 00:03; hourly at :00.
    const hourly: WorkflowScheduleConfig = {
      ...adaptive('hourly', 60_000, 60_000, 15 * 60_000),
      timing: { kind: 'cron', cron: '0 * * * *', timezone: 'UTC' },
      retryBackoff: { kind: 'multiplier', factor: 2 },
    };
    expect(
      nextScheduleWait(hourly, { intervalMs: 0, retry: 1 }, 'failed', now),
    ).toEqual({
      intervalMs: 0,
      dueAt: new Date(T0 + 30 * 60_000),
      retry: 2,
    });
    // The third retry (60m) would pass 01:00: the cron time wins, uncounted.
    expect(
      nextScheduleWait(hourly, { intervalMs: 0, retry: 2 }, 'failed', now),
    ).toEqual({ intervalMs: 0, dueAt: new Date('2026-01-01T01:00:00.000Z') });
  });

  test('an existing schedule without maxRetries or backoff retries as before', () => {
    const now = new Date(T0);
    const config = adaptive('legacy', 60_000, 600_000, 45_000);
    for (const retry of [undefined, 1, 7])
      expect(
        nextScheduleWait(config, { intervalMs: 120_000, retry }, 'failed', now),
      ).toEqual({
        intervalMs: 120_000,
        dueAt: new Date(T0 + 45_000),
        retry: (retry ?? 0) + 1,
      });
    // A failed run's snapshot saved before retry counting: bounded by retryAfter.
    const settled: WorkflowScheduleSnapshot = {
      scheduleId: 'legacy',
      generation: 'g',
      occurrence: 3,
      intervalMs: 120_000,
      dueAt: new Date(T0 + 45_000).toISOString(),
      last: {
        occurrence: 2,
        instanceId: 'legacy:g.2',
        outcome: 'failed',
        settledAt: new Date(T0).toISOString(),
      },
    };
    expect(
      boundedScheduleDueAt({ ...config, retryAfterMs: 30_000 }, settled),
    ).toEqual(new Date(T0 + 30_000));
    // With retries spent, the bound is the interval, not retryAfter.
    expect(
      boundedScheduleDueAt(
        { ...config, retryAfterMs: 30_000, maxRetries: 1 },
        { ...settled, dueAt: new Date(T0 + 120_000).toISOString() },
      ),
    ).toEqual(new Date(T0 + 120_000));
  });

  test('schedule() parses and validates onFailure, and overrides adjust it', () => {
    const declare = (onFailure: Parameters<typeof schedule>[1]['onFailure']) =>
      schedule(probe, {
        id: 'retrying',
        input: { label: 'p' },
        cron: '0 * * * *',
        onFailure,
      });
    const declared = declare({
      retryAfter: '15m',
      maxRetries: 2,
      backoff: 2,
    })._unsafeUnwrap();
    expect(toWorkflowScheduleConfig(declared)).toMatchObject({
      retryAfterMs: 900_000,
      maxRetries: 2,
      retryBackoff: { kind: 'multiplier', factor: 2 },
    });
    expect(
      declare({ retryAfter: '15m', backoff: ['30m', '2h'] })._unsafeUnwrap()
        .retryBackoff,
    ).toEqual({ kind: 'intervals', intervalsMs: [1_800_000, 7_200_000] });
    const plain = toWorkflowScheduleConfig(
      declare({ retryAfter: '15m' })._unsafeUnwrap(),
    );
    expect('maxRetries' in plain || 'retryBackoff' in plain).toBe(false);
    for (const invalid of [
      { retryAfter: '15m', maxRetries: -1 },
      { retryAfter: '15m', maxRetries: 1.5 },
      { retryAfter: '15m', backoff: 0.5 },
      { retryAfter: '15m', backoff: [] },
      { retryAfter: '15m', backoff: ['30 minutes'] },
    ])
      expect(declare(invalid)._unsafeUnwrapErr().data.reason).toBe(
        'invalid-failure-policy',
      );
    const overridden = applyWorkflowScheduleOverride(declared, {
      maxRetries: 0,
      backoff: ['1h'],
    })._unsafeUnwrap();
    expect(overridden.maxRetries).toBe(0);
    expect(overridden.retryBackoff).toEqual({
      kind: 'intervals',
      intervalsMs: [3_600_000],
    });
    expect(
      applyWorkflowScheduleOverride(declared, {
        retryAfter: '5m',
      })._unsafeUnwrap(),
    ).toMatchObject({
      retryAfterMs: 300_000,
      maxRetries: 2,
      retryBackoff: { kind: 'multiplier', factor: 2 },
    });
  });
});
