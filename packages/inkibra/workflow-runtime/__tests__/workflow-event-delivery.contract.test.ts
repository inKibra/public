import { ok } from 'neverthrow';
import { expect, test } from 'bun:test';
import type { CellAlarmHandler, CellRuntimeContext } from '@inkibra/cell';
import initLogger from '@inkibra/logger';
import {
  actionableOutput,
  createWorkflowOutputId,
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
  admissionReceiveOutcomeSchema,
  admissionInputSchema,
  admissionPayloadSchema,
} from './fixtures/event-admission.schemas';

const signal = event('signal', {
  schema: admissionPayloadSchema,
  capture: (input: AdmissionInput) => `signal:${input.key}`,
  origin: (payload: AdmissionPayload) => payload.occurredAt,
});
const definition = workflow(
  {
    name: 'admission-contract',
    version: '1.0.0',
    input: admissionInputSchema,
    completion: admissionReceiveOutcomeSchema,
    outputs: {},
    events: { signal },
    retention: {
      historyMs: 1000,
      receiptMs: 60_000,
      failedMs: 1000,
      pendingEventMs: 60_000,
    },
  },
  async ({ input, step, events }) => {
    const result = await step.waitForEvent(events.signal, {
      name: 'receive',
      token: `signal:${input.key}`,
    });
    if (result.status === 'timed-out') return ok({ timedOut: true });
    return ok({ eventId: result.eventId, value: result.payload.value });
  },
);

async function createFixture(name: string) {
  const fixture = await createPgliteWorkflowStorageFixture(name);
  const context: CellRuntimeContext<typeof fixture.driver> = {
    address: `workflow/${name}`,
    database: fixture.driver,
    alarms: {
      bindTransaction: () => ({
        schedule: async () => {},
        cancel: async () => {},
        publish: () => {},
      }),
      register: (_name: string, _handler: CellAlarmHandler) => ({
        schedule: async () => {},
        cancel: async () => {},
      }),
    },
  };
  const cell = await createWorkflowCellRuntime({
    context,
    logger: initLogger(name),
    definitions: new Map([
      [`${definition.name}:${definition.version}`, definition],
    ]),
  });
  return { ...fixture, cell };
}

function request(instanceId: string): WorkflowWireAdmissionRequest {
  return {
    workflowName: definition.name,
    workflowVersion: definition.version,
    eventName: 'signal',
    instanceId,
    eventId: `event:${instanceId}`,
    token: `signal:${instanceId}`,
    payload: createAdmissionPayload(7, new Date().toISOString()),
    ifMissing: { kind: 'create', input: createAdmissionInput(instanceId) },
  };
}

