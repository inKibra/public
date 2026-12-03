import { defineWorkflowSchema } from '@inkibra/workflow-api';

/** One request of a per-owner run; `context` stands in for its payload. */
export type GenerationHistoryInput = { requestId: string; context: string };
export type GenerationHistoryReply = { responseKind: 'replied' };
export type GenerationHistoryCompletion = { requestId: string };

export const generationHistoryInputSchema =
  defineWorkflowSchema<GenerationHistoryInput>();
export const generationHistoryReplySchema =
  defineWorkflowSchema<GenerationHistoryReply>();
export const generationHistoryCompletionSchema =
  defineWorkflowSchema<GenerationHistoryCompletion>();
