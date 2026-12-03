import type {
  WorkflowAdmissionEventId,
  WorkflowAdmissionTimestamp,
} from '@inkibra/workflow-api';

/** Synthetic protocol data: no provider/domain entity is represented. */
export type AdmissionInput = { key: string };
export type AdmissionPayload = {
  value: number;
  occurredAt: WorkflowAdmissionTimestamp;
};

export type AdmissionReceiveOutcome =
  | { timedOut: true }
  | {
      eventId: WorkflowAdmissionEventId;
      value: AdmissionPayload['value'];
    };
export type AdmissionPairOutcome =
  | { timedOut: true }
  | {
      first: AdmissionPayload['value'];
      second: AdmissionPayload['value'];
    };

export function createAdmissionInput(key: string): AdmissionInput {
  return { key };
}

export function createAdmissionPayload(
  value: number,
  occurredAt: WorkflowAdmissionTimestamp,
): AdmissionPayload {
  return { value, occurredAt };
}
