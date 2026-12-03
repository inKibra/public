/**
 * Type definitions for the @inkibra/workflow system
 */

import type {
  WorkflowBoundSchemaEvent,
  WorkflowEventWaitOptions,
  WorkflowEventWaitResult,
  WorkflowPendingAdmission,
} from './type-workflow-admission';
import type { JsonObject, JsonValue } from '@inkibra/api-base/json-value';
import type { Result } from 'neverthrow';
import type { tags } from 'typia/lib/module';
import type {
  WorkflowContract,
  WorkflowInputFor,
  WorkflowSchema,
  WorkflowStartFailedError,
  WorkflowValidationError,
  WorkflowSchemaData,
} from './type-workflow-contract';
import type {
  CheckedFunctionWorkflowDefinition,
  CheckedStageWorkflowDefinition,
  CheckedWorkflowDefinition,
  WorkflowStartPort,
} from './workflow-execution';
import type { WorkflowStartOptions } from './type-workflow-service';

/**
 * A correlation token: the identity a workflow waits on and an
 * `event_received` event records a receipt for.
 *
 * Tokens are authored by the caller's event definition
 * (`(snapshot) => \`signal:${snapshot.id}\``), so they are deliberately NOT
 * brand-shaped — `Brand.BrandRegex` expects `prefix_<ulid>` and claiming that
 * here would be a false constraint. What is real is that the same concept
 * crosses `WorkflowInstance.eventTokens`, the dispatch parameters, and the
 * indexed `token` column on the event row, so it gets one name at the owner.
 * `MinLength<1>` is honest: an empty token identifies nothing, and because
 * instances are validated with `createValidateEquals`, the constraint is
 * enforced at the persistence boundary rather than only documented.
 */
export type WorkflowEventToken = string & tags.MinLength<1>;

/**
 * An execution's identity: the holder of a workflow lock, and the same value
 * a claim records. `lock.executionId` and `claimHolderId` are the same domain,
 * so they share a type rather than both being `string`.
 */
export type WorkflowExecutionId = string & tags.MinLength<1>;

/**
 * Snapshot type ensures only JSON-serializable data crosses stage boundaries
 */
export type Snapshot<T extends JsonValue> = T;

/**
 * Stage return types
 */
export type StageTransition<TSnapshot extends JsonValue> = {
  type: 'transition';
  snapshot: Snapshot<TSnapshot>;
  next: string;
  outputs?: WorkflowActionableOutputInput[];
};

export type SleepResult<TSnapshot extends JsonValue> = {
  type: 'sleep';
  duration: string | number; // ISO duration string or milliseconds
  snapshot: Snapshot<TSnapshot>;
  next: string;
  outputs?: WorkflowActionableOutputInput[];
};

export type WorkflowDeadline = string & tags.Format<'date-time'>;
export type SleepUntilResult<TSnapshot extends JsonValue> = {
  type: 'sleepUntil';
  deadline: WorkflowDeadline;
  snapshot: Snapshot<TSnapshot>;
  next: string;
  outputs?: WorkflowActionableOutputInput[];
};
export type WorkflowStageExecutionId = WorkflowEvent['id'];

export type WorkflowWaitTimeout<TSnapshot extends JsonValue> = (
  | Omit<SleepResult<TSnapshot>, 'outputs'>
  | Omit<SleepUntilResult<TSnapshot>, 'outputs'>
) & { outputs?: never };

export type CompleteResult<TResult extends JsonValue = JsonValue> = {
  type: 'complete';
  result: TResult;
  outputs?: WorkflowActionableOutputInput[];
};

export type FailureResult<TData extends JsonValue = JsonValue> = {
  type: 'failure';
  reason: string;
  data?: TData;
  retry?: {
    maxAttempts?: number;
    backoffMs?: number;
  };
  outputs?: WorkflowActionableOutputInput[];
};

export type WaitForResult<TSnapshot extends JsonValue> = {
  type: 'waitFor';
  tokens: string[];
  mode: 'any' | 'all';
  snapshot: Snapshot<TSnapshot>;
  timeout?: WorkflowWaitTimeout<TSnapshot>;
  outputs?: WorkflowActionableOutputInput[];
};

export type StageResult<TSnapshot extends JsonValue> =
  | StageTransition<TSnapshot>
  | SleepResult<TSnapshot>
  | SleepUntilResult<TSnapshot>
  | CompleteResult
  | FailureResult
  | WaitForResult<TSnapshot>;

/**
 * Event definition types
 */
export type EventCaptureFunction<TSnapshot extends JsonValue> = (
  snapshot: Snapshot<TSnapshot>,
) => WorkflowEventToken;

