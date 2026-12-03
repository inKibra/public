import {
  discriminatorByType,
  type BoundCollectionOf,
} from '@inkibra/dal-connection';
import type { WorkflowAdmissionDocument } from './type-workflow-admission-storage';
import {
  WORKFLOW_CHECKPOINT_TYPE,
  WORKFLOW_EVENT_TYPE,
  WORKFLOW_INSTANCE_TYPE,
  WORKFLOW_OUTPUT_TYPE,
  workflowRuntimeCollectionSchema,
} from './storage-dal.table';
import type {
  WorkflowCheckpointDocumentWire,
  WorkflowEventDocumentWire,
  WorkflowInstanceDocumentWire,
  WorkflowOutputDocumentWire,
} from './storage-dal.types';

export const workflowRuntimeCollection =
  workflowRuntimeCollectionSchema.buildRuntime({
    WORKFLOW_ADMISSION: {
      discriminator:
        discriminatorByType<WorkflowAdmissionDocument>('WORKFLOW_ADMISSION'),
    },
    [WORKFLOW_INSTANCE_TYPE]: {
      discriminator: discriminatorByType<WorkflowInstanceDocumentWire>(
        WORKFLOW_INSTANCE_TYPE,
      ),
    },
    [WORKFLOW_EVENT_TYPE]: {
      discriminator:
        discriminatorByType<WorkflowEventDocumentWire>(WORKFLOW_EVENT_TYPE),
    },
    [WORKFLOW_OUTPUT_TYPE]: {
      discriminator:
        discriminatorByType<WorkflowOutputDocumentWire>(WORKFLOW_OUTPUT_TYPE),
    },
    [WORKFLOW_CHECKPOINT_TYPE]: {
      discriminator: discriminatorByType<WorkflowCheckpointDocumentWire>(
        WORKFLOW_CHECKPOINT_TYPE,
      ),
    },
  });

export type WorkflowRuntimeCollectionHandles = BoundCollectionOf<
  typeof workflowRuntimeCollection
>['models'];
