export type CommonInput = { id?: string; initial?: boolean };
export type ApprovalEventPayload = {
  approval: { actor: string; score: number };
  labels: string[];
};
export type ObligationResolvedPayload = { accepted: boolean };
export type OutputRoutePayload = { subject: string };
export type RecipientEventPayload = { id: string };
export type OkCompletion = { ok: boolean };
export type WaitAllEventPayload =
  | { phase: string; approver: string }
  | { phase: string; receipt: { id: string; total: number } };
export type IdentifiedInput = { id: string };
export type DoneCompletion = { done: boolean };
export type WaitAnyCompletion = {
  timedOut: boolean;
  token: string | null;
  payload?: ApprovalEventPayload;
};
export type WaitAllCompletion = {
  timedOut: boolean;
  token: string | null;
  payload?: WaitAllEventPayload;
};
export type SignalPayload = { ok: boolean };
export type TimeoutCompletion = {
  timedOut: boolean;
  token?: string;
  hasPayload: boolean;
};