test('early admission survives runtime recreation, consumes payload once and deduplicates after completion', async () => {
  const fixture = await createFixture('early-admission');
  try {
    const payload = request('early');
    const accepted = await fixture.cell.invoke({
      method: 'acceptEvent',
      payload,
    });
    expect(accepted).toEqual({
      outcome: 'ok',
      value: {
        status: 'accepted',
        instanceId: 'early',
        eventId: 'event:early',
        created: true,
      },
    });
    expect((await fixture.storage.getInstance('early'))?.status).not.toBe(
      'completed',
    );
    const recreated = await createWorkflowCellRuntime({
      context: {
        address: 'workflow/early-admission',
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
      logger: initLogger('early-admission-recreated'),
      definitions: new Map([
        [`${definition.name}:${definition.version}`, definition],
      ]),
    });
    await recreated.runtime.executeWorkflowStage(definition, 'early');
    expect((await fixture.storage.getInstance('early'))?.snapshot).toEqual({
      eventId: 'event:early',
      value: 7,
    });
    expect((await fixture.storage.getInstance('early'))?.status).toBe(
      'completed',
    );
    const duplicate = await recreated.invoke({
      method: 'acceptEvent',
      payload,
    });
    expect(duplicate).toMatchObject({
      outcome: 'ok',
      value: { status: 'duplicate', eventId: 'event:early' },
    });
    const collision = await recreated.invoke({
      method: 'acceptEvent',
      payload: {
        ...payload,
        payload: { ...createAdmissionPayload(8, new Date().toISOString()) },
      },
    });
    expect(collision).toMatchObject({
      outcome: 'error',
      error: {
        code: 'WORKFLOW_EVENT_ADMISSION',
        data: { reason: 'identity-conflict' },
      },
    });
    expect((await fixture.storage.getInstance('early'))?.snapshot).toEqual({
      eventId: 'event:early',
      value: 7,
    });
  } finally {
    await fixture.stop();
  }
});

test.each([
  {
    name: 'malformed payload',
    reason: 'invalid-payload',
    mutate: (base: WorkflowWireAdmissionRequest) => ({
      ...base,
      payload: {
        ...createAdmissionPayload(7, new Date().toISOString()),
        value: 'invalid',
      },
    }),
  },
  {
    name: 'malformed creation input',
    reason: 'invalid-input',
    mutate: (base: WorkflowWireAdmissionRequest) => ({
      ...base,
      ifMissing: {
        kind: 'create' as const,
        input: { ...createAdmissionInput('invalid'), key: 7 },
      },
    }),
  },
  {
    name: 'unknown event',
    reason: 'unknown-event',
    mutate: (base: WorkflowWireAdmissionRequest) => ({
      ...base,
      eventName: 'unregistered',
    }),
  },
  {
    name: 'explicit missing rejection',
    reason: 'missing-instance',
    mutate: (base: WorkflowWireAdmissionRequest) => ({
      ...base,
      ifMissing: { kind: 'reject' as const },
    }),
  },
  {
    name: 'expired provider origin',
    reason: 'expired',
    mutate: (base: WorkflowWireAdmissionRequest) => ({
      ...base,
      payload: createAdmissionPayload(7, '2000-01-01T00:00:00.000Z'),
    }),
  },
])(
  'rejects $name without creating an execution',
  async ({ reason, mutate }) => {
    const fixture = await createFixture(`reject-${reason}`);
    try {
      const result = await fixture.cell.invoke({
        method: 'acceptEvent',
        payload: mutate(request('rejected')),
      });
      expect(result).toMatchObject({
        outcome: 'error',
        error: { code: 'WORKFLOW_EVENT_ADMISSION', data: { reason } },
      });
      expect(await fixture.storage.getInstance('rejected')).toBeNull();
    } finally {
      await fixture.stop();
    }
  },
);

test('cleanup preserves retrying outputs and retains newly dead-lettered output history for its full failure window', async () => {
  const fixture = await createFixture('admission-output-retention');
  try {
    const payload = request('output-retention');
    expect(
      await fixture.cell.invoke({ method: 'acceptEvent', payload }),
    ).toMatchObject({
      outcome: 'ok',
      value: { status: 'accepted' },
    });
    await fixture.storage.commitTransition({
      instanceId: payload.instanceId,
      events: [],
      outputs: [
        actionableOutput(
          'notify',
          { value: 7 },
          {
            inputName: 'notification.result',
            token: 'notification:output-retention',
          },
        ),
      ],
    });
    await fixture.cell.runtime.executeWorkflowStage(
      definition,
      payload.instanceId,
    );
    const completed = await fixture.storage.getInstance(payload.instanceId);
    if (completed === null)
      throw new Error('Completed admission instance was missing');
    expect(completed.status).toBe('completed');
    const outputId = createWorkflowOutputId(payload.instanceId, 1);
    const terminalAt = Date.parse(completed.modified);
    const retryAt = new Date(terminalAt + 2_000).toISOString();
    const claim = {
      consumerId: 'retention-consumer',
      route: 'retention-route',
      leaseMs: 59_999,
      maxAttempts: 1,
    };
    await fixture.storage.claimOutput({ ...claim, now: retryAt });
    await fixture.storage.cleanupAdmissions(retryAt);
    expect(await fixture.storage.getOutput(outputId)).toMatchObject({
      status: 'claimed',
      payload: { value: 7 },
    });
    expect(await fixture.storage.getInstance(payload.instanceId)).toMatchObject(
      {
        status: 'completed',
      },
    );

    // Cleanup deferred while delivery was unresolved. Exhaust the claim just
    // before that next pass, long after the terminal instance's history expired.
    const deadLetterAt = new Date(terminalAt + 61_999).toISOString();
    await fixture.storage.claimOutput({ ...claim, now: deadLetterAt });
    await fixture.storage.cleanupAdmissions(
      new Date(terminalAt + 62_000).toISOString(),
    );
    expect(await fixture.storage.getOutput(outputId)).toMatchObject({
      status: 'dead_letter',
      payload: { value: 7 },
      modified: deadLetterAt,
    });
    expect(await fixture.storage.getInstance(payload.instanceId)).toMatchObject(
      {
        status: 'completed',
      },
    );

    await fixture.storage.cleanupAdmissions(
      new Date(terminalAt + 62_998).toISOString(),
    );
    expect(await fixture.storage.getOutput(outputId)).toMatchObject({
      status: 'dead_letter',
      payload: { value: 7 },
    });
    await fixture.storage.cleanupAdmissions(
      new Date(terminalAt + 62_999).toISOString(),
    );
    expect(await fixture.storage.getOutput(outputId)).toBeNull();
    expect(await fixture.storage.getInstance(payload.instanceId)).toBeNull();
    expect(
      await fixture.storage.getAdmission(payload.instanceId, payload.eventId),
    ).toBeNull();
  } finally {
    await fixture.stop();
  }
});

test('cleanup removes a delivered output with its consumer checkpoint, so a later run under the same id starts clean', async () => {
  const fixture = await createFixture('admission-checkpoint-cleanup');
  try {
    const payload = request('checkpoint-cleanup');
    expect(
      await fixture.cell.invoke({ method: 'acceptEvent', payload }),
    ).toMatchObject({ outcome: 'ok', value: { status: 'accepted' } });
    await fixture.storage.commitTransition({
      instanceId: payload.instanceId,
      events: [],
      outputs: [
        actionableOutput(
          'notify',
          { value: 7 },
          {
            inputName: 'notification.result',
            token: 'notification:checkpoint-cleanup',
          },
        ),
      ],
    });
    await fixture.cell.runtime.executeWorkflowStage(
      definition,
      payload.instanceId,
    );
    const completed = await fixture.storage.getInstance(payload.instanceId);
    if (completed === null) throw new Error('Completed instance was missing');
    const terminalAt = Date.parse(completed.modified);
    const outputId = createWorkflowOutputId(payload.instanceId, 1);
    const consumerId = 'checkpoint-consumer';
    const [claim] = await fixture.storage.claimOutput({
      consumerId,
      route: 'checkpoint-route',
      leaseMs: 30_000,
      maxAttempts: 3,
      now: completed.modified,
    });
    if (claim === undefined) throw new Error('Output was not claimed');
    await fixture.storage.recordConsumerCheckpoint({
      ref: claim.ref,
      checkpoint: { appliedAt: completed.modified, data: { accepted: true } },
    });
    await fixture.storage.markOutputDelivered({
      ref: claim.ref,
      now: completed.modified,
    });
    expect(
      await fixture.storage.getConsumerCheckpoint(consumerId, outputId),
    ).not.toBeNull();

    await fixture.storage.cleanupAdmissions(
      new Date(terminalAt + 62_999).toISOString(),
    );
    expect(await fixture.storage.getInstance(payload.instanceId)).toBeNull();
    expect(await fixture.storage.getOutput(outputId)).toBeNull();
    // The checkpoint is keyed by output id, which the next run reuses.
    expect(
      await fixture.storage.getConsumerCheckpoint(consumerId, outputId),
    ).toBeNull();
  } finally {
    await fixture.stop();
  }
});

test('the retention sweep leaves an instance with a live receipt a deadline at that receipt, so the backfill does not take it up again', async () => {
  const fixture = await createFixture('admission-receipt-deadline');
  try {
    const payload = request('receipt-deadline');
    expect(
      await fixture.cell.invoke({ method: 'acceptEvent', payload }),
    ).toMatchObject({ outcome: 'ok', value: { status: 'accepted' } });
    await fixture.cell.runtime.executeWorkflowStage(
      definition,
      payload.instanceId,
    );
    const completed = await fixture.storage.getInstance(payload.instanceId);
    if (completed === null) throw new Error('Completed instance was missing');
    const admission = await fixture.storage.getAdmission(
      payload.instanceId,
      payload.eventId,
    );
    if (admission === null) throw new Error('Admission was missing');
    // History retention (1 s here) has passed; the receipt has not.
    expect(completed.retainUntil).toBeDefined();
    const sweptAt = new Date(
      Date.parse(completed.modified) + 2_000,
    ).toISOString();
    expect(admission.receiptUntil > sweptAt).toBe(true);
    await fixture.storage.cleanupRetainedInstances(sweptAt);
    const deferred = await fixture.storage.getInstance(payload.instanceId);
    expect(deferred?.retainUntil).toBe(admission.receiptUntil);
    expect(
      (await fixture.storage.listUnretainedTerminalInstances()).map(
        (instance) => instance.id,
      ),
    ).not.toContain(payload.instanceId);
  } finally {
    await fixture.stop();
  }
});

test('rejects creation input that conflicts with a precreated execution without admitting the event', async () => {
  const fixture = await createFixture('admission-input-poisoning');
  try {
    const payload = request('precreated');
    const persistedInput = createAdmissionInput('different-capture');
    await definition.start(fixture.cell.runtime, persistedInput, {
      instanceId: payload.instanceId,
    });
    expect(
      await fixture.cell.invoke({ method: 'acceptEvent', payload }),
    ).toMatchObject({
      outcome: 'error',
      error: {
        code: 'WORKFLOW_EVENT_ADMISSION',
        data: { reason: 'identity-conflict' },
      },
    });
    expect(
      await fixture.storage.getAdmission(payload.instanceId, payload.eventId),
    ).toBeNull();
    expect(await fixture.storage.getInstance(payload.instanceId)).toMatchObject(
      {
        input: persistedInput,
      },
    );
  } finally {
    await fixture.stop();
  }
});
