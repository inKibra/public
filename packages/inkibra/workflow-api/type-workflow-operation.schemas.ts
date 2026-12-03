import typia from 'typia/lib/module';
import type { WorkflowOperationInvocation } from './type-workflow-operation';

export const validateWorkflowOperationInvocation =
  typia.createValidate<WorkflowOperationInvocation>();
