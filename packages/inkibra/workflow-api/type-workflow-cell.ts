import type {
  WorkflowEventAdmission,
  WorkflowEventAdmissionError,
  WorkflowEventAdmissionFailure,
  WorkflowEventAdmissionParams,
  WorkflowSchemaEventOf,
  WorkflowWireAdmissionRequest,
} from './type-workflow-admission';
import { defineError, type ErrorDescriptorType } from '@inkibra/error-base';
import type { ResultAsync } from 'neverthrow';
import type { CellAddress } from '@inkibra/cell';
import type { FetchTransport } from '@inkibra/router/client';
import type {
  WorkflowDefinitionCarrier,
  WorkflowInput,
  WorkflowInstance,
} from './type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';
import type {
  WorkflowEventDispatchResult,
  WorkflowExactInstanceEventDispatchParams,
  WorkflowExactInstanceEventDispatchResult,
  WorkflowStartOptions,
} from './type-workflow-service';
import type {
  WorkflowSchemaData,
  WorkflowTypedToken,
  WorkflowValidationError,
} from './type-workflow-contract';
import type {
  WorkflowScheduleEnsureResult,
  WorkflowScheduleId,
} from './type-workflow-schedule';

export const WorkflowDefinitionNotFoundError = defineError<
  'WORKFLOW_DEFINITION_NOT_FOUND',
  { workflowName: string; workflowVersion: string }
>(
  'WORKFLOW_DEFINITION_NOT_FOUND',
).message<'Workflow definition is not installed in this cell'>();
export type WorkflowDefinitionNotFoundError = ErrorDescriptorType<
  typeof WorkflowDefinitionNotFoundError
>;

export const WorkflowCellRuntimeError = defineError<
  'WORKFLOW_CELL_RUNTIME',
  { reason: string }
>('WORKFLOW_CELL_RUNTIME').message<'Workflow cell operation failed'>();
export type WorkflowCellRuntimeError = ErrorDescriptorType<
  typeof WorkflowCellRuntimeError
>;

export const WorkflowCellTransportError = defineError<
  'WORKFLOW_CELL_TRANSPORT',
  { reason: string }
>('WORKFLOW_CELL_TRANSPORT').message<'Workflow cell transport failed'>();
export type WorkflowCellTransportError = ErrorDescriptorType<
  typeof WorkflowCellTransportError
>;

export const WorkflowCellWireError = defineError<
  'WORKFLOW_CELL_WIRE',
  { reason: string }
>('WORKFLOW_CELL_WIRE').message<'Workflow cell returned an invalid response'>();
export type WorkflowCellWireError = ErrorDescriptorType<
  typeof WorkflowCellWireError
>;

/** The cell's front door refused the request before it reached the cell. */
export const WorkflowCellAdmissionRefusedError = defineError<
  'WORKFLOW_CELL_ADMISSION_REFUSED',
  { reason: string }
>(
  'WORKFLOW_CELL_ADMISSION_REFUSED',
).message<'Workflow cell refused the request'>();
export type WorkflowCellAdmissionRefusedError = ErrorDescriptorType<
  typeof WorkflowCellAdmissionRefusedError
>;

export type WorkflowCellFailure =
  | WorkflowCellAdmissionRefusedError
  | WorkflowValidationError
  | WorkflowDefinitionNotFoundError
  | WorkflowCellRuntimeError
  | WorkflowCellTransportError
  | WorkflowCellWireError
  | WorkflowEventAdmissionError;

export type WorkflowWireStartRequest = {
  readonly workflowName: string;
  readonly workflowVersion: string;
  readonly input: JsonValue;
  readonly options?: WorkflowStartOptions;
};

export type WorkflowWireGetInstanceRequest = {
  readonly instanceId: string;
};

export type WorkflowWireCancelRequest = {
  readonly instanceId: string;
  readonly reason?: string;
  /**
   * Cancel only the run last observed at this `modified`; a run that has
   * since progressed or been restarted is left alone.
   */
  readonly expectedModified?: WorkflowInstance<JsonValue>['modified'];
};

export type WorkflowWireError = {
  readonly outcome: 'error';
  readonly error:
    | WorkflowValidationError
    | WorkflowDefinitionNotFoundError
    | WorkflowCellRuntimeError
    | WorkflowEventAdmissionError;
};

