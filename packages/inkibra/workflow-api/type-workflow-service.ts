import type { WorkflowRetentionPolicy } from './type-workflow-admission';
import type { WorkflowOperationError } from './type-workflow-operation';
import type {
  WorkflowDefinitionCarrier,
  WorkflowInstance,
  WorkflowOutputAfterCheckpointClaim,
  WorkflowOutputClaim,
  WorkflowActionableOutput,
  WorkflowOutputClaimRef,
  WorkflowOutputConsumerCheckpoint,
  WorkflowOutputConsumerCheckpointInput,
  WorkflowTransitionCommit,
} from './type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';
import type { WorkflowStartPort } from './workflow-execution';
import type { Result } from 'neverthrow';
import type { WorkflowValidationError } from './type-workflow-contract';
import type { WorkflowCellRuntimeError } from './type-workflow-cell';

export type WorkflowOutputApplicationError =
  WorkflowValidationError | WorkflowCellRuntimeError | WorkflowOperationError;

export type ConcurrencyScope = {
  kind: 'workflow' | 'resource';
  key: string;
  maxActive: number;
};

export type ConcurrencyLease = {
  release: () => Promise<void>;
  heartbeat: () => Promise<void>;
  scopes: ConcurrencyScope[];
};

export type WorkflowConcurrencyManager = {
  acquire: (
    scopes: ConcurrencyScope[],
    leaseMs: number,
  ) => Promise<ConcurrencyLease | null>;
};

export type WorkflowJobState =
  | 'active'
  | 'completed'
  | 'delayed'
  | 'failed'
  | 'paused'
  | 'prioritized'
  | 'unknown'
  | 'waiting'
  | 'waiting-children';

export type ScheduleExecutionOptions = {
  jobId?: string;
};

export type JobQueue = {
  scheduleExecution: (
    instanceId: string,
    workflowName: string,
    workflowVersion: string,
    delayMs?: number,
    options?: ScheduleExecutionOptions,
  ) => Promise<string>;
  promoteJob: (jobId: string) => Promise<boolean>;
  removeJob: (jobId: string) => Promise<boolean>;
  removeExecutionJobs: (instanceId: string) => Promise<number>;
  scheduleOutputDelivery: (
    ref: WorkflowOutputClaimRef,
    delayMs?: number,
  ) => Promise<string>;
  scheduleOutputReconciliation: (delayMs?: number) => Promise<string>;
  getJobState: (jobId: string) => Promise<WorkflowJobState | null>;
};

export type ConcurrencyLimitConfig = {
  maxActive: number;
};

export type WorkflowRuntimeConcurrencyOptions = {
  manager: WorkflowConcurrencyManager;
  leaseMs?: number;
  retryDelayMs?: number;
  workflows?: Record<string, number | ConcurrencyLimitConfig>;
  resources?: Record<string, number | ConcurrencyLimitConfig>;
};

export type WorkflowOutputConsumer = {
  consumerId: string;
  route: string;
  leaseMs: number;
  maxAttempts: number;
  retryDelayMs: number;
  acceptsOutput?: (output: WorkflowActionableOutput) => boolean;
} & (
  | {
      application: 'external';
      apply: (
        claim: WorkflowOutputClaim,
      ) => Promise<
        Result<
          WorkflowOutputConsumerCheckpointInput,
          WorkflowOutputApplicationError
        >
      >;
    }
  | {
      application: 'local-transaction';
      applyAndCheckpoint: (
        claim: WorkflowOutputClaim,
      ) => Promise<
        Result<WorkflowOutputConsumerCheckpoint, WorkflowOutputApplicationError>
      >;
    }
) & {
    afterCheckpoint?: (
      claim: WorkflowOutputAfterCheckpointClaim,
      checkpoint: WorkflowOutputConsumerCheckpoint,
    ) => Promise<Result<void, WorkflowOutputApplicationError>>;
  };

export type ExternalWorkflowOutputConsumer = Extract<
  WorkflowOutputConsumer,
  { application: 'external' }
>;

export type TransactionalWorkflowOutputConsumer = Extract<
  WorkflowOutputConsumer,
  { application: 'local-transaction' }
>;

export type WorkflowOutputConsumerRegistry = {
  readonly application: 'registry';
  readonly consumers: readonly WorkflowOutputConsumer[];
};
export function combineWorkflowOutputConsumers(
  consumers: readonly WorkflowOutputConsumer[],
): WorkflowOutputConsumerRegistry {
  return { application: 'registry', consumers };
}

export type WorkflowRuntimeOptions = {
  concurrency?: WorkflowRuntimeConcurrencyOptions;
  lockLeaseMs?: number;
  lockContentionRetryMinIntervalMs?: number;
  outputConsumer?: WorkflowOutputConsumer | WorkflowOutputConsumerRegistry;
  onTerminalInstance?: (
    instance: WorkflowInstance<JsonValue>,
  ) => Promise<Result<void, WorkflowOutputApplicationError>>;
  afterTransitionCommitted?: (
    instanceId: WorkflowTransitionCommit['instanceId'],
  ) => void | Promise<void>;
  afterExecutionReleased?: (
    instanceId: WorkflowTransitionCommit['instanceId'],
  ) => Promise<Result<void, WorkflowOutputApplicationError>>;
};

export type WorkflowEventDispatchResult = {
  matchedInstances: number;
  resumedInstances: number;
  promotedInstances: number;
  scheduledInstances: number;
  failedInstances: number;
};

export type WorkflowEventLogicalIdentity = {
  workflowName: string;
  workflowVersion: string;
  eventName: string;
  token: string;
  payload: JsonValue;
};

export type WorkflowExactInstanceEventDispatchParams =
  WorkflowEventLogicalIdentity & {
    instanceId: string;
  };

