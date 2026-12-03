import typia from 'typia/lib/module';
import type {
  WorkflowWireCancelRequest,
  WorkflowWireEnsureSchedulesRequest,
  WorkflowWireGetInstanceRequest,
  WorkflowWireNudgeScheduleRequest,
  WorkflowWireRequests,
  WorkflowWireResponses,
  WorkflowWireStartRequest,
} from './type-workflow-cell';

export const validateWorkflowWireStartRequest =
  typia.createValidate<WorkflowWireStartRequest>();
export const validateWorkflowWireEmitEventToInstanceRequest =
  typia.createValidate<WorkflowWireRequests['emitEventToInstance']>();
export const validateWorkflowWireGetInstanceRequest =
  typia.createValidate<WorkflowWireGetInstanceRequest>();
export const validateWorkflowWireCancelRequest =
  typia.createValidate<WorkflowWireCancelRequest>();
export const validateWorkflowWireStartResponse =
  typia.createValidate<WorkflowWireResponses['start']>();
export const validateWorkflowWireEmitEventToInstanceResponse =
  typia.createValidate<WorkflowWireResponses['emitEventToInstance']>();
export const validateWorkflowWireGetInstanceResponse =
  typia.createValidate<WorkflowWireResponses['getInstance']>();
export const validateWorkflowWireCancelResponse =
  typia.createValidate<WorkflowWireResponses['cancel']>();
export const validateWorkflowWireAdmissionRequest =
  typia.createValidate<WorkflowWireRequests['acceptEvent']>();
export const validateWorkflowWireAdmissionResponse =
  typia.createValidate<WorkflowWireResponses['acceptEvent']>();
export const validateWorkflowWireEnsureSchedulesRequest =
  typia.createValidate<WorkflowWireEnsureSchedulesRequest>();
export const validateWorkflowWireEnsureSchedulesResponse =
  typia.createValidate<WorkflowWireResponses['ensureSchedules']>();
export const validateWorkflowWireNudgeScheduleRequest =
  typia.createValidate<WorkflowWireNudgeScheduleRequest>();
export const validateWorkflowWireNudgeScheduleResponse =
  typia.createValidate<WorkflowWireResponses['nudgeSchedule']>();
