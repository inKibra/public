/**
 * @inkibra/workflow-api - Isomorphic workflow authoring contracts
 *
 * First-class stage and function/OpenWorkflow-style authoring APIs.
 */

import { err, ok } from 'neverthrow';
import type {
  WorkflowAdmissionTimestamp,
  WorkflowSchemaEvent,
} from './type-workflow-admission';
import type {
  WorkflowSchema,
  WorkflowSchemaData,
} from './type-workflow-contract';
import type {
  CompleteResult,
  EventCaptureFunction,
  FailureResult,
  SleepResult,
  SleepUntilResult,
  WorkflowDeadline,
  Snapshot,
  StageTransition,
  WaitForResult,
  WorkflowActionableOutputInput,
  WorkflowOutputCorrelation,
  WorkflowWaitTimeout,
} from './type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';

export { clearRegistry } from './registry';
export {
  workflow,
  defineWorkflow,
  type ExecutableWorkflowContract,
  type StageWorkflowImplementation,
} from './workflow-definition';
export * from './type-workflow';
export * from './type-workflow-service';
export * from './type-workflow-contract';
export * from './type-workflow-cell';
export * from './type-workflow-admission';
export * from './type-workflow-operation';
export * from './type-workflow-schedule';
export {
  validateScheduledRun,
  validateWorkflowScheduleConfig,
  validateWorkflowScheduleOverrides,
} from './type-workflow-schedule.schemas';
export { validateWorkflowAdmissionResolution } from './type-workflow-admission.schemas';
export {
  validateWorkflowWireCancelRequest,
  validateWorkflowWireAdmissionRequest,
  validateWorkflowWireEmitEventToInstanceRequest,
  validateWorkflowWireEnsureSchedulesRequest,
  validateWorkflowWireGetInstanceRequest,
  validateWorkflowWireNudgeScheduleRequest,
  validateWorkflowWireStartRequest,
} from './type-workflow-cell.schemas';
export {
  createWorkflowClient,
  createWorkflowScheduleClient,
  settleWorkflowRoute,
} from './lib/create-workflow-client';

/**
 * Schedule a sleep/delay before continuing to next stage
 */

export function transition<
  TSnapshot extends JsonValue,
  O extends WorkflowActionableOutputInput = never,
>(options: {
  snapshot: Snapshot<TSnapshot>;
  next: string;
  outputs?: O[];
}): Omit<StageTransition<TSnapshot>, 'outputs'> & { outputs?: O[] } {
  return {
    type: 'transition',
    snapshot: options.snapshot,
    next: options.next,
    outputs: options.outputs,
  };
}

export function sleep<TSnapshot extends JsonValue>(
  duration: string | number,
  options: {
    snapshot: Snapshot<TSnapshot>;
    next: string;
    outputs?: never;
  },
): Extract<WorkflowWaitTimeout<TSnapshot>, { type: 'sleep' }>;
export function sleep<
  TSnapshot extends JsonValue,
  O extends WorkflowActionableOutputInput,
>(
  duration: string | number,
  options: {
    snapshot: Snapshot<TSnapshot>;
    next: string;
    outputs: O[];
  },
): Omit<SleepResult<TSnapshot>, 'outputs'> & { outputs: O[] };
export function sleep<TSnapshot extends JsonValue>(
  duration: string | number,
  options: {
    snapshot: Snapshot<TSnapshot>;
    next: string;
    outputs?: WorkflowActionableOutputInput[];
  },
): SleepResult<TSnapshot> {
  return {
    type: 'sleep',
    duration,
    snapshot: options.snapshot,
    next: options.next,
    outputs: options.outputs,
  };
}

export function sleepUntil<TSnapshot extends JsonValue>(
  deadline: WorkflowDeadline,
  options: { snapshot: TSnapshot; next: string; outputs?: never },
): Extract<WorkflowWaitTimeout<TSnapshot>, { type: 'sleepUntil' }>;
export function sleepUntil<
  TSnapshot extends JsonValue,
  O extends WorkflowActionableOutputInput,
>(
  deadline: WorkflowDeadline,
  options: { snapshot: TSnapshot; next: string; outputs: O[] },
): Omit<SleepUntilResult<TSnapshot>, 'outputs'> & { outputs: O[] };
export function sleepUntil<TSnapshot extends JsonValue>(
  deadline: WorkflowDeadline,
  options: {
    snapshot: TSnapshot;
    next: string;
    outputs?: WorkflowActionableOutputInput[];
  },
): SleepUntilResult<TSnapshot> {
  return { type: 'sleepUntil', deadline, ...options };
}

