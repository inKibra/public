import typia from 'typia/lib/module';
import { defineWorkflowSchema } from './type-workflow-contract';
import type {
  ScheduledRun,
  WorkflowChildSettled,
  WorkflowScheduleCompletion,
  WorkflowScheduleConfig,
  WorkflowScheduleEnsureResult,
  WorkflowScheduleFailurePolicy,
  WorkflowScheduleInput,
  WorkflowScheduleNudge,
  WorkflowScheduleOverrides,
  WorkflowScheduleSnapshot,
} from './type-workflow-schedule';

export const workflowScheduleInputSchema =
  defineWorkflowSchema<WorkflowScheduleInput>();
export const workflowScheduleSnapshotSchema =
  defineWorkflowSchema<WorkflowScheduleSnapshot>();
export const workflowScheduleCompletionSchema =
  defineWorkflowSchema<WorkflowScheduleCompletion>();
export const workflowScheduleNudgeSchema =
  defineWorkflowSchema<WorkflowScheduleNudge>();
export const workflowChildSettledSchema =
  defineWorkflowSchema<WorkflowChildSettled>();
/** Any scheduled run, whatever its detail: what the scheduler reads. */
export const validateScheduledRun = typia.createValidate<ScheduledRun>();
export const validateWorkflowScheduleConfig =
  typia.createValidate<WorkflowScheduleConfig>();
export const validateWorkflowScheduleOverrides =
  typia.createValidate<WorkflowScheduleOverrides>();
export const validateWorkflowScheduleEnsureResult =
  typia.createValidate<WorkflowScheduleEnsureResult>();
/** A declared `onFailure`: its counts and multiplier are runtime numbers. */
export const validateWorkflowScheduleFailurePolicy =
  typia.createValidate<WorkflowScheduleFailurePolicy>();
