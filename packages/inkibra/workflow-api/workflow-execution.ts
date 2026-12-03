import type { CellAddress, CellAddressError } from '@inkibra/cell';
import type {
  RuntimeContext,
  StageResult,
  StepApi,
  WorkflowInstance,
} from './type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';
import type {
  WorkflowContract,
  WorkflowSchema,
  WorkflowValidationError,
} from './type-workflow-contract';
import type { WorkflowStartOptions } from './type-workflow-service';
import type { Result } from 'neverthrow';

/** Host-only engine port. Business starts are minted on selected definitions. */
export const workflowRuntimeStart: unique symbol = Symbol(
  'workflow-runtime-start',
);
export type WorkflowStartPort = {
  [workflowRuntimeStart]: (
    workflow: CheckedWorkflowDefinition,
    input: JsonValue,
    options?: WorkflowStartOptions,
  ) => Promise<Result<WorkflowInstance<JsonValue>, WorkflowValidationError>>;
};
export type CheckedWorkflowBase = {
  readonly name: string;
  readonly version: string;
  readonly contract: WorkflowContract;
  readonly start: (
    runtime: WorkflowStartPort,
    input: unknown,
    options?: WorkflowStartOptions,
  ) => Promise<Result<WorkflowInstance<JsonValue>, WorkflowValidationError>>;
  readonly validateAdmissionPlacement?: (
    input: JsonValue,
    address: CellAddress,
  ) => Result<boolean, CellAddressError>;
};
export type CheckedFunctionWorkflowDefinition = CheckedWorkflowBase & {
  readonly kind: 'function';
  /** The cell an instance with this input belongs to, when declared. */
  readonly placement?: (
    input: JsonValue,
  ) => Result<CellAddress, WorkflowValidationError | CellAddressError>;
  readonly execute: (
    input: unknown,
    step: StepApi,
  ) => Promise<Result<JsonValue, WorkflowValidationError>>;
};
export type CheckedStageWorkflowDefinition = CheckedWorkflowBase & {
  readonly kind: 'stage';
  readonly history?: 'current-stage';
  readonly snapshot: WorkflowSchema;
  readonly initialize: (
    input: unknown,
  ) => Result<JsonValue, WorkflowValidationError>;
  readonly stages: Readonly<
    Record<
      string,
      {
        execute: (
          snapshot: unknown,
          context: RuntimeContext<JsonValue>,
        ) => Promise<Result<StageResult<JsonValue>, WorkflowValidationError>>;
      }
    >
  >;
};
export type CheckedWorkflowDefinition =
  CheckedFunctionWorkflowDefinition | CheckedStageWorkflowDefinition;
