import { describe, expect, test } from 'bun:test';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import { createWorkflowInstanceFixture } from './__tests__/fixtures/workflow-storage';
import { ReadBudget } from '@inkibra/dal-connection/read-safety';
import { Logger } from '@inkibra/logger';
import { workflowRuntimeCollection } from './storage-dal.collection';

const logger = Logger.createLogger('storage-dal-selectors-test', {}, 'fatal');

// row selectors return owned output/event rows

const now = '2026-01-01T00:00:00.000Z';

async function fresh(
  fixture: Awaited<ReturnType<typeof createPgliteWorkflowStorageFixture>>,
) {
  return fixture.storage.saveInstance(
    createWorkflowInstanceFixture({
      id: `selector-${crypto.randomUUID()}`,
      workflowName: 'selector-test',
      now,
    }),
  );
}

const actionable = (name: string) => ({
  kind: 'actionable' as const,
  name,
  payload: {},
  correlation: { inputName: 'input', token: name },
});
const terminal = (name: string) => ({
  kind: 'terminal' as const,
  name,
  payload: {},
  status: 'completed' as const,
});

describe('DalWorkflowStorage instance selectors', () => {
  test('wake selection returns the claim deadline without materializing its action payload', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'projected-output-wake',
    );
    try {
      const initial = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [
          { ...actionable('large'), payload: { body: 'x'.repeat(128 * 1024) } },
        ],
        events: [],
        now,
      });
      await fixture.storage.claimOutput({
        consumerId: 'wake-consumer',
        route: 'wake-route',
        leaseMs: 30_000,
        maxAttempts: 3,
        now,
      });
      const budget = new ReadBudget({
        rowsRead: 10,
        returnedBytes: 1024,
        maxPageSize: 100,
      });
      expect(await budget.run(() => fixture.storage.nextOutputWakeAt())).toBe(
        Date.parse('2026-01-01T00:00:30.000Z'),
      );
    } finally {
      await fixture.stop();
    }
  });
  test('stage execution reads only its latest entry and subsequent received events', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'current-stage-history',
    );
    try {
      const initial = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        events: [
          { eventType: 'started', payload: {}, timestamp: now },
          ...Array.from({ length: 40 }, () => ({
            eventType: 'event_received' as const,
            payload: { token: 'old', body: 'x'.repeat(8192) },
            timestamp: now,
          })),
          { eventType: 'stage_completed', payload: {}, timestamp: now },
          {
            eventType: 'event_received',
            payload: { token: 'current', value: 42 },
            timestamp: now,
          },
        ],
        now,
      });
      const budget = new ReadBudget({
        rowsRead: 10,
        returnedBytes: 4096,
        maxPageSize: 100,
      });
      const selected = await budget.run(() =>
        fixture.storage.getStageEvents(initial.id),
      );
      expect(selected?.entry.sequence).toBe(42);
      expect(selected?.received.map((event) => event.payload)).toEqual([
        { token: 'current', value: 42 },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  test('stage retirement removes bounded delivered history and checkpoints but preserves unfinished work', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'retire-stage-history',
    );
    try {
      const initial = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [actionable('first'), actionable('second')],
        events: [{ eventType: 'started', payload: {}, timestamp: now }],
        now,
      });
      const claims = await fixture.storage.claimOutput({
        consumerId: 'history-consumer',
        route: 'history-route',
        leaseMs: 30_000,
        maxAttempts: 3,
        limit: 2,
        now,
      });
      for (const claim of claims) {
        await fixture.storage.recordConsumerCheckpoint({
          ref: claim.ref,
          checkpoint: {
            appliedAt: '2026-01-01T00:00:01.000Z',
            data: { accepted: true },
          },
        });
        await fixture.storage.markOutputDelivered({
          ref: claim.ref,
          now: '2026-01-01T00:00:01.000Z',
        });
      }
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [actionable('unfinished')],
        events: [],
        now: '2026-01-01T00:00:03.000Z',
      });
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        events: [
          {
            eventType: 'stage_completed',
            payload: {},
            timestamp: '2026-01-01T00:00:04.000Z',
          },
        ],
        now: '2026-01-01T00:00:04.000Z',
      });
      const stage = await fixture.storage.getStageEvents(initial.id);
      if (
        stage === undefined ||
        claims[0] === undefined ||
        claims[1] === undefined
      )
        throw new Error('History fixture is incomplete');
      await fixture.storage.retireStageHistory(initial.id, stage.entry, 1);
      const retained = await Promise.all(
        claims.map(async ({ ref }) => {
          const output = await fixture.storage.getOutput(ref.outputId);
          const checkpoint = await fixture.storage.getConsumerCheckpoint(
            'history-consumer',
            ref.outputId,
          );
          if (output === null) expect(checkpoint).toBeNull();
          else {
            expect(output.status).toBe('delivered');
            expect(checkpoint?.data).toEqual({ accepted: true });
          }
          return output === null ? 'retired' : 'delivered';
        }),
      );
      expect(retained.sort()).toEqual(['delivered', 'retired']);
      expect(
        (
          await fixture.storage.listPendingOutputs({
            now: '2026-01-01T00:00:05.000Z',
          })
        ).map((output) => output.name),
      ).toEqual(['unfinished']);
      expect((await fixture.storage.getStageEvents(initial.id))?.entry).toEqual(
        stage.entry,
      );
    } finally {
      await fixture.stop();
    }
  });
  test('retention removes an elapsed terminal instance in budgeted batches, outputs and checkpoints before the instance', async () => {
    const fixture =
      await createPgliteWorkflowStorageFixture('retention-cleanup');
    try {
      const initial = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: Array.from({ length: 12 }, (_, index) =>
          actionable(`output-${index}`),
        ),
        events: Array.from({ length: 12 }, () => ({
          eventType: 'function_step_completed' as const,
          payload: {},
          timestamp: now,
        })),
        now,
      });
      const claims = await fixture.storage.claimOutput({
        consumerId: 'retention-consumer',
        route: 'retention-route',
        leaseMs: 30_000,
        maxAttempts: 3,
        limit: 12,
        now,
      });
      expect(claims).toHaveLength(12);
      for (const claim of claims) {
        await fixture.storage.recordConsumerCheckpoint({
          ref: claim.ref,
          checkpoint: { appliedAt: now, data: { accepted: true } },
        });
        await fixture.storage.markOutputDelivered({ ref: claim.ref, now });
      }
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        updates: { status: 'completed' },
        events: [{ eventType: 'completed', payload: {}, timestamp: now }],
        terminalOutput: terminal('completed'),
        retainUntil: '2026-01-01T01:00:00.000Z',
        now,
      });
      expect(await fixture.storage.nextRetentionAt()).toBe(
        '2026-01-01T01:00:00.000Z',
      );
      // Not yet due.
      expect(
        await fixture.storage.cleanupRetainedInstances(
          '2026-01-01T00:30:00.000Z',
        ),
      ).toBe(0);
      expect(await fixture.storage.getInstance(initial.id)).not.toBeNull();
      // Due, but a budget of 5 rows per sweep takes several sweeps; the
      // instance row stays until every output, checkpoint and event is gone.
      let sweeps = 0;
      while ((await fixture.storage.getInstance(initial.id)) !== null) {
        sweeps += 1;
        if (sweeps > 20) throw new Error('Retention never completed');
        await fixture.storage.cleanupRetainedInstances(
          '2026-01-01T02:00:00.000Z',
          100,
          5,
        );
      }
      expect(sweeps).toBeGreaterThan(3);
      for (const claim of claims) {
        expect(await fixture.storage.getOutput(claim.ref.outputId)).toBeNull();
        expect(
          await fixture.storage.getConsumerCheckpoint(
            'retention-consumer',
            claim.ref.outputId,
          ),
        ).toBeNull();
      }
      expect(await fixture.storage.getEvents(initial.id)).toEqual([]);
      expect(await fixture.storage.nextRetentionAt()).toBeUndefined();
      // Removed physically, not left behind as a tombstone (#1469).
      expect(
        (
          await workflowRuntimeCollection
            .bind(fixture.driver)
            .models.WORKFLOW_INSTANCE.get(logger, initial.id, {
              includeDeleted: true,
            })
        )._unsafeUnwrap().value,
      ).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  });
  test('terminal instances without a deadline are listed for one, and leave the list once they have it', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'retention-legacy-terminal',
    );
    try {
      const legacy = await fresh(fixture);
      const live = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: legacy.id,
        updates: { status: 'completed' },
        events: [{ eventType: 'completed', payload: {}, timestamp: now }],
        terminalOutput: terminal('completed'),
        now,
      });
      const listed = await fixture.storage.listUnretainedTerminalInstances();
      expect(listed.map((instance) => instance.id)).toEqual([legacy.id]);
      expect(listed[0]).toMatchObject({
        workflowName: 'selector-test',
        status: 'completed',
      });
      expect(
        await fixture.storage.retainTerminalInstance(
          legacy.id,
          '2026-01-02T00:00:00.000Z',
        ),
      ).toBe(true);
      expect(await fixture.storage.listUnretainedTerminalInstances()).toEqual(
        [],
      );
      expect(await fixture.storage.getInstance(live.id)).not.toBeNull();
    } finally {
      await fixture.stop();
    }
  });
  test('an instance id held by a soft-deleted row starts again (production 10.1.2 tombstones)', async () => {
    const fixture =
      await createPgliteWorkflowStorageFixture('instance-tombstone');
    try {
      const id = `selector-${crypto.randomUUID()}`;
      await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id,
          workflowName: 'selector-test',
          now,
        }),
      );
      // What earlier retention sweeps left: the instance row soft-deleted.
      const removed = await workflowRuntimeCollection
        .bind(fixture.driver)
        .models.WORKFLOW_INSTANCE.remove(logger, id);
      expect(removed.isOk()).toBe(true);
      expect(await fixture.storage.getInstance(id)).toBeNull();
      const later = '2026-01-02T00:00:00.000Z';
      const started = await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id,
          workflowName: 'selector-test',
          now: later,
          input: { again: true },
        }),
      );
      expect(started.id).toBe(id);
      const read = await fixture.storage.getInstance(id);
      expect(read?.status).toBe('running');
      expect(read?.input).toEqual({ again: true });
    } finally {
      await fixture.stop();
    }
  });
  test('retention clears a stray deadline on a live instance, so it stops being due', async () => {
    const fixture = await createPgliteWorkflowStorageFixture('retention-stray');
    try {
      const live = await fixture.storage.saveInstance({
        ...createWorkflowInstanceFixture({
          id: `selector-${crypto.randomUUID()}`,
          workflowName: 'selector-test',
          now,
        }),
        retainUntil: '2026-01-01T01:00:00.000Z',
      });
      expect(await fixture.storage.nextRetentionAt()).toBe(
        '2026-01-01T01:00:00.000Z',
      );
      expect(
        await fixture.storage.cleanupRetainedInstances(
          '2026-01-01T02:00:00.000Z',
        ),
      ).toBe(0);
      const kept = await fixture.storage.getInstance(live.id);
      expect(kept?.status).toBe('running');
      expect(kept?.retainUntil).toBeUndefined();
      expect(await fixture.storage.nextRetentionAt()).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  });
  test('default claim fills its single slot after terminalizing an exhausted earlier output', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'bounded-default-claim',
    );
    try {
      const initial = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [actionable('exhausted'), actionable('next')],
        events: [],
        now,
      });
      const claim = {
        consumerId: 'bounded-consumer',
        route: 'bounded-route',
        leaseMs: 1000,
        maxAttempts: 1,
      };
      const first = await fixture.storage.claimOutput({ ...claim, now });
      expect(first.map((entry) => entry.output.name)).toEqual(['exhausted']);
      const next = await fixture.storage.claimOutput({
        ...claim,
        now: '2026-01-01T00:00:02.000Z',
      });
      expect(next.map((entry) => entry.output.name)).toEqual(['next']);
      expect(
        (await fixture.storage.getOutput(first[0]!.output.id))?.status,
      ).toBe('dead_letter');
    } finally {
      await fixture.stop();
    }
  });
  test('history iteration crosses page boundaries and stops reading when abandoned', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-history-pages',
    );
    try {
      const initial = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: Array.from({ length: 205 }, (_, index) =>
          actionable(`output-${index + 1}`),
        ),
        events: [],
        now,
      });
      const budget = new ReadBudget({
        rowsRead: 200,
        returnedBytes: 200_000,
        maxPageSize: 100,
      });
      const sequences: number[] = [];
      await budget.run(async () => {
        for await (const output of fixture.storage.iterateOutputsForInstance(
          initial.id,
        )) {
          sequences.push(output.sequence);
          if (sequences.length === 101) break;
        }
      });
      expect(sequences).toEqual(
        Array.from({ length: 101 }, (_, index) => index + 1),
      );
      const remaining: number[] = [];
      for await (const output of fixture.storage.iterateOutputsForInstance(
        initial.id,
        { afterSequence: 101 },
      )) {
        remaining.push(output.sequence);
      }
      expect(remaining).toEqual(
        Array.from({ length: 104 }, (_, index) => index + 102),
      );
    } finally {
      await fixture.stop();
    }
  });
  test('selectInstanceEvents filters by type and handles empty events', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-select-events-test',
    );
    try {
      const initial = await fresh(fixture);
      const commit = await fixture.storage.commitTransition({
        instanceId: initial.id,
        events: [
          { eventType: 'started', payload: {}, timestamp: now },
          { eventType: 'completed', payload: {}, timestamp: now },
          { eventType: 'started', payload: {}, timestamp: now },
        ],
        now,
      });
      expect(
        await fixture.storage.selectInstanceEvents(commit.instance),
      ).toHaveLength(3);
      expect(
        (
          await fixture.storage.selectInstanceEvents(commit.instance, 'started')
        ).map((item) => item.eventType),
      ).toEqual(['started', 'started']);
      expect(
        await fixture.storage.selectInstanceEvents(await fresh(fixture)),
      ).toEqual([]);
    } finally {
      await fixture.stop();
    }
  });

  test('selectPendingActionableOutputs excludes terminal and non-pending actionable outputs', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-select-pending-test',
    );
    try {
      const initial = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [actionable('pending')],
        events: [],
        now,
      });
      const claimedCommit = await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [actionable('claimed')],
        events: [],
        now,
      });
      const claimedOutput = claimedCommit.outputs[0];
      if (!claimedOutput) {
        throw new Error('expected claimed output commit to produce an output');
      }
      await fixture.storage.claimOutput({
        consumerId: 'selector-consumer',
        route: 'selector-route',
        leaseMs: 30_000,
        maxAttempts: 3,
        outputId: claimedOutput.id,
        now,
      });
      const terminalCommit = await fixture.storage.commitTransition({
        instanceId: initial.id,
        terminalOutput: terminal('terminal'),
        updates: { status: 'completed' },
        events: [],
        now,
      });
      expect(
        (
          await fixture.storage.selectPendingActionableOutputs(
            terminalCommit.instance,
          )
        ).map((item) => item.name),
      ).toEqual(['pending']);
    } finally {
      await fixture.stop();
    }
  });

  test('selectTerminalOutputsBySequence filters, sorts, and tie-breaks by id', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-select-terminals-test',
    );
    try {
      const initial = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        terminalOutput: terminal('z'),
        updates: { status: 'completed' },
        events: [],
        now,
      });
      const commit = await fixture.storage.commitTransition({
        instanceId: initial.id,
        allowRestartFromTerminal: true,
        updates: { status: 'running' },
        events: [],
        now,
      });
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [actionable('actionable')],
        events: [],
        now,
      });
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        terminalOutput: terminal('b'),
        updates: { status: 'completed' },
        events: [],
        now,
      });
      const restart = await fixture.storage.commitTransition({
        instanceId: initial.id,
        allowRestartFromTerminal: true,
        updates: { status: 'running' },
        events: [],
        now,
      });
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        terminalOutput: terminal('a'),
        updates: { status: 'completed' },
        events: [],
        now,
      });
      const latest = await fixture.storage.commitTransition({
        instanceId: initial.id,
        allowRestartFromTerminal: true,
        updates: { status: 'running' },
        events: [],
        now,
      });
      const after = await fixture.storage.commitTransition({
        instanceId: initial.id,
        terminalOutput: terminal('after'),
        updates: { status: 'completed' },
        events: [],
        now,
      });
      expect(
        (
          await fixture.storage.selectTerminalOutputsBySequence(after.instance)
        ).map((item) => item.name),
        // Each restart keeps only the previous run's terminal output (#1452).
      ).toEqual(['a', 'after']);
      expect(
        (
          await fixture.storage.selectTerminalOutputsBySequence(
            after.instance,
            { afterSequence: 4 },
          )
        ).map((item) => item.name),
      ).toEqual(['after']);
      void commit;
      void restart;
      void latest;
    } finally {
      await fixture.stop();
    }
  });

  test('selects one terminal without materializing actionable history and pages that history completely', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-bounded-terminal-test',
    );
    try {
      const initial = await fresh(fixture);
      const names = Array.from(
        { length: 1005 },
        (_, index) => `action-${index}`,
      );
      const committed = await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: names.map(actionable),
        terminalOutput: terminal('complete'),
        updates: { status: 'completed' },
        events: [],
        now,
      });
      const budget = new ReadBudget({
        rowsRead: 5,
        returnedBytes: 16_384,
        maxPageSize: 1000,
      });
      const selected = await budget.run(() =>
        fixture.storage.selectFirstTerminalOutputAfterSequence(
          committed.instance,
          0,
        ),
      );
      expect(selected?.name).toBe('complete');
      expect(budget.usage.rowsReturned).toBe(1);
      expect(
        (
          await fixture.storage.selectActionableOutputsAfterSequence(
            committed.instance,
            0,
          )
        ).map((output) => output.name),
      ).toEqual(names);
    } finally {
      await fixture.stop();
    }
  }, 30_000);
  test('selectFirstTerminalOutputAfterSequence returns first row after boundary', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-select-first-terminal-test',
    );
    try {
      const initial = await fresh(fixture);
      const first = await fixture.storage.commitTransition({
        instanceId: initial.id,
        terminalOutput: terminal('early'),
        updates: { status: 'completed' },
        events: [],
        now,
      });
      expect(
        (
          await fixture.storage.selectFirstTerminalOutputAfterSequence(
            first.instance,
            0,
          )
        )?.name,
      ).toBe('early');
      expect(
        await fixture.storage.selectFirstTerminalOutputAfterSequence(
          first.instance,
          1,
        ),
      ).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  });
  test('keeps every output selector in numeric sequence order across the 9-to-10 boundary', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-select-output-ordering-test',
    );
    try {
      const initial = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [actionable('action-1')],
        terminalOutput: terminal('terminal-2'),
        updates: { status: 'completed' },
        events: [],
        now,
      });
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        allowRestartFromTerminal: true,
        updates: { status: 'running' },
        events: [],
        now,
      });
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: Array.from({ length: 7 }, (_, index) =>
          actionable(`action-${index + 3}`),
        ),
        terminalOutput: terminal('terminal-10'),
        updates: { status: 'completed' },
        events: [],
        now,
      });
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        allowRestartFromTerminal: true,
        updates: { status: 'running' },
        events: [],
        now,
      });
      const finalCommit = await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: Array.from({ length: 90 }, (_, index) =>
          actionable(`action-${index + 11}`),
        ),
        events: [],
        now,
      });

      const actionableNames = [
        'action-1',
        ...Array.from({ length: 7 }, (_, index) => `action-${index + 3}`),
        ...Array.from({ length: 90 }, (_, index) => `action-${index + 11}`),
      ];
      // Assert directly rather than collecting selector names. Catching the
      // assertion threw away the only thing a 98-element ordering test exists
      // to produce: WHICH element is out of order. A 9-before-10 regression
      // reported as `expect(failures).toEqual([])` tells you nothing.
      const checkOrder = (
        selector: string,
        received: string[],
        expected: string[],
      ) => {
        expect(received, selector).toEqual(expected);
      };
      checkOrder(
        'selectPendingActionableOutputs',
        (
          await fixture.storage.selectPendingActionableOutputs(
            finalCommit.instance,
          )
        ).map((item) => item.name),
        actionableNames,
      );
      checkOrder(
        'selectTerminalOutputsBySequence',
        (
          await fixture.storage.selectTerminalOutputsBySequence(
            finalCommit.instance,
          )
        ).map((item) => item.name),
        // The second restart retired the first run's terminal output (#1452).
        ['terminal-10'],
      );
      checkOrder(
        'selectActionableOutputsAfterSequence',
        (
          await fixture.storage.selectActionableOutputsAfterSequence(
            finalCommit.instance,
            1,
          )
        ).map((item) => item.name),
        actionableNames.slice(1),
      );
      checkOrder(
        'selectFirstTerminalOutputAfterSequence',
        [
          (
            await fixture.storage.selectFirstTerminalOutputAfterSequence(
              finalCommit.instance,
              0,
            )
          )?.name ?? 'undefined',
        ],
        ['terminal-10'],
      );
    } finally {
      await fixture.stop();
    }
  });

  test('selectActionableOutputsAfterSequence filters boundary and terminal, then sorts', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-select-actionable-test',
    );
    try {
      const initial = await fresh(fixture);
      await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [actionable('boundary'), actionable('early')],
        events: [],
        now,
      });
      const commit = await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [actionable('late')],
        events: [],
        now,
      });
      expect(
        (
          await fixture.storage.selectActionableOutputsAfterSequence(
            commit.instance,
            1,
          )
        ).map((item) => item.name),
      ).toEqual(['early', 'late']);
    } finally {
      await fixture.stop();
    }
  });

  test('selectOutputById finds actionable and terminal outputs', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-select-by-id-test',
    );
    try {
      const initial = await fresh(fixture);
      const actionableCommit = await fixture.storage.commitTransition({
        instanceId: initial.id,
        outputs: [actionable('actionable')],
        events: [],
        now,
      });
      const terminalCommit = await fixture.storage.commitTransition({
        instanceId: initial.id,
        terminalOutput: terminal('terminal'),
        updates: { status: 'completed' },
        events: [],
        now,
      });
      const terminalRow = (
        await fixture.storage.selectTerminalOutputsBySequence(
          terminalCommit.instance,
        )
      )[0];
      if (!terminalRow || !actionableCommit.outputs[0])
        throw new Error('expected committed outputs');
      expect(
        (
          await fixture.storage.selectOutputById(
            terminalCommit.instance,
            actionableCommit.outputs[0].id,
          )
        )?.name,
      ).toBe('actionable');
      expect(
        (
          await fixture.storage.selectOutputById(
            terminalCommit.instance,
            terminalRow.id,
          )
        )?.name,
      ).toBe('terminal');
      expect(
        await fixture.storage.selectOutputById(
          terminalCommit.instance,
          'unknown',
        ),
      ).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  });
});