export type EventDefinition<TSnapshot extends JsonValue> = {
  capture: EventCaptureFunction<TSnapshot>;
  emit: (
    params: { payload: JsonValue; token?: string } & JsonObject,
  ) => Promise<void>;
  received: () => Array<
    Pick<WorkflowEvent, 'id' | 'sequence' | 'timestamp' | 'payload'>
  >;
};

export type EventsMap<TSnapshot extends JsonValue = JsonValue> = {
  [eventName: string]: EventDefinition<TSnapshot>;
};

export type WorkflowEventsConfig<TSnapshot extends JsonValue = JsonValue> = {
  [eventName: string]: EventCaptureFunction<TSnapshot>;
};

/**
 * Runtime context available to stage functions
 */
export type RuntimeContext<_TSnapshot extends JsonValue> = {
  instanceId: WorkflowInstance<JsonValue>['id'];
  stageExecutionId: WorkflowStageExecutionId;
  events: Readonly<
    Record<
      string,
      {
        received: () => Array<
          Pick<WorkflowEvent, 'id' | 'sequence' | 'timestamp' | 'payload'>
        >;
      }
    >
  >;
  /**
   * Starts (or returns the existing) instance of an installed workflow in this
   * cell. With `notify`, this instance receives that event when the child
   * reaches a terminal status. Idempotent on `instanceId`; an existing
   * instance of another version of the same workflow is returned as stored.
   */
  startWorkflow: (
    child: WorkflowChildStart,
  ) => Promise<Result<WorkflowInstance<JsonValue>, WorkflowValidationError>>;
  /**
   * Cancels an instance in this cell (for example a child left behind by a
   * version change). Its retention falls back to this workflow's policy.
   */
  cancelWorkflow: (
    instanceId: WorkflowInstance<JsonValue>['id'],
    reason: string,
  ) => Promise<boolean>;
  /** Whether this cell can still run instances of that workflow version. */
  isWorkflowInstalled: (
    workflowName: WorkflowInstance<JsonValue>['workflowName'],
    workflowVersion: WorkflowInstance<JsonValue>['version'],
  ) => boolean;
};

export type WorkflowChildStart = {
  workflowName: WorkflowInstance<JsonValue>['workflowName'];
  workflowVersion: WorkflowInstance<JsonValue>['version'];
  input: JsonValue;
  instanceId: WorkflowInstance<JsonValue>['id'];
  notify?: { eventName: string; token: WorkflowEventToken };
};

export type WorkflowKind = 'stage' | 'function';

export type StepRunOptions<TResult extends JsonValue = JsonValue> = {
  name: string;
  resource?: string;
  maxActive?: number;
} & (
  { replay?: 'safe' } | { replay: 'never'; interruptedResult: NoInfer<TResult> }
);

export type StepWaitResult = {
  timedOut: boolean;
  token?: string;
  payload?: JsonValue;
  /**
   * `waitForAll` only: every awaited token's payload, as received. Replies
   * arriving one by one keep the instance waiting until the last; a timed-out
   * wait carries the ones that arrived before the timeout.
   */
  payloads?: Record<string, JsonValue>;
};

export type StepWaitOptions = {
  name: string;
  tokens: string[];
  timeout?: string | number;
};

export type StepApi = {
  /** The executing instance: unique per run, so usable as a run identity. */
  readonly instanceId: WorkflowInstance<JsonValue>['id'];
  fail: (failure: FailureResult) => Promise<never>;
  waitForEvent: <P extends JsonValue>(
    event: WorkflowBoundSchemaEvent<P>,
    options: WorkflowEventWaitOptions,
  ) => Promise<WorkflowEventWaitResult<P>>;
  run: (
    options: StepRunOptions,
    fn: () => Promise<JsonValue>,
  ) => Promise<JsonValue>;
  sleep: (name: string, duration: string | number) => Promise<void>;
  waitForAny: (options: StepWaitOptions) => Promise<StepWaitResult>;
  waitForAll: (options: StepWaitOptions) => Promise<StepWaitResult>;
  emitOutput: (
    name: string,
    payload: JsonValue,
    correlation: WorkflowOutputCorrelation,
  ) => Promise<void>;
  /** Durably starts another workflow in this cell; idempotent on its instance id. */
  startWorkflow: (
    child: Omit<WorkflowChildStart, 'notify'>,
  ) => Promise<
    Result<void, WorkflowValidationError | WorkflowStartFailedError>
  >;
};

export type WorkflowDefinitionCarrier = {
  readonly kind: WorkflowKind;
  readonly name: string;
  readonly version: string;
  readonly contract: WorkflowContract;
};

