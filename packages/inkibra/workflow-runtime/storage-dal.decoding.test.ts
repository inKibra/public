import { describe, expect, test } from 'bun:test';
import type { TypedObjectBase } from '@inkibra/dal-connection';
import initLogger from '@inkibra/logger';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import { createWorkflowInstanceFixture } from './__tests__/fixtures/workflow-storage';
import { WORKFLOW_COLLECTION } from './storage-dal.table';

const now = '2026-01-01T00:00:00.000Z';

/**
 * A persisted row these tests are free to corrupt. The corruptions target
 * domain fields (`eventTokens`, an output's denormalized envelope), never the
 * storage base, so `TypedObjectBase` still holds and the driver accepts it —
 * which is the point: the row reaches the decoder looking structurally fine.
 */
type MutableRow = TypedObjectBase & Record<string, unknown>;

async function mutateRow(
  fixture: Awaited<ReturnType<typeof createPgliteWorkflowStorageFixture>>,
  id: string,
  mutate: (row: MutableRow) => MutableRow,
  name: string,
): Promise<void> {
  const logger = initLogger(name);
  const result = await fixture.driver.get<MutableRow>(
    logger,
    WORKFLOW_COLLECTION,
    id,
  );
  if (result.isErr() || !result.value.value) {
    throw new Error(`Expected row to exist: ${id}`);
  }
  const replacement = mutate(result.value.value.value);
  const replaced = await fixture.driver.replace(
    logger,
    WORKFLOW_COLLECTION,
    result.value.value.cas,
    replacement,
  );
  expect(replaced.isErr()).toBe(false);
}

describe('DalWorkflowStorage decoding', () => {
  test('keeps in-memory omission defaults while persisted omission is rejected', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-decoding-instance-defaults-test',
    );
    try {
      const instance = createWorkflowInstanceFixture({
        id: 'decoding-instance-defaults',
        workflowName: 'decoding-defaults',
        now,
      });
      Reflect.deleteProperty(instance, 'eventTokens');
      const saved = await fixture.storage.saveInstance(instance);
      expect(saved.eventTokens).toEqual([]);

      await mutateRow(
        fixture,
        saved.id,
        (row) => {
          const { eventTokens: _eventTokens, ...withoutEventTokens } = row;
          return withoutEventTokens;
        },
        'workflow-storage-decoding-instance-missing-token',
      );

      await expect(fixture.storage.getInstance(saved.id)).rejects.toMatchObject(
        {
          message: expect.stringMatching(/eventTokens/),
          cause: expect.any(Array),
        },
      );
    } finally {
      await fixture.stop();
    }
  });

  test.each<{ field: string; mutate: (row: MutableRow) => MutableRow }>([
    {
      field: 'instanceId',
      mutate: (row) => ({ ...row, instanceId: 'wrong-instance-id' }),
    },
    {
      field: 'status',
      mutate: (row) => ({ ...row, status: 'completed' }),
    },
    {
      field: 'sequence',
      mutate: (row) => ({ ...row, sequence: 999 }),
    },
  ])(
    'rejects an output row whose denormalized $field disagrees with its payload',
    async ({ field, mutate }) => {
      const fixture = await createPgliteWorkflowStorageFixture(
        `workflow-storage-decoding-output-${field}-test`,
      );
      try {
        const instance = await fixture.storage.saveInstance(
          createWorkflowInstanceFixture({
            id: `decoding-output-${field}`,
            workflowName: 'decoding-output',
            now,
          }),
        );
        const commit = await fixture.storage.commitTransition({
          instanceId: instance.id,
          outputs: [
            {
              kind: 'actionable',
              name: 'decode-me',
              payload: {},
              correlation: { inputName: 'input', token: 'token' },
            },
          ],
          events: [],
          now,
        });
        const output = commit.outputs[0];
        if (!output) {
          throw new Error('Expected committed output');
        }
        await mutateRow(
          fixture,
          output.id,
          mutate,
          `workflow-storage-decoding-output-${field}-mutate`,
        );

        await expect(fixture.storage.getOutput(output.id)).rejects.toThrow(
          new RegExp(field),
        );
      } finally {
        await fixture.stop();
      }
    },
  );

  test('reports the invalid nested output path and validation cause', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-storage-decoding-output-diagnostic-test',
    );
    try {
      const instance = await fixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'decoding-output-diagnostic',
          workflowName: 'decoding-output-diagnostic',
          now,
        }),
      );
      const commit = await fixture.storage.commitTransition({
        instanceId: instance.id,
        outputs: [
          {
            kind: 'actionable',
            name: 'decode-me',
            payload: {},
            correlation: { inputName: 'input', token: 'token' },
          },
        ],
        events: [],
        now,
      });
      const output = commit.outputs[0];
      if (!output) {
        throw new Error('Expected committed output');
      }
      await mutateRow(
        fixture,
        output.id,
        (row) => {
          const nested = row.output as Record<string, unknown>;
          const { status: _status, ...withoutStatus } = nested;
          return { ...row, output: withoutStatus };
        },
        'workflow-storage-decoding-output-diagnostic-mutate',
      );

      await expect(fixture.storage.getOutput(output.id)).rejects.toMatchObject({
        message: expect.stringMatching(/status/),
        cause: expect.any(Array),
      });
    } finally {
      await fixture.stop();
    }
  });
});