/**
 * Mark workflow as completed with result
 */
export function complete<
  const TResult extends JsonValue,
  O extends WorkflowActionableOutputInput = never,
>(options: {
  result: TResult;
  outputs?: O[];
}): Omit<CompleteResult<TResult>, 'outputs'> & { outputs?: O[] } {
  return {
    type: 'complete',
    result: options.result,
    outputs: options.outputs,
  };
}

/**
 * Mark workflow as failed with optional retry
 */
export function failure<
  TData extends JsonValue = JsonValue,
  O extends WorkflowActionableOutputInput = never,
>(options: {
  reason: string;
  data?: TData;
  retry?: {
    maxAttempts?: number;
    backoffMs?: number;
  };
  outputs?: O[];
}): Omit<FailureResult<TData>, 'outputs'> & { outputs?: O[] } {
  return {
    type: 'failure',
    reason: options.reason,
    data: options.data,
    retry: options.retry,
    outputs: options.outputs,
  };
}

export function actionableOutput<TPayload extends JsonValue>(
  name: string,
  payload: TPayload,
  correlation: WorkflowOutputCorrelation,
): WorkflowActionableOutputInput<TPayload> {
  return {
    kind: 'actionable',
    name,
    payload,
    correlation,
  };
}

/**
 * Wait for a single event token
 */
export function waitFor<
  TSnapshot extends JsonValue,
  O extends WorkflowActionableOutputInput = never,
>(options: {
  token: string;
  snapshot: Snapshot<TSnapshot>;
  timeout?: WorkflowWaitTimeout<TSnapshot>;
  outputs?: O[];
}): Omit<WaitForResult<TSnapshot>, 'outputs'> & { outputs?: O[] } {
  return {
    type: 'waitFor',
    tokens: [options.token],
    mode: 'any',
    snapshot: options.snapshot,
    timeout: options.timeout,
    outputs: options.outputs,
  };
}

/**
 * Wait for any of multiple events
 */
waitFor.any = <
  TSnapshot extends JsonValue,
  O extends WorkflowActionableOutputInput = never,
>(
  tokens: string[],
  options: {
    snapshot: Snapshot<TSnapshot>;
    timeout?: WorkflowWaitTimeout<TSnapshot>;
    outputs?: O[];
  },
): Omit<WaitForResult<TSnapshot>, 'outputs'> & { outputs?: O[] } => ({
  type: 'waitFor',
  tokens,
  mode: 'any',
  snapshot: options.snapshot,
  timeout: options.timeout,
  outputs: options.outputs,
});

/**
 * Wait for all of multiple events
 */
waitFor.all = <
  TSnapshot extends JsonValue,
  O extends WorkflowActionableOutputInput = never,
>(
  tokens: string[],
  options: {
    snapshot: Snapshot<TSnapshot>;
    timeout?: WorkflowWaitTimeout<TSnapshot>;
    outputs?: O[];
  },
): Omit<WaitForResult<TSnapshot>, 'outputs'> & { outputs?: O[] } => ({
  type: 'waitFor',
  tokens,
  mode: 'all',
  snapshot: options.snapshot,
  timeout: options.timeout,
  outputs: options.outputs,
});

/**
 * Create an event definition with typed capture function
 */
export function withCapture<TSnapshot extends JsonValue>(
  captureFunction: EventCaptureFunction<TSnapshot>,
): EventCaptureFunction<TSnapshot> {
  return captureFunction;
}

/**
 * Create an event capture definition for function workflows
 */
export function event<
  I extends JsonValue,
  S extends WorkflowSchema,
  const N extends string,
>(
  name: N,
  config: {
    schema: S & WorkflowSchema<WorkflowSchemaData<S>>;
    capture: EventCaptureFunction<I>;
    origin: (payload: WorkflowSchemaData<S>) => WorkflowAdmissionTimestamp;
  },
): WorkflowSchemaEvent<I, WorkflowSchemaData<S>, N> {
  return {
    name,
    schema: config.schema,
    capture: config.capture,
    admission: {
      readOrigin: (payload) => {
        const validated = config.schema.validate(payload);
        return validated.success
          ? ok(config.origin(validated.data))
          : err('Event origin requires a valid payload');
      },
    },
  };
}
