import { defineWorkflowSchema } from './type-workflow-contract';
import type {
  ApprovalInput,
  ApprovalRequest,
  ApprovalResult,
  ApprovalDecision,
} from './example';

export const approvalInputSchema = defineWorkflowSchema<ApprovalInput>();
export const approvalRequestSchema = defineWorkflowSchema<ApprovalRequest>();
export const approvalResultSchema = defineWorkflowSchema<ApprovalResult>();
export const approvalDecisionSchema = defineWorkflowSchema<ApprovalDecision>();
