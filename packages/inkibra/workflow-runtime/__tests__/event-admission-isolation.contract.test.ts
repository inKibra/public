import { ok } from 'neverthrow';
import { expect, test } from 'bun:test';
import initLogger from '@inkibra/logger';
import {
  event,
  workflow,
  type WorkflowWireAdmissionRequest,
} from '@inkibra/workflow-api';
import { createWorkflowCellRuntime } from '../workflow-cell-runtime';
import { createPgliteWorkflowStorageFixture } from './fixtures/pglite-workflow-storage';
import {
  createAdmissionInput,
  createAdmissionPayload,
  type AdmissionInput,
  type AdmissionPayload,
} from './fixtures/event-admission';
import {
  admissionPairOutcomeSchema,
  admissionInputSchema,
  admissionPayloadSchema,
} from './fixtures/event-admission.schemas';

const definition = workflow(
  {
    name: 'isolated-admission',
    version: '1.0.0',
    input: admissionInputSchema,
    completion: admissionPairOutcomeSchema,
    outputs: {},
    events: {
      signal: event('signal', {
        schema: admissionPayloadSchema,
        capture: (input: AdmissionInput) => `signal:${input.key}`,
        origin: (payload: AdmissionPayload) => payload.occurredAt,
      }),
    },
    retention: {
      historyMs: 1000,
      receiptMs: 60_000,
      failedMs: 1000,
      pendingEventMs: 60_000,
    },
  },
  async ({ input, step, events }) => {
    const first = await step.waitForEvent(events.signal, {
      name: 'first',
      token: `signal:${input.key}`,
    });
    const second = await step.waitForEvent(events.signal, {
      name: 'second',
      token: `signal:${input.key}`,
    });
    if (first.status === 'timed-out' || second.status === 'timed-out')
      return ok({ timedOut: true });
    return ok({ first: first.payload.value, second: second.payload.value });
  },
);

test('same token does not leak across accounts and one admitted identity cannot satisfy two waits', async () => {
  const alpha = await createPgliteWorkflowStorageFixture('admission-alpha');
  const beta = await createPgliteWorkflowStorageFixture('admission-beta');
  try {
    const cells = await Promise.all(
      [alpha, beta].map((fixture, index) =>
        createWorkflowCellRuntime({
          context: {
            address: `workflow/account-${index}`,
            database: fixture.driver,
            alarms: {
              bindTransaction: () => ({
                schedule: async () => {},
                cancel: async () => {},
                publish: () => {},
              }),
              register: () => ({
                schedule: async () => {},
                cancel: async () => {},
              }),
            },
          },
          logger: initLogger(`admission-account-${index}`),
          definitions: new Map([
            [`${definition.name}:${definition.version}`, definition],
          ]),
        }),
      ),
    );
    const firstCell = cells[0];
    const secondCell = cells[1];
    if (!firstCell || !secondCell) throw new Error('Fixture cells missing');
    for (const cell of cells) {
      await definition.start(cell.runtime, createAdmissionInput('shared'), {
        instanceId: 'same-instance',
      });
      await cell.runtime.executeWorkflowStage(definition, 'same-instance');
    }
    const payload: WorkflowWireAdmissionRequest = {
      workflowName: definition.name,
      workflowVersion: definition.version,
      eventName: 'signal',
      instanceId: 'same-instance',
      eventId: 'first-event',
      token: 'signal:shared',
      payload: createAdmissionPayload(11, new Date().toISOString()),
      ifMissing: { kind: 'reject' },
    };
    expect(
      await firstCell.invoke({ method: 'acceptEvent', payload }),
    ).toMatchObject({ outcome: 'ok', value: { status: 'accepted' } });
    await firstCell.runtime.executeWorkflowStage(definition, 'same-instance');
    expect((await alpha.storage.getInstance('same-instance'))?.status).toBe(
      'waiting',
    );
    expect((await beta.storage.getInstance('same-instance'))?.status).toBe(
      'waiting',
    );
    expect(
      await firstCell.invoke({ method: 'acceptEvent', payload }),
    ).toMatchObject({ outcome: 'ok', value: { status: 'duplicate' } });
    await firstCell.runtime.executeWorkflowStage(definition, 'same-instance');
    expect((await alpha.storage.getInstance('same-instance'))?.status).toBe(
      'waiting',
    );
    expect(
      await firstCell.invoke({
        method: 'acceptEvent',
        payload: {
          ...payload,
          eventId: 'second-event',
          payload: createAdmissionPayload(22, new Date().toISOString()),
        },
      }),
    ).toMatchObject({ outcome: 'ok', value: { status: 'accepted' } });
    await firstCell.runtime.executeWorkflowStage(definition, 'same-instance');
    expect(
      (await alpha.storage.getInstance('same-instance'))?.snapshot,
    ).toEqual({ first: 11, second: 22 });
    expect((await alpha.storage.getInstance('same-instance'))?.status).toBe(
      'completed',
    );
    expect((await beta.storage.getInstance('same-instance'))?.status).toBe(
      'waiting',
    );
  } finally {
    await Promise.all([alpha.stop(), beta.stop()]);
  }
});
