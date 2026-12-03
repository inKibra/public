import type { ModelBase } from '@inkibra/dal-connection';
import type {
  WorkflowAdmissionTimestamp,
  WorkflowEventAdmission,
  WorkflowRetentionPolicy,
  WorkflowWireAdmissionRequest,
} from '@inkibra/workflow-api';

export type WorkflowAdmissionDocument = Pick<
  ModelBase,
  'id' | 'version' | 'created' | 'modified'
> & {
  type: 'WORKFLOW_ADMISSION';
  instanceId: WorkflowWireAdmissionRequest['instanceId'];
  workflowName: WorkflowWireAdmissionRequest['workflowName'];
  workflowVersion: WorkflowWireAdmissionRequest['workflowVersion'];
  eventName: WorkflowWireAdmissionRequest['eventName'];
  eventId: WorkflowWireAdmissionRequest['eventId'];
  token: WorkflowWireAdmissionRequest['token'];
  payload: WorkflowWireAdmissionRequest['payload'];
  ifMissing: WorkflowWireAdmissionRequest['ifMissing'];
  createdInstance: WorkflowEventAdmission['created'];
  arrivalSequence: number;
  status: 'pending' | 'consumed' | 'rejected';
  resolvedStep?: string;
  expiresAt: WorkflowAdmissionTimestamp;
  receiptUntil: WorkflowAdmissionTimestamp;
  cleanupAt: WorkflowAdmissionTimestamp;
  retention: WorkflowRetentionPolicy;
};