export type WorkflowWireResponses = {
  readonly acceptEvent:
    | { readonly outcome: 'ok'; readonly value: WorkflowEventAdmission }
    | WorkflowWireError;
  readonly start:
    | { readonly outcome: 'ok'; readonly value: WorkflowInstance<JsonValue> }
    | WorkflowWireError;
  readonly emitEventToInstance:
    | {
        readonly outcome: 'ok';
        readonly value: WorkflowExactInstanceEventDispatchResult;
      }
    | WorkflowWireError;
  readonly getInstance:
    | {
        readonly outcome: 'ok';
        readonly value: WorkflowInstance<JsonValue> | null;
      }
    | WorkflowWireError;
  readonly cancel:
    { readonly outcome: 'ok'; readonly value: boolean } | WorkflowWireError;
  readonly ensureSchedules:
    | { readonly outcome: 'ok'; readonly value: WorkflowScheduleEnsureResult }
    | WorkflowWireError;
  readonly nudgeSchedule:
    | { readonly outcome: 'ok'; readonly value: WorkflowEventDispatchResult }
    | WorkflowWireError;
};

export type WorkflowWireRequests = {
  readonly acceptEvent: WorkflowWireAdmissionRequest;
  readonly start: WorkflowWireStartRequest;
  readonly emitEventToInstance: WorkflowExactInstanceEventDispatchParams;
  readonly getInstance: WorkflowWireGetInstanceRequest;
  readonly cancel: WorkflowWireCancelRequest;
  /** Reconciles this cell's declared schedules with its scheduler instances. */
  readonly ensureSchedules: WorkflowWireEnsureSchedulesRequest;
  readonly nudgeSchedule: WorkflowWireNudgeScheduleRequest;
};

/**
 * Asks a schedule to run as soon as possible. Repeated nudges are not
 * deduplicated by identity: each one that finds the scheduler listening wakes
 * it, and nudges during a run coalesce into one follow-up run.
 */
export type WorkflowWireNudgeScheduleRequest = {
  readonly scheduleId: WorkflowScheduleId;
};

export type WorkflowWireEnsureSchedulesRequest = {
  /** Why the ensure ran; informational. */
  readonly trigger: 'deploy' | 'local';
};
export type WorkflowCellInvocation<
  TMethod extends keyof WorkflowWireRequests = keyof WorkflowWireRequests,
> = {
  [TKey in TMethod]: {
    readonly method: TKey;
    readonly payload: WorkflowWireRequests[TKey];
  };
}[TMethod];

export type WorkflowClient<W extends WorkflowDefinitionCarrier> = {
  acceptEvent<E extends WorkflowSchemaEventOf<W>>(
    event: E,
    params: WorkflowEventAdmissionParams<W, NoInfer<E>>,
  ): ResultAsync<WorkflowEventAdmission, WorkflowEventAdmissionFailure>;
  start: (
    input: WorkflowInput<W>,
    options?: WorkflowStartOptions,
  ) => ResultAsync<WorkflowInstance<JsonValue>, WorkflowCellFailure>;
  emitEventToInstance: (
    ...args: {
      [K in keyof W['contract']['events']]: [
        instanceId: string,
        token: WorkflowTypedToken<W['contract']['events'][K]>,
        payload: WorkflowSchemaData<W['contract']['events'][K]['schema']>,
      ];
    }[keyof W['contract']['events']]
  ) => ResultAsync<
    WorkflowExactInstanceEventDispatchResult,
    WorkflowCellFailure
  >;
  getInstance(
    instanceId: string,
  ): ResultAsync<WorkflowInstance<JsonValue> | null, WorkflowCellFailure>;
  cancel(
    instanceId: string,
    options?: Pick<WorkflowWireCancelRequest, 'reason' | 'expectedModified'>,
  ): ResultAsync<boolean, WorkflowCellFailure>;
};

export type WorkflowClientFactory<Target = CellAddress> = <
  W extends WorkflowDefinitionCarrier,
>(
  target: Target,
  workflow: W,
) => WorkflowClient<W>;

export type CreateWorkflowClientOptions = {
  /** A router transport whose `fetch` reaches the cell hosting the workflow. */
  readonly transport: FetchTransport;
  readonly address: CellAddress;
};
