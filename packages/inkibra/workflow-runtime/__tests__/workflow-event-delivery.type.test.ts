import { ok } from 'neverthrow';
import { event, workflow } from '@inkibra/workflow-api';
import { createWorkflowClient } from '@inkibra/workflow-api/lib';
import type { FetchTransport } from '@inkibra/router/client';
import {
  admissionValueSchema,
  admissionInputSchema,
  admissionPayloadSchema,
} from './fixtures/event-admission.schemas';
import type {
  AdmissionInput,
  AdmissionPayload,
} from './fixtures/event-admission';

const signal = event('signal', {
  schema: admissionPayloadSchema,
  capture: (input: AdmissionInput) => `signal:${input.key}`,
  origin: (payload: AdmissionPayload) => payload.occurredAt,
});
const definition = workflow(
  {
    name: 'admission-type-proof',
    version: '1.0.0',
    input: admissionInputSchema,
    completion: admissionValueSchema,
    outputs: {},
    events: { signal },
    retention: {
      historyMs: 100,
      receiptMs: 1000,
      failedMs: 1000,
      pendingEventMs: 1000,
    },
  },
  async ({ input, step, events }) => {
    const key: string = input.key;
    // @ts-expect-error schema input never widens to an arbitrary object.
    input.missing;
    // @ts-expect-error exact event map rejects unregistered names.
    events.missing;
    const received = await step.waitForEvent(events.signal, {
      name: 'signal',
      token: `signal:${key}`,
    });
    if (received.status === 'received') {
      const value: number = received.payload.value;
      // @ts-expect-error schema payload is numeric, not a freely chosen caller type.
      const wrong: string = received.payload.value;
      void wrong;
      return ok(value);
    }
    // @ts-expect-error timeout has no fabricated payload.
    received.payload;
    return ok(0);
  },
);

export function admissionTypeProof(
  transport: FetchTransport,
  payload: AdmissionPayload,
) {
  const client = createWorkflowClient(
    {
      transport,
      address: 'workflow/type-proof',
    },
    definition,
  );
  const params = {
    instanceId: 'type-proof',
    eventId: 'event-proof',
    token: 'signal:key',
    payload,
    ifMissing: { kind: 'create', input: { key: 'key' } },
  } as const;
  client.acceptEvent(definition.contract.events.signal, params);
  client.acceptEvent(definition.contract.events.signal, {
    ...params,
    ifMissing: {
      kind: 'create',
      input: {
        // @ts-expect-error create input is derived from installed workflow schema.
        key: 1,
      },
    },
  });
  client.acceptEvent(definition.contract.events.signal, {
    ...params,
    payload: {
      ...payload,
      // @ts-expect-error payload is derived from event schema.
      value: 'wrong',
    },
  });
  const legacy = { name: 'legacy', schema: admissionPayloadSchema };
  // @ts-expect-error schemaless exact-token events cannot enter admission.
  client.acceptEvent(legacy, params);
}