export type WorkflowExactInstanceEventDispatchResult =
  | {
      status: 'delivered';
      instanceId: string;
      dispatch: WorkflowEventDispatchResult;
    }
  | {
      status: 'observed-equivalent';
      instanceId: string;
      identity: WorkflowEventLogicalIdentity;
    }
  | {
      /** The exact workflow identity was cancelled; this reply has no recipient. */
      status: 'cancelled';
      instanceId: string;
    }
  | {
      status: 'not-waiting';
      instanceId: string;
    }
  | {
      status: 'instance-not-found';
      instanceId: string;
    }
  | {
      status: 'identity-conflict';
      instanceId: string;
      expected: WorkflowEventLogicalIdentity;
      observed: WorkflowEventLogicalIdentity;
    };

export type WorkflowExecutionEnsureResult =
  | {
      status: 'scheduled';
      instanceId: string;
      instanceStatus: WorkflowInstance<JsonValue>['status'];
      jobId: string;
    }
  | {
      status: 'promoted';
      instanceId: string;
      instanceStatus: WorkflowInstance<JsonValue>['status'];
      jobId: string;
    }
  | {
      status: 'skipped';
      instanceId: string;
      instanceStatus?: WorkflowInstance<JsonValue>['status'];
      reason:
        'instance_not_found' | 'workflow_name_mismatch' | 'terminal_status';
    };

export type WorkflowWaitReconciliationResult = {
  checkedInstances: number;
  scheduledInstances: number;
  skippedInstances: number;
  failedInstances: number;
};

export type WorkflowRunningReconciliationResult = {
  checkedInstances: number;
  scheduledInstances: number;
  skippedInstances: number;
  failedInstances: number;
};

export type WorkflowOutputReconciliationParams = {
  now?: string;
  limit?: number;
};

export type WorkflowOutputReconciliationResult = {
  pendingOutputs: number;
  scheduledOutputs: number;
};

export type WorkflowStartOptions =
  | {
      instanceId?: string;
      restartTerminal?: false;
    }
  | {
      instanceId: string;
      restartTerminal: true;
    };

export type WorkflowRuntime = WorkflowStartPort & {
  executeWorkflowStage: (
    workflow: WorkflowDefinitionCarrier,
    instanceId: string,
  ) => Promise<Result<void, WorkflowOutputApplicationError>>;
  emitEvent: (params: {
    workflowName: string;
    eventName: string;
    token: string;
    payload: JsonValue;
  }) => Promise<Result<void, WorkflowValidationError>>;
  emitEventAndReport?: (params: {
    workflowName: string;
    eventName: string;
    token: string;
    payload: JsonValue;
  }) => Promise<Result<WorkflowEventDispatchResult, WorkflowValidationError>>;
  emitEventToInstanceAndReport: (
    params: WorkflowExactInstanceEventDispatchParams,
  ) => Promise<
    Result<WorkflowExactInstanceEventDispatchResult, WorkflowValidationError>
  >;
  ensureWorkflowExecution?: (params: {
    instanceId: string;
    workflowName: string;
    workflowVersion?: string;
  }) => Promise<WorkflowExecutionEnsureResult>;
  reconcileWaitingExecutions?: (params?: {
    workflowName?: string;
    now?: Date;
  }) => Promise<WorkflowWaitReconciliationResult>;
  reconcileWorkflowOutputs: (
    params?: WorkflowOutputReconciliationParams,
  ) => Promise<WorkflowOutputReconciliationResult>;
  reconcileRunningExecutions: (params?: {
    workflowName?: string;
  }) => Promise<WorkflowRunningReconciliationResult>;
  deliverWorkflowOutput: (
    ref: WorkflowOutputClaimRef,
  ) => Promise<Result<void, WorkflowOutputApplicationError>>;
  listWorkflowInstancesByToken?: (params: {
    workflowName: string;
    token: string;
    statuses?: WorkflowInstance<JsonValue>['status'][];
  }) => Promise<WorkflowInstance<JsonValue>[]>;
  cancelWorkflowInstance?: (params: {
    instanceId: string;
    reason?: string;
    /** Cancel only the run last observed at this `modified`. */
    expectedModified?: string;
    /**
     * Retention for an instance whose own definition is no longer installed
     * (a retired workflow); installed contracts supply their own.
     */
    retention?: WorkflowRetentionPolicy;
  }) => Promise<boolean>;
  /**
   * Cancels a live instance (as `cancelWorkflowInstance`), or gives a
   * terminal one without a retention deadline its `retainUntil`.
   */
  retireWorkflowInstance?: (params: {
    instanceId: string;
    reason?: string;
    /** Retire only the run last observed at this `modified`. */
    expectedModified?: string;
    retention?: WorkflowRetentionPolicy;
  }) => Promise<WorkflowRetirement>;
  getWorkflowInstance?: (
    instanceId: string,
  ) => Promise<
    Result<WorkflowInstance<JsonValue> | null, WorkflowValidationError>
  >;
};

export type WorkflowRetirement = 'cancelled' | 'retained' | 'unchanged';

export type CompleteWorkflowRuntime = Required<WorkflowRuntime>;

type WorkflowRuntimeIrreversibleMember = keyof Pick<
  CompleteWorkflowRuntime,
  | 'deliverWorkflowOutput'
  | 'reconcileWorkflowOutputs'
  | 'reconcileWaitingExecutions'
  | 'reconcileRunningExecutions'
>;

export type JoinedWorkflowRuntime = Pick<
  CompleteWorkflowRuntime,
  Exclude<keyof CompleteWorkflowRuntime, WorkflowRuntimeIrreversibleMember>
>;
