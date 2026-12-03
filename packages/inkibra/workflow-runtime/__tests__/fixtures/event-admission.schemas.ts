import { defineWorkflowSchema } from '@inkibra/workflow-api';
import type {
  AdmissionReceiveOutcome,
  AdmissionPairOutcome,
} from './event-admission';
import typia from 'typia/lib/module';
import type { AdmissionInput, AdmissionPayload } from './event-admission';

export const validateAdmissionInput = typia.createValidate<AdmissionInput>();
export const validateAdmissionPayload =
  typia.createValidate<AdmissionPayload>();
export const admissionInputSchema = defineWorkflowSchema<AdmissionInput>();
export const admissionPayloadSchema = defineWorkflowSchema<AdmissionPayload>();
export const admissionReceiveOutcomeSchema =
  defineWorkflowSchema<AdmissionReceiveOutcome>();
export const admissionPairOutcomeSchema =
  defineWorkflowSchema<AdmissionPairOutcome>();
export const admissionValueSchema =
  defineWorkflowSchema<AdmissionPayload['value']>();
