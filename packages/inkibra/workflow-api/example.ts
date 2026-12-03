import { err, ok } from 'neverthrow';
import {
  workflow,
  workflowEventToken,
  type WorkflowAnswerForDescriptor,
} from './index';
import {
  approvalInputSchema,
  approvalResultSchema,
  approvalRequestSchema,
  approvalDecisionSchema,
} from './example.schemas';

export type ApprovalInput = { documentId: string };
export type ApprovalRequest = ApprovalInput & { question: string };
export type ApprovalResult = { approved: boolean };
const approvalAnswers = {
  decision: { kind: 'payload' as const, schema: approvalResultSchema },
};
export type ApprovalDecision = WorkflowAnswerForDescriptor<
  'decision',
  typeof approvalAnswers.decision
>;

const approved = { name: 'approved' as const, schema: approvalDecisionSchema };

/** The protocol emits a typed request; a host applies it and delivers its typed result. */
export const documentApproval = workflow(
  {
    name: 'documentApproval',
    version: '1.0.0',
    input: approvalInputSchema,
    completion: approvalResultSchema,
    events: { approved },
    outputs: {
      requestApproval: {
        schema: approvalRequestSchema,
        response: approved,
        answers: approvalAnswers,
      },
    },
  },
  async ({ input, step, events }) => {
    const token = workflowEventToken(
      events.approved,
      `document:${input.documentId}:approval`,
    );
    const emitted = await step.emitOutput(
      'requestApproval',
      { ...input, question: 'Approve this document?' },
      { inputName: 'approved', token },
    );
    if (emitted.isErr()) return err(emitted.error);
    const answer = await step.waitForAny({ name: 'approval', tokens: [token] });
    if (answer.isErr()) return err(answer.error);
    if (answer.value.timedOut)
      throw new Error('An untimed approval wait cannot time out.');
    return ok(answer.value.payload.payload);
  },
);
