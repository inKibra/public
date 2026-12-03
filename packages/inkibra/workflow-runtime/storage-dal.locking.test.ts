import { describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { DrizzleDriver } from '@inkibra/dal-connection/drivers/drizzle-driver';
import { ReadBudget } from '@inkibra/dal-connection/read-safety';
import initLogger from '@inkibra/logger';
import { drizzle } from 'drizzle-orm/pglite';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import { createWorkflowInstanceFixture } from './__tests__/fixtures/workflow-storage';
import { DalWorkflowStorage } from './storage-dal';
import {
  WORKFLOW_COLLECTION,
  WORKFLOW_INSTANCE_TYPE,
} from './storage-dal.table';
import type {
  WorkflowEventType,
  WorkflowTransitionCommit,
  WorkflowTransitionEventInput,
} from '@inkibra/workflow-api/type-workflow';
import type { JsonObject, JsonValue } from '@inkibra/api-base/json-value';

function assertNoHistoryArrays(value: JsonValue): void {
  if (value === null || Object(value) !== value) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      // Only object elements can be event- or output-shaped. Strings are
      // explicitly fine — `eventTokens` is a legitimate bounded string array
      // and must keep passing.
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        expect(Object.hasOwn(item, 'eventType')).toBe(false);
        expect(Object.hasOwn(item, 'correlation')).toBe(false);
        expect(Object.hasOwn(item, 'kind')).toBe(false);
      }
      assertNoHistoryArrays(item);
    }
    return;
  }

  for (const [, child] of Object.entries(value ?? {})) {
    assertNoHistoryArrays(child);
  }
}

function parseTracePayload(entry: { params: unknown[] }): JsonObject {
  const payload = entry.params[5];
  expect(payload).toBeString();
  return JSON.parse(payload as string) as JsonObject;
}

