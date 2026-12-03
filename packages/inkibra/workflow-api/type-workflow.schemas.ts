import typia from 'typia/lib/module';
import type { WorkflowDeadline } from './type-workflow';

export const validateWorkflowDeadline =
  typia.createValidate<WorkflowDeadline>();
export const validateWorkflowNeverCompletion = typia.createValidate<never>();