export type FunctionWorkflowDefinition<C extends WorkflowContract> = {
  readonly kind: 'function';
  readonly name: C['name'];
  readonly version: C['version'];
  readonly contract: C;
  readonly start: (
    runtime: WorkflowStartPort,
    input: WorkflowInputFor<C>,
    options?: WorkflowStartOptions,
  ) => Promise<Result<WorkflowInstance<JsonValue>, WorkflowValidationError>>;
};

export type StageWorkflowContract = WorkflowContract & {
  readonly snapshot: WorkflowSchema;
  /** Opt-in for internal loops whose past stages are not an audit/replay API. */
  readonly history?: 'current-stage';
};

export type StageWorkflowDefinition<C extends StageWorkflowContract> = {
  readonly kind: 'stage';
  readonly name: C['name'];
  readonly version: C['version'];
  readonly contract: C;
  readonly start: (
    runtime: WorkflowStartPort,
    input: WorkflowInputFor<C>,
    options?: WorkflowStartOptions,
  ) => Promise<Result<WorkflowInstance<JsonValue>, WorkflowValidationError>>;
};

export type AnyStageWorkflowDefinition = CheckedStageWorkflowDefinition;
export type AnyFunctionWorkflowDefinition = CheckedFunctionWorkflowDefinition;
export type AnyWorkflowDefinition = CheckedWorkflowDefinition;
export type WorkflowInput<W extends WorkflowDefinitionCarrier> =
  WorkflowSchemaData<W['contract']['input']>;
export type WorkflowSnapshot<
  W extends StageWorkflowDefinition<StageWorkflowContract>,
> = WorkflowSchemaData<W['contract']['snapshot']>;

/**
 * Workflow instance types
 */
export type WorkflowStatus =
  'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export type WorkflowTerminalStatus = Extract<
  WorkflowStatus,
  'completed' | 'failed' | 'cancelled'
>;

export type WorkflowNonTerminalStatus = Exclude<
  WorkflowStatus,
  WorkflowTerminalStatus
>;

export type WorkflowOutputKind = WorkflowOutputInput['kind'];

export type WorkflowOutputStatus = WorkflowOutput['status'];

export type WorkflowOutputCorrelation = {
  inputName: string;
  token: string;
  metadata?: JsonValue;
};

export type WorkflowOutputInput<TPayload extends JsonValue = JsonValue> =
  | {
      kind: 'actionable';
      name: string;
      payload: TPayload;
      correlation: WorkflowOutputCorrelation;
    }
  | {
      kind: 'terminal';
      name: string;
      payload: TPayload;
      status: WorkflowTerminalStatus;
    };

export type WorkflowActionableOutputInput<
  TPayload extends JsonValue = JsonValue,
> = Extract<WorkflowOutputInput<TPayload>, { kind: 'actionable' }>;

export type WorkflowTerminalOutputInput<
  TPayload extends JsonValue = JsonValue,
> = Extract<WorkflowOutputInput<TPayload>, { kind: 'terminal' }>;

export class WorkflowTransitionConflictError extends Error {
  readonly type = 'WorkflowTransitionConflictError';

  constructor(readonly instanceId: string) {
    super(`Workflow transition CAS conflict: ${instanceId}`);
    this.name = 'WorkflowTransitionConflictError';
  }
}

export type WorkflowOutputAttemptOpen = {
  status: 'open';
  attemptId: string;
  consumerId: string;
  route: string;
  claimedAt: string;
  expiresAt: string;
  failedAt?: never;
  error?: never;
};

export type WorkflowOutputAttemptFailed = {
  status: 'failed';
  attemptId: string;
  consumerId: string;
  route: string;
  claimedAt: string;
  expiresAt: string;
  failedAt: string;
  error: JsonValue;
};

export type WorkflowOutputAttemptSucceeded = {
  status: 'succeeded';
  attemptId: string;
  consumerId: string;
  route: string;
  claimedAt: string;
  expiresAt: string;
  deliveredAt: string;
  error?: never;
};

export type WorkflowOutputAttempt =
  | WorkflowOutputAttemptOpen
  | WorkflowOutputAttemptFailed
  | WorkflowOutputAttemptSucceeded;
export type WorkflowClaimedOutputAttemptHistory = {
  readonly failed: readonly WorkflowOutputAttemptFailed[];
  readonly open: WorkflowOutputAttemptOpen;
};

export type WorkflowFailedOutputAttemptHistory = {
  readonly previous: readonly WorkflowOutputAttemptFailed[];
  readonly latest: WorkflowOutputAttemptFailed;
};

export type WorkflowDeliveredOutputAttemptHistory = {
  readonly beforeSucceeded: readonly WorkflowOutputAttemptFailed[];
  readonly succeeded: WorkflowOutputAttemptSucceeded;
  readonly afterSucceeded: readonly WorkflowOutputAttemptFailed[];
};

