import type { ScheduledRun } from '@inkibra/workflow-api';

export type ScheduleProbeInput = { label: string };
export type ScheduleProbePlan = {
  outcome: 'idle' | 'worked' | 'fail' | 'throw';
  holdMs: number;
};
export type ScheduleProbeCompletion = ScheduledRun<{ label: string }>;
