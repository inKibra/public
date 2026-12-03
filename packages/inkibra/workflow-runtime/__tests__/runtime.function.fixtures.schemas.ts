import { defineWorkflowSchema } from '@inkibra/workflow-api';
import type {
  ApprovalEventPayload,
  CommonInput,
  DoneCompletion,
  IdentifiedInput,
  ObligationResolvedPayload,
  OkCompletion,
  OutputRoutePayload,
  RecipientEventPayload,
  SignalPayload,
  TimeoutCompletion,
  WaitAllEventPayload,
  WaitAllCompletion,
  WaitAnyCompletion,
} from './runtime.function.fixtures';

export const commonInputSchema = defineWorkflowSchema<CommonInput>();
export const approvalEventPayloadSchema =
  defineWorkflowSchema<ApprovalEventPayload>();
export const obligationResolvedPayloadSchema =
  defineWorkflowSchema<ObligationResolvedPayload>();
export const outputRoutePayloadSchema =
  defineWorkflowSchema<OutputRoutePayload>();
export const recipientEventPayloadSchema =
  defineWorkflowSchema<RecipientEventPayload>();
export const waitAllEventPayloadSchema =
  defineWorkflowSchema<WaitAllEventPayload>();
export const okCompletionSchema = defineWorkflowSchema<OkCompletion>();
export const identifiedInputSchema = defineWorkflowSchema<IdentifiedInput>();
export const doneCompletionSchema = defineWorkflowSchema<DoneCompletion>();
export const waitAnyCompletionSchema =
  defineWorkflowSchema<WaitAnyCompletion>();
export const waitAllCompletionSchema =
  defineWorkflowSchema<WaitAllCompletion>();
export const timeoutCompletionSchema =
  defineWorkflowSchema<TimeoutCompletion>();
export const signalPayloadSchema = defineWorkflowSchema<SignalPayload>();
