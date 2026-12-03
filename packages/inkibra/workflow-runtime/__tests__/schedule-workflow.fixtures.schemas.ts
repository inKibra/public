import { defineWorkflowSchema } from '@inkibra/workflow-api';
import type {
  ScheduleProbeCompletion,
  ScheduleProbeInput,
  ScheduleProbePlan,
} from './schedule-workflow.fixtures';

export const scheduleProbeInputSchema =
  defineWorkflowSchema<ScheduleProbeInput>();
export const scheduleProbePlanSchema =
  defineWorkflowSchema<ScheduleProbePlan>();
export const scheduleProbeCompletionSchema =
  defineWorkflowSchema<ScheduleProbeCompletion>();
