import typia from 'typia/lib/module';
import type { WorkflowEventLogicalIdentity } from './type-workflow-service';

export const validateWorkflowEventLogicalIdentity =
  typia.createValidate<WorkflowEventLogicalIdentity>();
