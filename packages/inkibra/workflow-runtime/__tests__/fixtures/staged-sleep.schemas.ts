import { defineWorkflowSchema } from '@inkibra/workflow-api';

export type StagedSleepInput = { sleepMs: number };
export type StagedSleepSnapshot = { sleepMs: number; sleptAt: number | null };
export type StagedSleepCompletion = { sleptAt: number; finishedAt: number };
export type StagedSleepTiming = { at: number };

export const stagedSleepInputSchema = defineWorkflowSchema<StagedSleepInput>();
export const stagedSleepSnapshotSchema =
  defineWorkflowSchema<StagedSleepSnapshot>();
export const stagedSleepCompletionSchema =
  defineWorkflowSchema<StagedSleepCompletion>();
export const stagedSleepTimingSchema =
  defineWorkflowSchema<StagedSleepTiming>();