type WorkflowOutputBase<TPayload extends JsonValue = JsonValue> = {
  id: string;
  type: 'workflow_output';
  workflowInstanceId: string;
  workflowName: string;
  workflowVersion: string;
  sequence: number;
  name: string;
  payload: TPayload;
  created: string;
  modified: string;
};

type WorkflowOutputKindFacts<TPayload extends JsonValue = JsonValue> =
  | (Extract<WorkflowOutputInput<TPayload>, { kind: 'actionable' }> & {
      terminalStatus?: never;
    })
  | (Omit<
      Extract<WorkflowOutputInput<TPayload>, { kind: 'terminal' }>,
      'status'
    > & {
      terminalStatus: WorkflowTerminalStatus;
      correlation?: never;
    });

type WorkflowOutputPendingState = {
  status: 'pending';
  attempts: readonly [];
  consumerId?: never;
  route?: never;
  claimExpiresAt?: never;
  retryAt?: never;
  deliveredAt?: never;
  checkpoint?: never;
  checkpointRetry?: never;
};

type WorkflowOutputClaimedState = {
  status: 'claimed';
  attempts: WorkflowClaimedOutputAttemptHistory;
  consumerId: string;
  route: string;
  claimExpiresAt: string;
  retryAt?: never;
  deliveredAt?: never;
  checkpoint?: never;
  /** Retry only post-checkpoint delivery; never repeat the accepted application. */
  checkpointRetry?: {
    failures: number & tags.Type<'uint32'> & tags.Minimum<1>;
    retryAt: string & tags.Format<'date-time'>;
    error: JsonValue;
  };
};

type WorkflowOutputDeliveredState = {
  status: 'delivered';
  attempts: WorkflowDeliveredOutputAttemptHistory;
  consumerId: string;
  route: string;
  claimExpiresAt?: never;
  retryAt?: never;
  deliveredAt: string;
  checkpoint: WorkflowOutputConsumerCheckpoint;
  checkpointRetry?: never;
};

type WorkflowOutputFailedState = {
  status: 'failed';
  attempts: WorkflowFailedOutputAttemptHistory;
  consumerId: string;
  route: string;
  claimExpiresAt?: never;
  retryAt?: string;
  deliveredAt?: never;
  checkpoint?: never;
  checkpointRetry?: never;
};

type WorkflowOutputDeadLetterState = {
  status: 'dead_letter';
  attempts: WorkflowFailedOutputAttemptHistory;
  consumerId: string;
  route: string;
  claimExpiresAt?: never;
  retryAt?: never;
  deliveredAt?: never;
  checkpoint?: never;
  checkpointRetry?: never;
};

type WorkflowOutputDeliveryState =
  | WorkflowOutputPendingState
  | WorkflowOutputClaimedState
  | WorkflowOutputDeliveredState
  | WorkflowOutputFailedState
  | WorkflowOutputDeadLetterState;

export type WorkflowOutput<TPayload extends JsonValue = JsonValue> =
  WorkflowOutputBase<TPayload> &
    (
      | (Extract<WorkflowOutputKindFacts<TPayload>, { kind: 'actionable' }> &
          WorkflowOutputDeliveryState)
      | (Extract<WorkflowOutputKindFacts<TPayload>, { kind: 'terminal' }> &
          WorkflowOutputPendingState)
    );

/**
 * Terminal outputs never pass through the claim/delivery lifecycle — they
 * always carry `WorkflowOutputPendingState`. This extract is the read-side
 * shape selectors return once callers stop indexing `instance.outputs`
 * directly (`workflow-storage-rows-over-aggregate` Phase 2).
 */
export type WorkflowTerminalOutput<TPayload extends JsonValue = JsonValue> =
  Extract<WorkflowOutput<TPayload>, { kind: 'terminal' }>;

/**
 * Actionable outputs, any delivery status. Read-side counterpart to
 * `WorkflowActionableOutputInput` (construction) — see
 * `WorkflowTerminalOutput` above for why this exists.
 */
export type WorkflowActionableOutput<TPayload extends JsonValue = JsonValue> =
  Extract<WorkflowOutput<TPayload>, { kind: 'actionable' }>;

export type WorkflowPendingOutput<TPayload extends JsonValue = JsonValue> =
  Extract<WorkflowOutput<TPayload>, { status: 'pending' }>;

export type WorkflowPendingActionableOutput<
  TPayload extends JsonValue = JsonValue,
> = Extract<WorkflowPendingOutput<TPayload>, { kind: 'actionable' }>;

