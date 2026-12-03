import { defineWorkflowSchema } from '@inkibra/workflow-api';
import type {
  OutputDeliveryAnswer,
  OutputDeliveryAnswerPayload,
  OutputDeliveryCompletion,
  OutputDeliveryInput,
  OutputDeliveryPayload,
  OutputDeliverySnapshot,
  OutputDeliveryValuePayload,
} from './output-delivery.fixtures';

export const outputDeliveryInputSchema =
  defineWorkflowSchema<OutputDeliveryInput>();
export const outputDeliverySnapshotSchema =
  defineWorkflowSchema<OutputDeliverySnapshot>();
export const outputDeliveryPayloadSchema =
  defineWorkflowSchema<OutputDeliveryPayload>();
export const outputDeliveryCompletionSchema =
  defineWorkflowSchema<OutputDeliveryCompletion>();
export const outputDeliveryAnswerPayloadSchema =
  defineWorkflowSchema<OutputDeliveryAnswerPayload>();
export const outputDeliveryAnswerSchema =
  defineWorkflowSchema<OutputDeliveryAnswer>();
export const outputDeliveryValuePayloadSchema =
  defineWorkflowSchema<OutputDeliveryValuePayload>();
