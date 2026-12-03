import { defineWorkflowSchema } from '@inkibra/workflow-api';
import type {
  CrashWorkflowCompletion,
  CrashWorkflowInput,
  CrashWorkflowOutput,
  CrashWorkflowSnapshot,
} from './workflow-output.crash-recovery-fixture';
export const crashWorkflowInputSchema =
  defineWorkflowSchema<CrashWorkflowInput>();
export const crashWorkflowSnapshotSchema =
  defineWorkflowSchema<CrashWorkflowSnapshot>();
export const crashWorkflowCompletionSchema =
  defineWorkflowSchema<CrashWorkflowCompletion>();
export const crashWorkflowOutputSchema =
  defineWorkflowSchema<CrashWorkflowOutput>();
