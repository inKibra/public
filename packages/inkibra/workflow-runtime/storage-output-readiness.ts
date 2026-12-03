import type { WorkflowOutput } from '@inkibra/workflow-api';

/** Storage selection facts derived exclusively from the canonical output. */
export type WorkflowOutputReadiness =
  | { readiness: 'immediate' | 'settled'; readyAt?: never }
  | { readiness: 'scheduled'; readyAt: string };

export function outputReadiness(
  output: WorkflowOutput,
): WorkflowOutputReadiness {
  if (output.kind !== 'actionable') return { readiness: 'settled' };
  switch (output.status) {
    case 'pending':
      return { readiness: 'immediate' };
    case 'failed':
      return output.retryAt === undefined
        ? { readiness: 'immediate' }
        : { readiness: 'scheduled', readyAt: output.retryAt };
    case 'claimed':
      return {
        readiness: 'scheduled',
        readyAt: output.checkpointRetry?.retryAt ?? output.claimExpiresAt,
      };
    case 'delivered':
    case 'dead_letter':
      return { readiness: 'settled' };
  }
}
