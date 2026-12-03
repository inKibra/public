import typia from 'typia/lib/module';
import type { WorkflowAdmissionResolution } from './type-workflow-admission';
export const validateWorkflowAdmissionResolution =
  typia.createValidate<WorkflowAdmissionResolution>();