export type WorkflowPendingTerminalOutput<
  TPayload extends JsonValue = JsonValue,
> = Extract<WorkflowPendingOutput<TPayload>, { kind: 'terminal' }>;

export type WorkflowClaimedOutput<TPayload extends JsonValue = JsonValue> =
  Extract<WorkflowOutput<TPayload>, { status: 'claimed' }>;

export type WorkflowFailedOutput<TPayload extends JsonValue = JsonValue> =
  Extract<WorkflowOutput<TPayload>, { status: 'failed' }>;

export type WorkflowDeadLetterOutput<TPayload extends JsonValue = JsonValue> =
  Extract<WorkflowOutput<TPayload>, { status: 'dead_letter' }>;

export type WorkflowDeliveredOutput<TPayload extends JsonValue = JsonValue> =
  Extract<WorkflowOutput<TPayload>, { status: 'delivered' }>;

export type WorkflowOutputClaimCandidate<
  TPayload extends JsonValue = JsonValue,
> =
  | WorkflowPendingActionableOutput<TPayload>
  | WorkflowClaimedOutput<TPayload>
  | WorkflowFailedOutput<TPayload>;

export type WorkflowOpenOutputAttempt = Extract<
  WorkflowOutputAttempt,
  { status: 'open' }
>;

export type WorkflowTransitionEventInput = Omit<
  WorkflowEvent,
  'id' | 'type' | 'instanceId' | 'sequence'
>;

type WorkflowNonTerminalTransitionUpdates = Omit<
  WorkflowTransitionUpdates,
  'status'
> & {
  status?: WorkflowNonTerminalStatus;
};

type WorkflowTerminalTransitionUpdates<
  TStatus extends WorkflowTerminalStatus = WorkflowTerminalStatus,
> = Omit<WorkflowTransitionUpdates, 'status'> & {
  status: TStatus;
};

export type WorkflowNonTerminalTransitionCommit = {
  instanceId: string;
  updates?: WorkflowNonTerminalTransitionUpdates;
  events: WorkflowTransitionEventInput[];
  outputs?: WorkflowActionableOutputInput[];
  terminalOutput?: never;
  /**
   * Permit this commit to move a terminal instance back to a non-terminal
   * status. Only meaningful on restart commits that set `status: 'running'`.
   */
  allowRestartFromTerminal?: boolean;
  now?: string;
  expectedLockExecutionId?: string;
  consumeAdmissionId?: string;
};

export type WorkflowTerminalTransitionCommit = {
  [TStatus in WorkflowTerminalStatus]: {
    instanceId: string;
    updates: WorkflowTerminalTransitionUpdates<TStatus>;
    events: WorkflowTransitionEventInput[];
    outputs?: WorkflowActionableOutputInput[];
    terminalOutput: Omit<WorkflowTerminalOutputInput, 'status'> & {
      status: TStatus;
    };
    /** Stored on the instance; set by the runtime from the contract's retention. */
    retainUntil?: WorkflowInstance<JsonValue>['retainUntil'];
    allowRestartFromTerminal?: never;
    now?: string;
    expectedLockExecutionId?: string;
  };
}[WorkflowTerminalStatus];

export type WorkflowTransitionCommit =
  WorkflowNonTerminalTransitionCommit | WorkflowTerminalTransitionCommit;

export type WorkflowTransitionCommitResult = {
  instance: WorkflowInstance<JsonValue>;
  events: WorkflowEvent[];
  outputs: WorkflowPendingActionableOutput[];
};

export type WorkflowOutputClaimRef = {
  outputId: string;
  consumerId: string;
  attemptId: string;
};

export type WorkflowOutputClaim = {
  output: WorkflowClaimedOutput;
  ref: WorkflowOutputClaimRef;
  checkpoint: WorkflowOutputConsumerCheckpoint | null;
};

export type WorkflowOutputAfterCheckpointClaim = Omit<
  WorkflowOutputClaim,
  'output'
> & {
  output: WorkflowOutputClaim['output'] | WorkflowDeliveredOutput;
};

export type WorkflowOutputConsumerCheckpoint = WorkflowOutputClaimRef & {
  appliedAt: string;
  data?: JsonValue;
};

export type WorkflowOutputConsumerCheckpointInput = Omit<
  WorkflowOutputConsumerCheckpoint,
  'consumerId' | 'outputId' | 'attemptId'
>;

export type WorkflowOutputListPendingParams = {
  consumerId?: string;
  route?: string;
  now?: string;
  limit?: number;
  outputId?: string;
};

export type WorkflowOutputClaimParams = {
  consumerId: string;
  route: string;
  leaseMs: number;
  maxAttempts: number;
  limit?: number;
  now?: string;
  outputId?: string;
};

