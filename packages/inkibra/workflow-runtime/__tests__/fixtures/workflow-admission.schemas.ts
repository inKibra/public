import { defineWorkflowSchema } from '@inkibra/workflow-api';

export type WorkflowAdmissionInput = { initial: boolean };
export type WorkflowAdmissionCompletion = { ok: boolean };

export const workflowAdmissionInputSchema =
  defineWorkflowSchema<WorkflowAdmissionInput>();
export const workflowAdmissionCompletionSchema =
  defineWorkflowSchema<WorkflowAdmissionCompletion>();
