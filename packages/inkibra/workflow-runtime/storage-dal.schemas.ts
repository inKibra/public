// eslint-disable-next-line no-restricted-imports -- typia validators must be authored in schema files.
import typia from 'typia';
import type { WorkflowAdmissionDocument } from './type-workflow-admission-storage';
import type {
  WorkflowEvent,
  WorkflowInstance,
  WorkflowOutput,
  WorkflowOutputConsumerCheckpoint,
} from '@inkibra/workflow-api/type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';

export const validateWorkflowInstance =
  typia.createValidateEquals<WorkflowInstance<JsonValue>>();

export const validateWorkflowEvent =
  typia.createValidateEquals<WorkflowEvent>();

export const validateWorkflowOutput =
  typia.createValidateEquals<WorkflowOutput>();

export const validateWorkflowOutputConsumerCheckpoint =
  typia.createValidateEquals<WorkflowOutputConsumerCheckpoint>();

export const validateWorkflowAdmissionDocument =
  typia.createValidate<WorkflowAdmissionDocument>();
