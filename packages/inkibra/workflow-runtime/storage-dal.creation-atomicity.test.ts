import { describe, expect, test } from 'bun:test';
import initLogger from '@inkibra/logger';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import { createWorkflowInstanceFixture } from './__tests__/fixtures/workflow-storage';
import { DalWorkflowStorage } from './storage-dal';
import type { WorkflowTransitionEventInput } from '@inkibra/workflow-api/type-workflow';

describe('DalWorkflowStorage.saveInstance creation atomicity', () => {
  test('rolls back the instance when an initial event insert fails', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-creation-atomicity-test',
    );

    try {
      const now = '2026-01-01T00:00:00.000Z';
      const instanceId = 'creation-atomicity-instance';
      const collidingEventId = `workflow-event:${instanceId}:1`;

      // The collection enforces ids across its models. A valid, unrelated
      // instance row occupying the deterministic event id makes the real
      // event INSERT fail without mocking the driver or storage.
      await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: collidingEventId,
          workflowName: 'collision-workflow',
          now,
        }),
      );

      const initialEvents: readonly WorkflowTransitionEventInput[] = [
        {
          eventType: 'started',
          payload: { source: 'creation-atomicity-test' },
          timestamp: now,
        },
      ];

      await expect(
        fixture.storage.saveInstance(
          createWorkflowInstanceFixture({
            id: instanceId,
            workflowName: 'creation-atomicity-workflow',
            now,
          }),
          initialEvents,
        ),
      ).rejects.toThrow(/Failed to save initial workflow event/);

      // Use a fresh ambient storage object so this observes only committed
      // state, not rows visible through a still-open transaction.
      const reader = new DalWorkflowStorage(
        fixture.driver,
        initLogger('workflow-storage-creation-atomicity-reader'),
        { ensureCollectionOptions: { createIfNotExists: true } },
      );
      expect(await reader.getInstance(instanceId)).toBeNull();
      expect(await reader.getEvents(instanceId)).toEqual([]);
    } finally {
      await fixture.stop();
    }
  });

  test('preserves the single-insert path without initial events', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-creation-no-events-test',
    );

    try {
      const instance = await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'creation-no-events-instance',
          workflowName: 'creation-no-events-workflow',
          now: '2026-01-01T00:00:00.000Z',
        }),
      );

      expect(instance.nextEventSequence).toBe(1);
      expect(await fixture.storage.getEvents(instance.id)).toEqual([]);
    } finally {
      await fixture.stop();
    }
  });

  test('persists initial events at consecutive sequences', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-creation-events-test',
    );

    try {
      const now = '2026-01-01T00:00:00.000Z';
      const instance = await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'creation-events-instance',
          workflowName: 'creation-events-workflow',
          now,
        }),
        [
          { eventType: 'started', payload: { step: 0 }, timestamp: now },
          {
            eventType: 'stage_completed',
            payload: { step: 1 },
            timestamp: now,
          },
        ],
      );

      expect(instance.nextEventSequence).toBe(3);
      expect(
        (await fixture.storage.getEvents(instance.id)).map((event) => ({
          id: event.id,
          sequence: event.sequence,
          eventType: event.eventType,
          payload: event.payload,
        })),
      ).toEqual([
        {
          id: 'workflow-event:creation-events-instance:1',
          sequence: 1,
          eventType: 'started',
          payload: { step: 0 },
        },
        {
          id: 'workflow-event:creation-events-instance:2',
          sequence: 2,
          eventType: 'stage_completed',
          payload: { step: 1 },
        },
      ]);
    } finally {
      await fixture.stop();
    }
  });
  test('persists initial events through a caller-owned joined transaction', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-creation-joined-transaction-test',
    );

    try {
      const now = '2026-01-01T00:00:00.000Z';
      const instanceId = 'creation-joined-transaction-instance';
      const tx = await fixture.driver.beginTransaction({
        isolation: 'serializable',
      });
      const joined = DalWorkflowStorage.joinTransaction(
        tx,
        initLogger('workflow-storage-creation-joined-transaction'),
      );

      await joined.saveInstance(
        createWorkflowInstanceFixture({
          id: instanceId,
          workflowName: 'creation-joined-transaction-workflow',
          now,
        }),
        [
          {
            eventType: 'started',
            payload: { source: 'joined' },
            timestamp: now,
          },
        ],
      );

      expect(await joined.getEvents(instanceId)).toEqual([
        expect.objectContaining({
          id: `workflow-event:${instanceId}:1`,
          sequence: 1,
          eventType: 'started',
          payload: { source: 'joined' },
        }),
      ]);

      const committed = await tx.commit();
      expect(committed.isErr()).toBe(false);
      expect(await fixture.storage.getEvents(instanceId)).toEqual([
        expect.objectContaining({
          id: `workflow-event:${instanceId}:1`,
          sequence: 1,
          eventType: 'started',
          payload: { source: 'joined' },
        }),
      ]);
    } finally {
      await fixture.stop();
    }
  });
});
