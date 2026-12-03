import type { WorkflowAdmissionDocument } from './type-workflow-admission-storage';
import { defineCollectionSchema, Index } from '@inkibra/dal-connection';
import type {
  WorkflowCheckpointDocumentWire,
  WorkflowEventDocumentWire,
  WorkflowInstanceDocumentWire,
  WorkflowOutputDocumentWire,
} from './storage-dal.types';

export type {
  WorkflowCheckpointDocumentWire,
  WorkflowEventDocumentWire,
  WorkflowInstanceDocumentWire,
  WorkflowOutputDocumentWire,
} from './storage-dal.types';

export const WORKFLOW_COLLECTION = 'workflow_runtime';
export const WORKFLOW_INSTANCE_TYPE: WorkflowInstanceDocumentWire['type'] =
  'WORKFLOW_INSTANCE';
export const WORKFLOW_EVENT_TYPE: WorkflowEventDocumentWire['type'] =
  'WORKFLOW_EVENT';
export const WORKFLOW_OUTPUT_TYPE: WorkflowOutputDocumentWire['type'] =
  'WORKFLOW_OUTPUT';
export const WORKFLOW_CHECKPOINT_TYPE: WorkflowCheckpointDocumentWire['type'] =
  'WORKFLOW_CONSUMER_CHECKPOINT';

/**
 * Persisted `WORKFLOW_INSTANCE` model version. Bumped for
 * `workflow-storage-rows-over-aggregate` Phase 3 — the authority flip
 * changes the document shape (no `workflow` wrapper, no `events`/
 * `outputs`). Paired with the dev-data reset: no `upgrade` block exists
 * because there is no v1 row left to convert. Single source of truth,
 * referenced by both the declared collection below and
 * `storage-dal.ts`'s `encodeInstance`.
 */
export const WORKFLOW_INSTANCE_MODEL_VERSION = 2;

/**
 * Persisted `WORKFLOW_EVENT` model version. Version 2 gained the required
 * denormalized `sequence` column under the prior dev-data reset.
 * Outputs use version 4 for indexed readiness.
 *
 * `WORKFLOW_CONSUMER_CHECKPOINT` deliberately stays at 1: its shape is
 * unchanged by this work.
 */
export const WORKFLOW_EVENT_MODEL_VERSION = 2;
export const WORKFLOW_OUTPUT_MODEL_VERSION = 4;

const admissionIndexes = {
  byInstanceStatus: Index.value({ fields: ['instanceId', 'status'] }),
  byCleanupAt: Index.value({ fields: ['cleanupAt'] }),
  byInstanceReceipt: Index.value({ fields: ['instanceId', 'receiptUntil'] }),
  byPendingTokenArrival: Index.value({
    fields: [
      'instanceId',
      'eventName',
      'token',
      'status',
      'arrivalSequence',
      'id',
    ],
  }),
};
const instanceIndexes = {
  byWorkflowNameId: Index.value({ fields: ['workflowName', 'id'] }),
  byStatusId: Index.value({ fields: ['status', 'id'] }),
  byWorkflowStatusId: Index.value({ fields: ['workflowName', 'status', 'id'] }),
  byStatusWorkflowId: Index.value({ fields: ['status', 'workflowName', 'id'] }),
  byStatusTimeoutId: Index.value({ fields: ['status', 'waitTimeoutAt', 'id'] }),
  byWorkflowStatusTimeoutId: Index.value({
    fields: ['workflowName', 'status', 'waitTimeoutAt', 'id'],
  }),
  byEventTokens: Index.array({ fields: ['eventTokens'] }),
  byRetainUntilId: Index.value({ fields: ['retainUntil', 'id'] }),
};
const eventIndexes = {
  byInstanceId: Index.value({ fields: ['instanceId'] }),
  workflow_runtime_instance_sequence_id_idx: Index.value({
    fields: ['instanceId', 'sequence', 'id'],
  }),
  byInstanceEventSequence: Index.value({
    fields: ['instanceId', 'eventType', 'sequence', 'id'],
  }),
  byInstanceEventTokenSequence: Index.value({
    fields: ['instanceId', 'eventType', 'token', 'sequence', 'id'],
  }),
};
const outputIndexes = {
  byReadinessId: Index.value({ fields: ['readiness', 'id'] }),
  byReadinessTimeId: Index.value({ fields: ['readiness', 'readyAt', 'id'] }),
  byInstanceId: Index.value({ fields: ['instanceId'] }),
  byInstanceSequence: Index.value({ fields: ['instanceId', 'sequence', 'id'] }),
  byInstanceKindSequence: Index.value({
    fields: ['instanceId', 'output.kind', 'sequence', 'id'],
  }),
  byInstanceStatusSequence: Index.value({
    fields: ['instanceId', 'status', 'sequence', 'id'],
  }),
  byInstanceStatusModified: Index.value({
    fields: ['instanceId', 'status', 'outputModifiedAt'],
  }),
  byInstanceKindStatusCreated: Index.value({
    fields: ['instanceId', 'output.kind', 'status', 'created'],
  }),
};
const checkpointIndexes = {
  byOutputId: Index.value({ fields: ['outputId'] }),
  byInstanceId: Index.value({ fields: ['instanceId'] }),
};

// No partitions: nothing reads one, and each would cost an index entry per row.
const noPartitions = {} as const;
export const workflowRuntimeCollectionSchema = defineCollectionSchema(
  WORKFLOW_COLLECTION,
)
  .addModel<
    WorkflowAdmissionDocument,
    typeof admissionIndexes,
    typeof noPartitions
  >('WORKFLOW_ADMISSION', {
    version: 0,
    indexes: admissionIndexes,
  })
  .addModel<
    WorkflowInstanceDocumentWire,
    typeof instanceIndexes,
    typeof noPartitions
  >(WORKFLOW_INSTANCE_TYPE, {
    version: WORKFLOW_INSTANCE_MODEL_VERSION,
    indexes: instanceIndexes,
  })
  .addModel<
    WorkflowEventDocumentWire,
    typeof eventIndexes,
    typeof noPartitions
  >(WORKFLOW_EVENT_TYPE, {
    version: WORKFLOW_EVENT_MODEL_VERSION,
    indexes: eventIndexes,
  })
  .addModel<
    WorkflowOutputDocumentWire,
    typeof outputIndexes,
    typeof noPartitions
  >(WORKFLOW_OUTPUT_TYPE, {
    version: WORKFLOW_OUTPUT_MODEL_VERSION,
    indexes: outputIndexes,
  })
  .addModel<
    WorkflowCheckpointDocumentWire,
    typeof checkpointIndexes,
    typeof noPartitions
  >(WORKFLOW_CHECKPOINT_TYPE, {
    version: 1,
    indexes: checkpointIndexes,
  });

export const workflowRuntimeTable =
  workflowRuntimeCollectionSchema.buildSchema().table;