type WorkflowOutputDeliveryRetryIntent = {
  retryAt: string;
  deadLetter?: never;
};

type WorkflowOutputDeliveryDeadLetterIntent = {
  deadLetter: true;
  retryAt?: never;
};

export type WorkflowOutputDeliveryFailureParams = {
  ref: WorkflowOutputClaimRef;
  error: JsonValue;
  now?: string;
} & (
  WorkflowOutputDeliveryRetryIntent | WorkflowOutputDeliveryDeadLetterIntent
);

export type WorkflowOutputDeliveredParams = {
  ref: WorkflowOutputClaimRef;
  now?: string;
};

export function createWorkflowOutputId(
  workflowInstanceId: string,
  sequence: number,
): string {
  return `workflow-output:${workflowInstanceId}:${sequence}`;
}

export function createWorkflowDeliveryClaimId(
  outputId: string,
  consumerId: string,
  route: string,
  attemptNumber: number,
): string {
  return `workflow-output-claim:${encodeWorkflowIdentityComponent(outputId)}${encodeWorkflowIdentityComponent(consumerId)}${encodeWorkflowIdentityComponent(route)}${encodeWorkflowIdentityComponent(String(attemptNumber))}`;
}

export function encodeWorkflowIdentityComponent(component: string): string {
  return `${component.length}:${component}`;
}

export type WorkflowInstance<TSnapshot extends JsonValue> = {
  id: string;
  workflowName: string;
  version: string;
  status: WorkflowStatus;
  definitionKind?: WorkflowKind;
  currentStage: string;
  snapshot: Snapshot<TSnapshot>;
  input?: JsonValue;
  eventTokens: WorkflowEventToken[];
  waitMode?: 'any' | 'all';
  waitingStepKey?: string;
  waitTimeoutAt?: string;
  timeoutJobId?: string;
  /**
   * Row-shape additions for `workflow-storage-rows-over-aggregate` Phase 1:
   * columns are provisioned; nothing reads or writes them yet. They exist for
   * `workflow-authoritative-state-and-outbox`, which owns their scan and claim
   * semantics — `timeoutJobId` above is retained until that goal lands the
   * due/claim protocol replacing it.
   *
   * Typed precisely even though unwritten. These are decoded by
   * `createValidateEquals`, so the tags below are runtime enforcement at the
   * persistence boundary, not decoration — and provisioning a column is no
   * excuse for handing the next goal `string` where an instant is meant.
   */
  dueAt?: string & tags.Format<'date-time'>;
  claimHolderId?: WorkflowExecutionId;
  /** Monotonic fence; a stale holder must not overwrite a newer claim. */
  claimEpoch?: number & tags.Type<'uint32'>;
  claimExpiresAt?: string & tags.Format<'date-time'>;
  attemptCount?: number & tags.Type<'uint32'>;
  waitTimeoutNext?: string; // Stage to transition to when waitFor timeout fires
  contextData?: Record<string, JsonValue>;
  /**
   * Set when another instance in the same cell started this one and asked to
   * hear about its terminal state. The runtime emits `eventName`/`token` to
   * the parent once this instance completes, fails or is cancelled.
   */
  parent?: WorkflowParentLink;
  /**
   * When a terminal instance whose contract declares a retention policy may be
   * removed with its history. Absent while the instance runs, and for
   * instances without a policy (those are retained indefinitely).
   */
  retainUntil?: string & tags.Format<'date-time'>;
  /**
   * Authoritative event-sequence cursor
   * (`workflow-storage-rows-over-aggregate` Phase 3): the next event's
   * `sequence`/id suffix. Event ids no longer derive from `events.length`
   * — there is no `events` array left to measure.
   */
  nextEventSequence: number;
  nextOutputSequence: number;
  /**
   * Terminal-restart / lives-counting invariant cursors
   * (`workflow-storage-rows-over-aggregate` Phase 3). `priorLives` counts
   * completed prior lives (restarts from a terminal status, each of which
   * appends a fresh `started` event); `terminalOutputCount` counts terminal
   * outputs committed so far. `assertAggregateInvariants` checks these two
   * bounded fields on every `commitTransition` — never a query or a decode
   * of event/output history.
   */
  priorLives: number;
  terminalOutputCount: number;
  created: string;
  modified: string;
  lock?: {
    executionId: WorkflowExecutionId;
    leaseExpiresAt: string;
  };
};

export type WorkflowParentLink = {
  instanceId: WorkflowInstance<JsonValue>['id'];
  workflowName: WorkflowInstance<JsonValue>['workflowName'];
  workflowVersion: WorkflowInstance<JsonValue>['version'];
  eventName: string;
  token: WorkflowEventToken;
};

