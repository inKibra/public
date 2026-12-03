import { defineWorkflowSchema } from '@inkibra/workflow-api';
import type {
  CellWorkflowCompletion,
  CellWorkflowInput,
  CellWorkflowSnapshot,
} from './workflow-cell-runtime.fixtures';

export const cellWorkflowInputSchema =
  defineWorkflowSchema<CellWorkflowInput>();
export const cellWorkflowSnapshotSchema =
  defineWorkflowSchema<CellWorkflowSnapshot>();
export const cellWorkflowCompletionSchema =
  defineWorkflowSchema<CellWorkflowCompletion>();