describe('dal workflow storage locking', () => {
  test('enforces executionId ownership for heartbeat and unlock', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-locking-test',
    );

    try {
      const now = new Date().toISOString();
      const input = { body: 'retained state'.repeat(16_384) };
      const budget = new ReadBudget({
        rowsRead: 16,
        returnedBytes: 1024,
        maxPageSize: 100,
      });
      await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'instance-lock-1',
          workflowName: 'lock-test',
          now,
          input,
        }),
      );

      const locked = await fixture.storage.lockInstance(
        'instance-lock-1',
        'exec-1',
        30_000,
      );
      expect(locked?.lock?.executionId).toBe('exec-1');

      const lockRetry = await fixture.storage.lockInstance(
        'instance-lock-1',
        'exec-2',
        30_000,
      );
      expect(lockRetry).toBeNull();

      const wrongHeartbeat = await budget.run(() =>
        fixture.storage.heartbeatLock('instance-lock-1', 'exec-2', 60_000),
      );
      expect(wrongHeartbeat).toBe(false);

      const heartbeatOk = await budget.run(() =>
        fixture.storage.heartbeatLock('instance-lock-1', 'exec-1', 60_000),
      );
      expect(heartbeatOk).toBe(true);

      await budget.run(() =>
        fixture.storage.unlockInstance('instance-lock-1', 'exec-2'),
      );
      const stillLocked = await fixture.storage.getInstance('instance-lock-1');
      expect(stillLocked?.lock?.executionId).toBe('exec-1');

      await budget.run(() =>
        fixture.storage.unlockInstance('instance-lock-1', 'exec-1'),
      );
      const unlocked = await fixture.storage.getInstance('instance-lock-1');
      expect(unlocked?.lock).toBeUndefined();
      expect(unlocked?.input).toEqual(input);
    } finally {
      await fixture.stop();
    }
  });

  test('loads authoritative history for one aggregate despite unrelated aggregates', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-events-volume-test',
    );

    try {
      const timestamp = new Date('2026-01-01T00:00:00.000Z').toISOString();
      const targetInstanceId = 'instance-events-target';
      const unrelatedInstanceId = 'instance-events-unrelated';
      const targetCount = 1001;

      await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: targetInstanceId,
          workflowName: 'event-volume-target',
          now: timestamp,
        }),
      );
      await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: unrelatedInstanceId,
          workflowName: 'event-volume-unrelated',
          now: timestamp,
        }),
      );
      await fixture.storage.commitTransition({
        instanceId: unrelatedInstanceId,
        events: Array.from({ length: 25 }, (_, index) => ({
          eventType: 'stage_completed',
          payload: { index },
          timestamp: new Date(Date.parse(timestamp) + index).toISOString(),
        })),
        now: timestamp,
      });

      await fixture.storage.commitTransition({
        instanceId: targetInstanceId,
        events: Array.from({ length: targetCount }, (_, index) => ({
          eventType:
            index % 2 === 0
              ? ('stage_completed' satisfies WorkflowEventType)
              : ('event_received' satisfies WorkflowEventType),
          payload: { index },
          timestamp: new Date(Date.parse(timestamp) + index).toISOString(),
        })),
        now: timestamp,
      });

      const allTargetEvents = await fixture.storage.getEvents(targetInstanceId);
      expect(allTargetEvents).toHaveLength(targetCount);
      expect(allTargetEvents.map((event) => event.instanceId)).toEqual(
        Array.from({ length: targetCount }, () => targetInstanceId),
      );

      const receivedEvents = await fixture.storage.getEvents(
        targetInstanceId,
        'event_received',
      );
      expect(receivedEvents).toHaveLength(Math.floor(targetCount / 2));
      expect(
        receivedEvents.every((event) => event.eventType === 'event_received'),
      ).toBe(true);
    } finally {
      await fixture.stop();
    }
  });

  test('orders same-timestamp authoritative aggregate events deterministically', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-events-order-test',
    );

    try {
      const timestamp = new Date('2026-01-01T00:00:00.000Z').toISOString();
      const instanceId = 'instance-events-order';
      const targetCount = 1001;
      const events: WorkflowTransitionCommit['events'] = Array.from(
        { length: targetCount },
        (_, index) => {
          const eventType: WorkflowEventType =
            index === 0
              ? 'started'
              : index % 2 === 0
                ? 'stage_completed'
                : 'event_received';

          return {
            eventType,
            payload: { index },
            timestamp,
          };
        },
      );

      await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: instanceId,
          workflowName: 'event-order',
          now: timestamp,
        }),
      );
      const commit = await fixture.storage.commitTransition({
        instanceId,
        events,
        now: timestamp,
      });

      const storedEvents = await fixture.storage.getEvents(instanceId);
      const expectedEventsInCommitOrder = commit.events.map((event) => ({
        id: event.id,
        eventType: event.eventType,
        payload: event.payload,
      }));

      expect(storedEvents).toHaveLength(targetCount);
      expect(new Set(storedEvents.map((event) => event.id)).size).toBe(
        targetCount,
      );
      expect(
        storedEvents.map((event) => ({
          id: event.id,
          eventType: event.eventType,
          payload: event.payload,
        })),
      ).toEqual(expectedEventsInCommitOrder);
      expect(storedEvents.map((event) => event.payload)).toEqual(
        Array.from({ length: targetCount }, (_, index) => ({ index })),
      );
    } finally {
      await fixture.stop();
    }
  });
  test('concurrent terminal restarts select one input, append one new life and retire the earlier run (#1452)', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-concurrent-terminal-restart-test',
    );
    try {
      const now = '2026-01-01T00:00:00.000Z';
      const initial = createWorkflowInstanceFixture({
        id: 'concurrent-terminal-restart',
        workflowName: 'concurrent-terminal-restart',
        now,
      });
      await fixture.storage.saveInstance(initial);
      const terminal = await fixture.storage.commitTransition({
        instanceId: initial.id,
        updates: { status: 'failed' },
        events: [
          {
            eventType: 'failed',
            payload: { reason: 'first-life' },
            timestamp: now,
          },
        ],
        terminalOutput: {
          kind: 'terminal',
          name: 'workflow.failed',
          payload: { reason: 'first-life' },
          status: 'failed',
        },
        now,
      });
      const firstLifeOutputs =
        await fixture.storage.selectTerminalOutputsBySequence(
          terminal.instance,
        );
      expect(firstLifeOutputs).toHaveLength(1);
      expect(firstLifeOutputs[0]?.terminalStatus).toBe('failed');
      expect(firstLifeOutputs[0]?.payload).toEqual({ reason: 'first-life' });
      const restarts = await Promise.all(
        ['contender-a', 'contender-b'].map((contender) =>
          fixture.storage.commitTransition({
            instanceId: initial.id,
            allowRestartFromTerminal: true,
            updates: {
              status: 'running',
              input: { contender },
              snapshot: { contender },
            },
            events: [
              {
                eventType: 'started',
                payload: { contender },
                timestamp: now,
              },
            ],
            now,
          }),
        ),
      );
      const winner = restarts.find((result) => result.events.length === 1);
      if (!winner) throw new Error('Expected a committed restart event');
      if (winner.instance.input === undefined) {
        throw new Error('Expected the winning restart to retain its input');
      }
      const winningInput = winner.instance.input;
      expect(restarts.map((result) => result.events.length).sort()).toEqual([
        0, 1,
      ]);
      for (const result of restarts) {
        expect(result.instance.status).toBe('running');
        expect(result.instance.input).toEqual(winningInput);
        expect(result.instance.snapshot).toEqual(winningInput);
        expect(result.instance.priorLives).toBe(1);
      }
      expect(winner.events[0]?.payload).toEqual(winningInput);
      // The earlier run's events are retired; its terminal output remains.
      expect(await fixture.storage.getEvents(initial.id)).toEqual(
        winner.events,
      );
      expect(
        await fixture.storage.selectTerminalOutputsBySequence(winner.instance),
      ).toEqual(firstLifeOutputs);

      const completed = await fixture.storage.commitTransition({
        instanceId: initial.id,
        updates: { status: 'completed' },
        events: [
          {
            eventType: 'completed',
            payload: { result: 'second-life' },
            timestamp: now,
          },
        ],
        terminalOutput: {
          kind: 'terminal',
          name: 'workflow.completed',
          payload: { result: 'second-life' },
          status: 'completed',
        },
        now,
      });
      expect(completed.instance.priorLives).toBe(1);
      expect(completed.instance.terminalOutputCount).toBe(2);
      const completedLifeOutputs =
        await fixture.storage.selectTerminalOutputsBySequence(
          completed.instance,
        );
      expect(completedLifeOutputs).toHaveLength(2);
      expect(completedLifeOutputs[0]).toEqual(firstLifeOutputs[0]);
      expect(completedLifeOutputs[1]?.terminalStatus).toBe('completed');
      expect(completedLifeOutputs[1]?.payload).toEqual({
        result: 'second-life',
      });
      expect(completedLifeOutputs[1]?.id).not.toBe(firstLifeOutputs[0]?.id);
      expect(await fixture.storage.getEvents(initial.id)).toEqual([
        ...winner.events,
        ...completed.events,
      ]);
    } finally {
      await fixture.stop();
    }
  });

  test('allows terminal restart only when explicitly returning to running', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-terminal-restart-guard-test',
    );

    try {
      const instanceId = 'terminal-restart-guard-1';
      const now = '2026-01-01T00:00:00.000Z';
      await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: instanceId,
          workflowName: 'terminal-restart-guard',
          now,
        }),
      );
      await fixture.storage.commitTransition({
        instanceId,
        updates: { status: 'failed' },
        events: [
          {
            eventType: 'started',
            payload: { input: { initial: true }, definitionKind: 'function' },
            timestamp: now,
          },
        ],
        terminalOutput: {
          kind: 'terminal',
          name: 'workflow.failed',
          payload: { reason: 'guard-test' },
          status: 'failed',
        },
        now,
      });

      const terminalError =
        'Cannot append workflow transition after terminal status';
      await expect(
        fixture.storage.commitTransition({
          instanceId,
          updates: { contextData: { ignored: true } },
          events: [],
          now,
        }),
      ).rejects.toThrow(terminalError);
      await expect(
        fixture.storage.commitTransition({
          instanceId,
          allowRestartFromTerminal: true,
          updates: { status: 'waiting' },
          events: [],
          now,
        }),
      ).rejects.toThrow(terminalError);

      const restarted = await fixture.storage.commitTransition({
        instanceId,
        allowRestartFromTerminal: true,
        updates: { status: 'running' },
        events: [
          {
            eventType: 'started',
            payload: {
              input: { initial: true },
              definitionKind: 'function',
              restartedFrom: 'failed',
            },
            timestamp: now,
          },
        ],
        now,
      });
      expect(restarted.instance.status).toBe('running');
      const outputsAfterRestart =
        await fixture.storage.selectTerminalOutputsBySequence(
          restarted.instance,
        );
      expect(outputsAfterRestart).toHaveLength(1);
      expect(outputsAfterRestart[0]?.terminalStatus).toBe('failed');
      const failedAgain = await fixture.storage.commitTransition({
        instanceId,
        updates: { status: 'failed' },
        events: [
          {
            eventType: 'stage_completed',
            payload: { attempt: 2 },
            timestamp: now,
          },
        ],
        terminalOutput: {
          kind: 'terminal',
          name: 'workflow.failed.again',
          payload: { reason: 'failed-again' },
          status: 'failed',
        },
        now,
      });
      expect(failedAgain.instance.status).toBe('failed');
      const outputsAfterSecondFailure =
        await fixture.storage.selectTerminalOutputsBySequence(
          failedAgain.instance,
        );
      expect(outputsAfterSecondFailure).toHaveLength(2);
      expect(outputsAfterSecondFailure.at(-1)?.terminalStatus).toBe('failed');
    } finally {
      await fixture.stop();
    }
  });
  test('uses server-side filters while preserving instance lookup semantics', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-filtered-lookups-test',
    );

    try {
      const now = '2026-01-01T00:00:00.000Z';
      const timeout = '2026-01-01T00:10:00.000Z';
      const token = 'token-T';
      const instances = [
        createWorkflowInstanceFixture({
          id: 'lookup-waiting-token',
          workflowName: 'lookup-alpha',
          now,
          eventTokens: [token],
          waitTimeoutAt: timeout,
        }),
        createWorkflowInstanceFixture({
          id: 'lookup-running-token',
          workflowName: 'lookup-alpha',
          now,
          eventTokens: [token],
        }),
        createWorkflowInstanceFixture({
          id: 'lookup-completed-token',
          workflowName: 'lookup-alpha',
          now,
          eventTokens: [token],
        }),
        createWorkflowInstanceFixture({
          id: 'lookup-waiting-no-token',
          workflowName: 'lookup-alpha',
          now,
          eventTokens: ['other-token'],
          waitTimeoutAt: timeout,
        }),
        createWorkflowInstanceFixture({
          id: 'lookup-waiting-no-timeout',
          workflowName: 'lookup-alpha',
          now,
          eventTokens: ['other-token'],
        }),
        createWorkflowInstanceFixture({
          id: 'lookup-running-other-name',
          workflowName: 'lookup-beta',
          now,
        }),
      ];
      for (const instance of instances) {
        await fixture.storage.saveInstance(instance);
      }
      await fixture.storage.commitTransition({
        instanceId: 'lookup-waiting-token',
        updates: { status: 'waiting' },
        events: [],
        now,
      });
      await fixture.storage.commitTransition({
        instanceId: 'lookup-waiting-no-token',
        updates: { status: 'waiting' },
        events: [],
        now,
      });
      await fixture.storage.commitTransition({
        instanceId: 'lookup-waiting-no-timeout',
        updates: { status: 'waiting' },
        events: [],
        now,
      });
      await fixture.storage.commitTransition({
        instanceId: 'lookup-completed-token',
        updates: { status: 'completed' },
        events: [],
        terminalOutput: {
          kind: 'terminal',
          name: 'workflow.completed',
          payload: { done: true },
          status: 'completed',
        },
        now,
      });

      const tokenMatches = await fixture.storage.findInstancesByToken(token);
      expect(tokenMatches.map((instance) => instance.id).sort()).toEqual([
        'lookup-running-token',
        'lookup-waiting-token',
      ]);

      const running = await fixture.storage.listRunningInstances();
      expect(running.map((instance) => instance.id).sort()).toEqual([
        'lookup-running-other-name',
        'lookup-running-token',
      ]);
      const runningAlpha = await fixture.storage.listRunningInstances({
        workflowName: 'lookup-alpha',
      });
      expect(runningAlpha.map((instance) => instance.id)).toEqual([
        'lookup-running-token',
      ]);

      const waitingWithTimeout =
        await fixture.storage.listWaitingInstancesWithTimeout();
      expect(waitingWithTimeout.map((instance) => instance.id).sort()).toEqual([
        'lookup-waiting-no-token',
        'lookup-waiting-token',
      ]);
      const waitingAlpha =
        await fixture.storage.listWaitingInstancesWithTimeout({
          workflowName: 'lookup-alpha',
        });
      expect(waitingAlpha.map((instance) => instance.id).sort()).toEqual([
        'lookup-waiting-no-token',
        'lookup-waiting-token',
      ]);

      const runningPage = await fixture.storage.listRunningInstances({
        limit: 1,
      });
      expect(runningPage.map((row) => row.id)).toEqual([
        'lookup-running-other-name',
      ]);
      const runningNext = await fixture.storage.listRunningInstances({
        limit: 1,
        afterId: runningPage[0]?.id,
      });
      expect(runningNext.map((row) => row.id)).toEqual([
        'lookup-running-token',
      ]);
      const waitingPage = await fixture.storage.listWaitingInstancesWithTimeout(
        {
          workflowName: 'lookup-alpha',
          limit: 1,
        },
      );
      expect(waitingPage.map((row) => row.id)).toEqual([
        'lookup-waiting-no-token',
      ]);
      const waitingNext = await fixture.storage.listWaitingInstancesWithTimeout(
        {
          workflowName: 'lookup-alpha',
          limit: 1,
          after: { waitTimeoutAt: timeout, id: 'lookup-waiting-no-token' },
        },
      );
      expect(waitingNext.map((row) => row.id)).toEqual([
        'lookup-waiting-token',
      ]);
      expect(
        await fixture.storage.listWaitingInstancesWithTimeout({
          workflowName: 'lookup-alpha',
          limit: 1,
          after: { waitTimeoutAt: timeout, id: 'lookup-waiting-token' },
        }),
      ).toEqual([]);

      const alphaInstances =
        await fixture.storage.listInstancesByWorkflowName('lookup-alpha');
      expect(alphaInstances.map((instance) => instance.id).sort()).toEqual([
        'lookup-completed-token',
        'lookup-running-token',
        'lookup-waiting-no-timeout',
        'lookup-waiting-no-token',
        'lookup-waiting-token',
      ]);
    } finally {
      await fixture.stop();
    }
  });

  test('keeps commitTransition SQL bounded without history reads or partition-wide fetches', async () => {
    const pglite = new PGlite();
    const sqlTrace: { sql: string; params: unknown[] }[] = [];
    const db = drizzle(pglite, {
      logger: {
        logQuery: (query: string, params: unknown[]) => {
          sqlTrace.push({ sql: query, params });
        },
      },
    });
    const driver = DrizzleDriver.fromDb({ db, driverType: 'pglite' });
    const logger = initLogger('workflow-storage-sql-trace-test');
    const storage = new DalWorkflowStorage(driver, logger, {
      ensureCollectionOptions: { createIfNotExists: true },
    });
    await storage.initialize();

    const now = '2026-01-01T00:00:00.000Z';
    const instanceId = 'sql-trace-instance';
    await storage.saveInstance(
      createWorkflowInstanceFixture({
        id: instanceId,
        workflowName: 'sql-trace',
        now,
      }),
    );

    sqlTrace.length = 0; // Trace only `commitTransition` itself from here.

    await storage.commitTransition({
      instanceId,
      events: [
        { eventType: 'started', payload: { input: {} }, timestamp: now },
        {
          eventType: 'stage_completed',
          payload: { stage: 'a' },
          timestamp: now,
        },
      ],
      outputs: [
        {
          kind: 'actionable',
          name: 'trace-output',
          payload: { ok: true },
          correlation: { inputName: 'x', token: 'trace-token' },
        },
      ],
      now,
    });

    // Print the full trace as direct, human-reviewable evidence.
    // Console output is decisive evidence for the phase-3-authority-flip gate
    console.log(
      'commitTransition SQL trace:',
      JSON.stringify(sqlTrace, null, 2),
    );

    expect(sqlTrace.length).toBeGreaterThan(0);
    const dataStatements = sqlTrace.filter((entry) => {
      const first = entry.sql.trim().split(/\s+/)[0]?.toUpperCase();
      return first === 'SELECT' || first === 'INSERT';
    });
    // One SELECT (the current instance row), one CAS-guarded upsert INSERT
    // (the instance replace — this driver compiles `replace` as
    // `INSERT ... ON CONFLICT (id) DO UPDATE ... WHERE xmin = $cas`, never
    // a bare `UPDATE`), three plain INSERTs (two events + one output) —
    // never a second SELECT, which is what an event/output history read or
    // a partition-wide fetch would add.
    expect(dataStatements).toHaveLength(5);
    expect(dataStatements[0]?.sql.trim().toUpperCase()).toStartWith('SELECT');
    expect(dataStatements[0]?.params).toContain(instanceId);
    expect(dataStatements[1]?.sql).toContain('ON CONFLICT');
    expect(dataStatements[1]?.params).toContain(instanceId);
    for (const insert of dataStatements.slice(2)) {
      expect(insert.sql).not.toContain('ON CONFLICT');
      expect(insert.sql.trim().toUpperCase()).toStartWith('INSERT');
    }
    // Match SELECT anywhere in the statement, not just as its leading token.
    // Classifying on the first word alone let two real regressions through: a
    // `WITH ... (SELECT history) UPDATE ...` reads as WITH, and an
    // `INSERT ... SELECT ... FROM workflow_runtime` reads as INSERT. Both
    // would have kept the counts above at 5 and 1 while reading history.
    const readsAnywhere = sqlTrace.filter((entry) =>
      /\bSELECT\b/i.test(entry.sql),
    );
    expect(readsAnywhere).toHaveLength(1);
    expect(readsAnywhere[0]?.sql.trim().toUpperCase()).toStartWith('SELECT');
    const instanceInsert = dataStatements.find((entry) =>
      entry.sql.includes('ON CONFLICT'),
    );
    expect(instanceInsert).toBeDefined();
    if (!instanceInsert) {
      throw new Error('commitTransition instance write was not captured');
    }
    const instancePayload = parseTracePayload(instanceInsert);
    expect(instancePayload).not.toHaveProperty('events');
    expect(instancePayload).not.toHaveProperty('outputs');
    assertNoHistoryArrays(instancePayload);
    expect(instancePayload).toHaveProperty('nextEventSequence', 3);
    expect(instancePayload).toHaveProperty('nextOutputSequence', 2);

    for (const rowType of ['WORKFLOW_EVENT', 'WORKFLOW_OUTPUT'] as const) {
      const rowInsert = dataStatements.find(
        (entry) => entry.params[1] === rowType,
      );
      expect(rowInsert).toBeDefined();
      if (!rowInsert) {
        throw new Error(`commitTransition ${rowType} write was not captured`);
      }
      const rowPayload = parseTracePayload(rowInsert);
      expect(rowPayload).not.toHaveProperty('events');
      expect(rowPayload).not.toHaveProperty('outputs');
      assertNoHistoryArrays(rowPayload);
    }

    // Only the instance row's own primary-key fetch may name the table in a
    // FROM clause; an event/output history read or a partition-wide fetch is
    // exactly what this forbids.
    const tableReads = sqlTrace.filter((entry) =>
      /FROM\s+"?workflow_runtime"?/i.test(entry.sql),
    );
    expect(tableReads).toHaveLength(1);
    expect(tableReads[0]?.sql).toContain('WHERE id = $1');

    await driver.disconnect();
  });
  test('selects every received-event receipt for a token beyond the default page, in sequence order', async () => {
    const pglite = new PGlite();
    const db = drizzle(pglite);
    const driver = DrizzleDriver.fromDb({ db, driverType: 'pglite' });
    const logger = initLogger('workflow-storage-received-token-trace-test');
    const storage = new DalWorkflowStorage(driver, logger, {
      ensureCollectionOptions: { createIfNotExists: true },
    });
    await storage.initialize();

    const now = '2026-01-01T00:00:00.000Z';
    const instanceId = 'received-token-trace-instance';
    const instance = await storage.saveInstance(
      createWorkflowInstanceFixture({
        id: instanceId,
        workflowName: 'received-token-trace',
        now,
      }),
    );
    const targetToken = 'target-token';
    const events = Array.from(
      { length: 660 },
      (_, index): WorkflowTransitionEventInput => {
        const eventType =
          index % 3 === 0
            ? ('event_received' satisfies WorkflowEventType)
            : index % 3 === 1
              ? ('stage_completed' satisfies WorkflowEventType)
              : ('started' satisfies WorkflowEventType);
        const token =
          eventType === 'event_received'
            ? index % 6 === 3
              ? targetToken
              : `other-token-${index}`
            : index === 4
              ? targetToken
              : undefined;
        return {
          eventType,
          payload: token === undefined ? { index } : { index, token },
          timestamp: new Date(Date.parse(now) + index).toISOString(),
        };
      },
    );
    await storage.commitTransition({
      instanceId,
      events,
      now,
    });

    const matching = await storage.selectReceivedEventsByToken(
      instance,
      targetToken,
    );

    const receiptTokens = matching.map((event) => {
      const payload = event.payload;
      if (
        payload === null ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        !('token' in payload) ||
        typeof payload.token !== 'string'
      ) {
        throw new Error('expected matching receipt payload token');
      }
      return { sequence: event.sequence, token: payload.token };
    });
    expect(receiptTokens).toEqual(
      Array.from({ length: 110 }, (_, index) => ({
        sequence: index * 6 + 4,
        token: targetToken,
      })),
    );
    expect(
      matching.every((event) => event.eventType === 'event_received'),
    ).toBe(true);
    expect(
      matching.every((event) => {
        const payload = event.payload;
        return (
          payload !== null &&
          typeof payload === 'object' &&
          !Array.isArray(payload) &&
          'token' in payload &&
          payload.token === targetToken
        );
      }),
    ).toBe(true);
    expect(
      await storage.selectReceivedEventsByToken(instance, 'never-received'),
    ).toEqual([]);

    await driver.disconnect();
  });

  test('orders events 2, 10, and 100 numerically — not lexicographically — on both the unbound and bound (joined-transaction) paths', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-2-10-100-ordering-test',
    );
    try {
      const now = '2026-01-01T00:00:00.000Z';

      async function assertNumericOrder(
        storage: DalWorkflowStorage,
        instanceId: string,
      ): Promise<void> {
        await storage.saveInstance(
          createWorkflowInstanceFixture({
            id: instanceId,
            workflowName: 'ordering-2-10-100',
            now,
          }),
        );
        await storage.commitTransition({
          instanceId,
          events: Array.from({ length: 100 }, (_, index) => ({
            eventType: 'stage_completed' as const,
            payload: { index: index + 1 },
            timestamp: now,
          })),
          now,
        });
        const events = await storage.getEvents(instanceId);
        expect(events).toHaveLength(100);
        const sequences = events.map((event) => event.sequence);
        // 1, 10, 100, 2 is the text-sort failure mode; assert the numeric one.
        expect(sequences).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
        const positionOf = (n: number) => sequences.indexOf(n);
        expect(positionOf(2)).toBeLessThan(positionOf(10));
        expect(positionOf(10)).toBeLessThan(positionOf(100));
      }

      await assertNumericOrder(fixture.storage, 'ordering-2-10-100-unbound');

      const tx = await fixture.driver.beginTransaction({
        isolation: 'serializable',
      });
      const bound = DalWorkflowStorage.joinTransaction(
        tx,
        initLogger('workflow-storage-2-10-100-bound'),
      );
      await assertNumericOrder(bound, 'ordering-2-10-100-bound');
      const committed = await tx.commit();
      expect(committed.isErr()).toBe(false);
      const boundEvents = await fixture.storage.getEvents(
        'ordering-2-10-100-bound',
      );
      expect(boundEvents).toHaveLength(100);
    } finally {
      await fixture.stop();
    }
  });

  test('joins a caller transaction by construction and leaves no event row on caller rollback', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-rollback-test',
    );
    try {
      const now = '2026-01-01T00:00:00.000Z';
      const instanceId = 'rollback-instance';
      await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: instanceId,
          workflowName: 'rollback-test',
          now,
        }),
      );

      const tx = await fixture.driver.beginTransaction({
        isolation: 'serializable',
      });
      const joined = DalWorkflowStorage.joinTransaction(
        tx,
        initLogger('workflow-storage-rollback-joined'),
      );
      await joined.commitTransition({
        instanceId,
        events: [{ eventType: 'started', payload: {}, timestamp: now }],
        now,
      });
      // The caller — never the storage instance — owns commit/rollback.
      await tx.rollback();

      const eventsAfterRollback = await fixture.storage.getEvents(instanceId);
      expect(eventsAfterRollback).toEqual([]);
      const instanceAfterRollback =
        await fixture.storage.getInstance(instanceId);
      expect(instanceAfterRollback?.nextEventSequence).toBe(1);
    } finally {
      await fixture.stop();
    }
  });

  test('never decodes or replaces a pre-flip document as an empty history', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-pre-flip-rejection-test',
    );
    try {
      const now = '2026-01-01T00:00:00.000Z';
      const instanceId = 'pre-flip-instance';
      const insertLogger = initLogger(
        'workflow-storage-pre-flip-rejection-insert',
      );
      // A captured pre-flip (v1) document: the aggregate nested under
      // `workflow`, no top-level `nextEventSequence`/`priorLives`/
      // `terminalOutputCount`.
      const preFlipDocument = {
        id: instanceId,
        type: WORKFLOW_INSTANCE_TYPE,
        workflowName: 'pre-flip-workflow',
        status: 'running',
        eventTokens: [],
        version: 1,
        created: now,
        modified: now,
        workflow: {
          id: instanceId,
          workflowName: 'pre-flip-workflow',
          version: '1.0.0',
          status: 'running',
          currentStage: 'start',
          snapshot: {},
          eventTokens: [],
          nextOutputSequence: 1,
          outputs: [],
          events: [],
          created: now,
          modified: now,
        },
      };
      const insertResult = await fixture.driver.insert(
        insertLogger,
        WORKFLOW_COLLECTION,
        preFlipDocument,
      );
      expect(insertResult.isErr()).toBe(false);

      // The model handle reads a stored version that is neither current nor
      // upgradeable as not this model, so the row is never decoded.
      expect(await fixture.storage.getInstance(instanceId)).toBeNull();
      // Creating an instance under that id cannot replace the stored row.
      await expect(
        fixture.storage.saveInstance(
          createWorkflowInstanceFixture({
            id: instanceId,
            workflowName: 'pre-flip-workflow',
            now,
          }),
        ),
      ).rejects.toThrow(/Failed to save workflow instance/);
      const stored = await fixture.driver.get(
        insertLogger,
        WORKFLOW_COLLECTION,
        instanceId,
      );
      if (stored.isErr()) throw stored.error;
      expect(stored.value.value?.value).toMatchObject({
        version: 1,
        workflow: { id: instanceId, currentStage: 'start' },
      });
    } finally {
      await fixture.stop();
    }
  });

  test('rejects a commit when the persisted lives-counting invariant has been corrupted', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-invariant-mutation-test',
    );
    try {
      const now = '2026-01-01T00:00:00.000Z';
      const instanceId = 'invariant-mutation-instance';
      await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: instanceId,
          workflowName: 'invariant-mutation',
          now,
        }),
      );

      // Named mutation: corrupt the persisted lives-counting ledger
      // directly (bypassing `commitTransition`) — `terminalOutputCount`
      // should be 0 for a fresh, never-terminated instance.
      const corruptLogger = initLogger(
        'workflow-storage-invariant-mutation-corrupt',
      );
      const existing = await fixture.driver.get(
        corruptLogger,
        WORKFLOW_COLLECTION,
        instanceId,
      );
      if (existing.isErr() || !existing.value.value) {
        throw new Error('Expected instance row to exist');
      }
      const replaceResult = await fixture.driver.replace(
        corruptLogger,
        WORKFLOW_COLLECTION,
        existing.value.value.cas,
        { ...existing.value.value.value, terminalOutputCount: 5 },
      );
      expect(replaceResult.isErr()).toBe(false);

      await expect(
        fixture.storage.commitTransition({
          instanceId,
          events: [
            { eventType: 'stage_completed', payload: {}, timestamp: now },
          ],
          now,
        }),
      ).rejects.toThrow(
        'Workflow lives-counting invariant failed before commit',
      );
    } finally {
      await fixture.stop();
    }
  });
});