export type WorkflowInitialInstance<TSnapshot extends JsonValue> = Omit<
  WorkflowInstance<TSnapshot>,
  | 'status'
  | 'nextOutputSequence'
  | 'nextEventSequence'
  | 'priorLives'
  | 'terminalOutputCount'
  | 'lock'
> & {
  status: 'running';
  nextOutputSequence?: never;
  nextEventSequence?: never;
  priorLives?: never;
  terminalOutputCount?: never;
};

export type WorkflowTransitionUpdates = Partial<
  Pick<
    WorkflowInstance<JsonValue>,
    | 'status'
    | 'currentStage'
    | 'snapshot'
    | 'input'
    | 'eventTokens'
    | 'waitMode'
    | 'waitingStepKey'
    | 'waitTimeoutAt'
    | 'timeoutJobId'
    | 'waitTimeoutNext'
    | 'contextData'
    | 'lock'
    | 'definitionKind'
    | 'retainUntil'
  >
>;

export type WorkflowEventType =
  | 'started'
  | 'stage_completed'
  | 'sleep_scheduled'
  | 'event_received'
  | 'completed'
  | 'failed'
  | 'function_step_started'
  | 'function_step_completed'
  | 'function_sleep_scheduled'
  | 'function_sleep_completed'
  | 'function_waiting'
  | 'function_wait_resolved'
  | 'event_admitted'
  | 'function_admission_resolved'
  | 'event_admission_rejected'
  /** A stage failure that asked for `retry`: the stage runs again later. */
  | 'failure_retry_scheduled';

export type WorkflowEvent = {
  id: string;
  type: 'workflow_event';
  instanceId: string;
  eventType: WorkflowEventType;
  stageName?: string;
  payload: JsonValue;
  timestamp: string;
  /**
   * Authoritative replay-order cursor within the instance — backed by a
   * numeric generated DAL column
   * (`workflow-storage-rows-over-aggregate` Phase 3: assigned from the
   * instance row's `nextEventSequence` cursor at commit time, never
   * supplied by the caller — see `WorkflowTransitionEventInput`, which
   * omits it).
   */
  sequence: number;
};
/**
 * Storage interface
 */
