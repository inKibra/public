import { defineWorkflowSchema } from '@inkibra/workflow-api';
import type {
  StageCount,
  StageSeed,
  StageValue,
} from './runtime.stage.fixtures';

export const stageValueSchema = defineWorkflowSchema<StageValue>();
export const stageSeedSchema = defineWorkflowSchema<StageSeed>();
export const stageCountSchema = defineWorkflowSchema<StageCount>();
