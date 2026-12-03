import type { IsoDateTime } from '@inkibra/api-base/constants/timestamp';
import { defineError, type ErrorDescriptorType } from '@inkibra/error-base';
import type { Result } from 'neverthrow';
import type { IValidation, tags } from 'typia/lib/module';
import type {
  WorkflowDefinitionCarrier,
  EventCaptureFunction,
  WorkflowEventToken,
  WorkflowInput,
  WorkflowInstance,
} from './type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';
import type { WorkflowCellFailure } from './type-workflow-cell';
import type {
  WorkflowEventContract,
  WorkflowSchema,
  WorkflowSchemaData,
} from './type-workflow-contract';

export type WorkflowAdmissionTimestamp = IsoDateTime;
export type WorkflowAdmissionEventId = string & tags.MinLength<1>;
export type WorkflowPayloadSchema<T = unknown> = (
  input: unknown,
) => IValidation<T>;
export type WorkflowSchemaPayload<S extends WorkflowPayloadSchema> = Extract<
  ReturnType<S>,
  { success: true }
>['data'];

export type WorkflowRetentionPolicy = {
  historyMs: number & tags.Minimum<0>;
  receiptMs: number & tags.Minimum<1>;
  failedMs: number & tags.Minimum<0>;
  pendingEventMs: number & tags.Minimum<1>;
};

export type WorkflowEventAdmissionPolicy = {
  readonly readOrigin: (
    payload: JsonValue,
  ) => Result<WorkflowAdmissionTimestamp, string>;
};
export type WorkflowBoundSchemaEvent<P extends JsonValue = JsonValue> = Omit<
  WorkflowEventContract,
  'schema' | 'admission'
> & {
  readonly schema: WorkflowSchema<P>;
  readonly admission: WorkflowEventAdmissionPolicy;
};
export type WorkflowSchemaEvent<
  I extends JsonValue,
  P extends JsonValue,
  N extends string = string,
> = WorkflowBoundSchemaEvent<P> & {
  readonly name: N;
  readonly capture: EventCaptureFunction<I>;
};
export type WorkflowEventPayload<E extends WorkflowBoundSchemaEvent> =
  WorkflowSchemaData<E['schema']>;
export type WorkflowSchemaEventOf<W extends WorkflowDefinitionCarrier> =
  Extract<
    W['contract']['events'][keyof W['contract']['events']],
    WorkflowBoundSchemaEvent
  >;
export type WorkflowEventAdmissionParams<
  W extends WorkflowDefinitionCarrier,
  E extends WorkflowBoundSchemaEvent,
> = {
  instanceId: WorkflowInstance<JsonValue>['id'];
  eventId: WorkflowAdmissionEventId;
  token: WorkflowEventToken;
  payload: WorkflowEventPayload<E>;
  ifMissing: { kind: 'reject' } | { kind: 'create'; input: WorkflowInput<W> };
};
export type WorkflowEventAdmission = {
  status: 'accepted' | 'duplicate';
  instanceId: WorkflowInstance<JsonValue>['id'];
  eventId: WorkflowAdmissionEventId;
  created: boolean;
};
export type WorkflowEventWaitResult<P> =
  | {
      status: 'received';
      eventId: WorkflowAdmissionEventId;
      token: WorkflowEventToken;
      payload: P;
    }
  | { status: 'timed-out' };
export type WorkflowEventWaitOptions = {
  name: string;
  token: WorkflowEventToken;
  timeout?: string | number;
};

export const WorkflowEventAdmissionError = defineError<
  'WORKFLOW_EVENT_ADMISSION',
  {
    reason:
      | 'missing-instance'
      | 'terminal-instance'
      | 'unknown-event'
      | 'invalid-payload'
      | 'invalid-input'
      | 'identity-conflict'
      | 'expired'
      | 'missing-policy'
      | 'unconsumed-events'
      | 'wrong-account';
    instanceId: WorkflowInstance<JsonValue>['id'];
  }
>('WORKFLOW_EVENT_ADMISSION').message<string>();
export type WorkflowEventAdmissionError = ErrorDescriptorType<
  typeof WorkflowEventAdmissionError
>;
export type WorkflowEventAdmissionFailure =
  WorkflowEventAdmissionError | WorkflowCellFailure;

/** Exception adapter for the existing transaction/step execution contract. */
export class WorkflowPendingAdmissionsError extends Error {
  readonly failure: WorkflowEventAdmissionError;
  constructor(instanceId: WorkflowInstance<JsonValue>['id']) {
    super('Workflow cannot complete with unconsumed accepted events');
    this.name = 'WorkflowPendingAdmissionsError';
    this.failure = WorkflowEventAdmissionError.create(this.message, {
      reason: 'unconsumed-events',
      instanceId,
    });
  }
}

export type WorkflowWireAdmissionRequest = {
  workflowName: string;
  workflowVersion: string;
  eventName: string;
  instanceId: WorkflowInstance<JsonValue>['id'];
  eventId: WorkflowAdmissionEventId;
  token: WorkflowEventToken;
  payload: JsonValue;
  ifMissing: { kind: 'reject' } | { kind: 'create'; input: JsonValue };
};

export type WorkflowPendingAdmission = {
  id: string;
  eventId: WorkflowAdmissionEventId;
  token: WorkflowEventToken;
  payload: JsonValue;
};

export type WorkflowAdmissionResolution = {
  stepName: string;
  eventName: string;
  result: WorkflowEventWaitResult<JsonValue>;
};