export type WorkflowStorage = {
  getPendingAdmission: (
    instanceId: WorkflowInstance<JsonValue>['id'],
    eventName: string,
    token: WorkflowEventToken,
  ) => Promise<WorkflowPendingAdmission | null>;
  getInstance: (
    instanceId: string,
  ) => Promise<WorkflowInstance<JsonValue> | null>;
  /**
   * Persists the instance row and, in the SAME transaction, any events its
   * creation produces. Callers that have a creation event MUST pass it here
   * rather than following up with `commitTransition`: the two-call form has a
   * crash window that can leave a running instance with no creation event.
   */
  saveInstance: (
    instance: WorkflowInitialInstance<JsonValue>,
    initialEvents?: readonly WorkflowTransitionEventInput[],
  ) => Promise<WorkflowInstance<JsonValue>>;
  commitTransition: (
    commit: WorkflowTransitionCommit,
  ) => Promise<WorkflowTransitionCommitResult>;
  lockInstance: (
    instanceId: string,
    executionId: WorkflowExecutionId,
    leaseDurationMs: number,
  ) => Promise<WorkflowInstance<JsonValue> | null>;
  heartbeatLock: (
    instanceId: string,
    executionId: WorkflowExecutionId,
    leaseDurationMs: number,
  ) => Promise<boolean>;
  unlockInstance: (
    instanceId: string,
    executionId: WorkflowExecutionId,
  ) => Promise<void>;

  getEvents: (
    instanceId: string,
    eventType?: WorkflowEventType,
  ) => Promise<WorkflowEvent[]>;
  /**
   * The current run's history: its `started` event and every event after it.
   * A restarted instance keeps one id across runs; replay reads only its own.
   */
  getRunEvents: (instanceId: string) => Promise<WorkflowEvent[]>;
  getStageEvents: (
    instanceId: string,
  ) => Promise<{ entry: WorkflowEvent; received: WorkflowEvent[] } | undefined>;
  retireStageHistory: (
    instanceId: string,
    entry: WorkflowEvent,
    limit: number,
  ) => Promise<void>;
  /**
   * Removes a terminal instance's undelivered actionable outputs (pending,
   * claimed or failed) and their checkpoints. Only for outputs no installed
   * definition can deliver, such as those of a retired workflow version.
   */
  discardUnsettledOutputs: (
    instanceId: WorkflowInstance<JsonValue>['id'],
  ) => Promise<number>;
  /**
   * Gives a terminal instance that has none (terminal before retention
   * existed) a `retainUntil`. False when it is live, absent or already set.
   */
  retainTerminalInstance: (
    instanceId: WorkflowInstance<JsonValue>['id'],
    retainUntil: NonNullable<WorkflowInstance<JsonValue>['retainUntil']>,
  ) => Promise<boolean>;

  /**
   * Row-backed queries scoped to `instance.id`
   * (`workflow-storage-rows-over-aggregate` Phase 3). No longer pure: each call
   * queries the event/output rows.
   *
   * Guaranteed: filtered to this instance's own rows, never partition-wide.
   * NOT guaranteed: selectivity within the instance — these read the
   * instance's full event or output row set and filter client-side. An earlier
   * revision claimed "never a full-history decode"; that was false.
   */
  selectInstanceEvents: (
    instance: WorkflowInstance<JsonValue>,
    eventType?: WorkflowEventType,
  ) => Promise<WorkflowEvent[]>;
  /**
   * Receipts this instance holds for one correlation token. Backed by an
   * indexed `token` column on the event row, so event dedupe on the dispatch
   * path costs one lookup rather than a decode of the instance's full history.
   */
  selectReceivedEventsByToken: (
    instance: WorkflowInstance<JsonValue>,
    token: WorkflowEventToken,
  ) => Promise<WorkflowEvent[]>;
  selectPendingActionableOutputs: (
    instance: WorkflowInstance<JsonValue>,
  ) => Promise<WorkflowPendingActionableOutput[]>;
  iterateOutputsForInstance: (
    instanceId: WorkflowOutput['workflowInstanceId'],
    selection?: {
      status?: WorkflowOutput['status'];
      afterSequence?: WorkflowOutput['sequence'];
    },
  ) => AsyncIterable<WorkflowOutput>;
  selectTerminalOutputsBySequence: (
    instance: WorkflowInstance<JsonValue>,
    params?: { afterSequence?: number },
  ) => Promise<WorkflowTerminalOutput[]>;
  selectFirstTerminalOutputAfterSequence: (
    instance: WorkflowInstance<JsonValue>,
    afterSequence: number,
  ) => Promise<WorkflowTerminalOutput | undefined>;
  selectActionableOutputsAfterSequence: (
    instance: WorkflowInstance<JsonValue>,
    afterSequence: number,
  ) => Promise<WorkflowActionableOutput[]>;
  selectOutputById: (
    instance: WorkflowInstance<JsonValue>,
    outputId: WorkflowOutput['id'],
  ) => Promise<WorkflowOutput | undefined>;

  listPendingOutputs: (
    params?: WorkflowOutputListPendingParams,
  ) => Promise<WorkflowOutputClaimCandidate[]>;
  claimOutput: (
    params: WorkflowOutputClaimParams,
  ) => Promise<WorkflowOutputClaim[]>;
  recordConsumerCheckpoint: (params: {
    ref: WorkflowOutputClaimRef;
    checkpoint: WorkflowOutputConsumerCheckpointInput;
    now?: string;
  }) => Promise<WorkflowOutputConsumerCheckpoint>;
  recordOutputDeliveryFailure: (
    params: WorkflowOutputDeliveryFailureParams,
  ) => Promise<
    | WorkflowFailedOutput
    | WorkflowDeadLetterOutput
    | WorkflowDeliveredOutput
    | null
  >;
  recordOutputCheckpointFailure: (params: {
    ref: WorkflowOutputClaimRef;
    error: JsonValue;
    maxAttempts: number;
    retryAt: string;
    now?: string;
  }) => Promise<WorkflowClaimedOutput | WorkflowDeadLetterOutput | null>;
  markOutputDelivered: (
    params: WorkflowOutputDeliveredParams,
  ) => Promise<WorkflowDeliveredOutput | null>;
  getOutput: (outputId: string) => Promise<WorkflowOutput | null>;
  getConsumerCheckpoint: (
    consumerId: string,
    outputId: string,
  ) => Promise<WorkflowOutputConsumerCheckpoint | null>;

  findInstancesByToken: (
    token: string,
  ) => Promise<WorkflowInstance<JsonValue>[]>;
  listWaitingInstancesWithTimeout: (selection?: {
    workflowName?: string;
    limit?: number;
    after?: { waitTimeoutAt: string; id: WorkflowInstance<JsonValue>['id'] };
  }) => Promise<WorkflowInstance<JsonValue>[]>;
  listRunningInstances: (selection?: {
    workflowName?: string;
    limit?: number;
    afterId?: WorkflowInstance<JsonValue>['id'];
  }) => Promise<WorkflowInstance<JsonValue>[]>;
};
