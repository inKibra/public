import { expect, test } from 'bun:test';
import { sleep, waitFor } from './index';
import type {
  SleepResult,
  WaitForResult,
  WorkflowActionableOutputInput,
  WorkflowInitialInstance,
  WorkflowOutput,
  WorkflowOutputAttempt,
  WorkflowOutputClaim,
  WorkflowOutputInput,
  WorkflowTerminalOutputInput,
  WorkflowTransitionCommit,
  WorkflowWaitTimeout,
} from './type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';

export const workflowOutputTypeProofBase = {
  id: 'workflow-output:type-proof:1',
  type: 'workflow_output',
  workflowInstanceId: 'type-proof-instance',
  workflowName: 'type-proof-workflow',
  workflowVersion: '1.0.0',
  sequence: 1,
  name: 'type-proof-output',
  payload: { ok: true },
  attempts: [],
  created: '2026-01-01T00:00:00.000Z',
  modified: '2026-01-01T00:00:00.000Z',
} satisfies Omit<
  WorkflowOutput,
  'kind' | 'status' | 'terminalStatus' | 'correlation'
>;

export const workflowInitialInstanceTypeProof = {
  id: 'workflow-initial:type-proof:1',
  workflowName: 'type-proof-workflow',
  version: '1.0.0',
  status: 'running',
  currentStage: '__function__',
  snapshot: {},
  eventTokens: [],
  created: '2026-01-01T00:00:00.000Z',
  modified: '2026-01-01T00:00:00.000Z',
} satisfies WorkflowInitialInstance<JsonValue>;

export const illegalInitialInstanceWithWaitingStatus = {
  id: 'workflow-initial:type-proof:waiting',
  workflowName: 'type-proof-workflow',
  version: '1.0.0',
  // @ts-expect-error creation-only instances cannot persist lifecycle waiting status.
  status: 'waiting',
  currentStage: 'waitForApproval',
  snapshot: {},
  eventTokens: [],
  created: '2026-01-01T00:00:00.000Z',
  modified: '2026-01-01T00:00:00.000Z',
} satisfies WorkflowInitialInstance<JsonValue>;

export const illegalInitialInstanceWithTerminalStatus = {
  id: 'workflow-initial:type-proof:terminal',
  workflowName: 'type-proof-workflow',
  version: '1.0.0',
  // @ts-expect-error creation-only instances cannot persist terminal lifecycle status.
  status: 'completed',
  currentStage: 'done',
  snapshot: {},
  eventTokens: [],
  created: '2026-01-01T00:00:00.000Z',
  modified: '2026-01-01T00:00:00.000Z',
} satisfies WorkflowInitialInstance<JsonValue>;

export const workflowOpenAttemptTypeProof = {
  status: 'open',
  attemptId: 'attempt-open',
  consumerId: 'consumer',
  route: 'route',
  claimedAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-01T00:01:00.000Z',
} satisfies Extract<WorkflowOutputAttempt, { status: 'open' }>;

export const workflowFailedAttemptTypeProof = {
  status: 'failed',
  attemptId: 'attempt-failed',
  consumerId: 'consumer',
  route: 'route',
  claimedAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-01T00:01:00.000Z',
  failedAt: '2026-01-01T00:01:30.000Z',
  error: { message: 'consumer failed' },
} satisfies Extract<WorkflowOutputAttempt, { status: 'failed' }>;

export const workflowSucceededAttemptTypeProof = {
  status: 'succeeded',
  attemptId: 'attempt-succeeded',
  consumerId: 'consumer',
  route: 'route',
  claimedAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-01T00:01:00.000Z',
  deliveredAt: '2026-01-01T00:02:00.000Z',
} satisfies Extract<WorkflowOutputAttempt, { status: 'succeeded' }>;

export const actionableTransitionOutputTypeProof = {
  kind: 'actionable',
  name: 'approval.requested',
  payload: { ok: true },
  correlation: { inputName: 'approval', token: 'approval-token' },
} satisfies WorkflowActionableOutputInput;

export const terminalTransitionOutputTypeProof = {
  kind: 'terminal',
  name: 'workflow.completed',
  payload: { ok: true },
  status: 'completed',
} satisfies WorkflowTerminalOutputInput;

export const preciseTransitionCommitTypeProof = {
  instanceId: 'type-proof-instance',
  updates: { currentStage: 'waiting' },
  events: [
    {
      eventType: 'stage_completed',
      payload: { stage: 'start' },
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  ],
  outputs: [actionableTransitionOutputTypeProof],
  now: '2026-01-01T00:00:00.000Z',
} satisfies WorkflowTransitionCommit;

export const terminalTransitionCommitTypeProof = {
  instanceId: 'type-proof-instance',
  updates: { status: 'completed' },
  events: [],
  terminalOutput: terminalTransitionOutputTypeProof,
  now: '2026-01-01T00:00:00.000Z',
} satisfies WorkflowTransitionCommit;

export const illegalTerminalTransitionWithMismatchedOutput = {
  instanceId: 'type-proof-instance',
  updates: { status: 'completed' },
  events: [],
  terminalOutput: {
    kind: 'terminal',
    name: 'workflow.failed',
    payload: { ok: false },
    status: 'failed',
  },
  now: '2026-01-01T00:00:00.000Z',
  // @ts-expect-error terminal workflow transitions must emit a terminalOutput whose status matches the aggregate status.
} satisfies WorkflowTransitionCommit;

// @ts-expect-error actionable outputs must carry correlation for downstream event routing.
export const illegalActionableOutputWithoutCorrelation: WorkflowOutputInput = {
  kind: 'actionable',
  name: 'missing-correlation',
  payload: { ok: true },
};

// @ts-expect-error terminal output inputs must declare the terminal workflow status they represent.
export const illegalTerminalOutputWithoutStatus: WorkflowOutputInput = {
  kind: 'terminal',
  name: 'missing-terminal-status',
  payload: { ok: true },
};

export const illegalEventInputWithStorageId = {
  instanceId: 'type-proof-instance',
  events: [
    {
      // @ts-expect-error workflow transition events cannot carry storage-owned event ids.
      id: 'workflow-event:type-proof-instance:1',
      eventType: 'started',
      payload: {},
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  ],
} satisfies WorkflowTransitionCommit;

export const illegalEventInputWithStorageType = {
  instanceId: 'type-proof-instance',
  events: [
    {
      // @ts-expect-error workflow transition events cannot carry storage-owned type discriminants.
      type: 'workflow_event',
      eventType: 'started',
      payload: {},
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  ],
} satisfies WorkflowTransitionCommit;

export const illegalEventInputWithStorageInstanceId = {
  instanceId: 'type-proof-instance',
  events: [
    {
      // @ts-expect-error workflow transition events cannot carry storage-owned aggregate identity.
      instanceId: 'type-proof-instance',
      eventType: 'started',
      payload: {},
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  ],
} satisfies WorkflowTransitionCommit;

// @ts-expect-error terminal workflow transitions must emit the matching terminal output.
export const illegalTerminalTransitionWithoutOutput: WorkflowTransitionCommit =
  {
    instanceId: 'type-proof-instance',
    updates: { status: 'completed' },
    events: [],
  };

export const illegalNonTerminalTransitionWithTerminalOutput = {
  instanceId: 'type-proof-instance',
  updates: { status: 'running' },
  events: [],
  terminalOutput: terminalTransitionOutputTypeProof,
  // @ts-expect-error nonterminal workflow transitions cannot emit terminal outputs.
} satisfies WorkflowTransitionCommit;

export const illegalTransitionOutputsWithTerminalVariant = {
  instanceId: 'type-proof-instance',
  updates: { currentStage: 'still-running' },
  events: [],
  outputs: [
    // @ts-expect-error transition outputs accept actionable variants only; terminal outputs must use terminalOutput.
    terminalTransitionOutputTypeProof,
  ],
} satisfies WorkflowTransitionCommit;

// @ts-expect-error pending outputs are unowned and cannot carry claim ownership fields.
export const illegalPendingOutputWithConsumer: WorkflowOutput = {
  ...workflowOutputTypeProofBase,
  kind: 'actionable',
  correlation: { inputName: 'answer', token: 'token' },
  status: 'pending',
  consumerId: 'consumer',
};

export const illegalPendingOutputWithAttemptHistory = {
  ...workflowOutputTypeProofBase,
  kind: 'actionable',
  correlation: { inputName: 'answer', token: 'token' },
  status: 'pending',
  // @ts-expect-error pending outputs have no delivery attempts.
  attempts: [workflowOpenAttemptTypeProof],
} satisfies WorkflowOutput;

// @ts-expect-error terminal outputs are durable aggregate evidence only and cannot be claimed for consumer delivery.
export const illegalTerminalClaimedOutput: WorkflowOutput = {
  ...workflowOutputTypeProofBase,
  kind: 'terminal',
  terminalStatus: 'completed',
  status: 'claimed',
  consumerId: 'consumer',
  route: 'route',
  claimExpiresAt: '2026-01-01T00:01:00.000Z',
  attempts: {
    failed: [],
    open: workflowOpenAttemptTypeProof,
  },
};

// @ts-expect-error terminal outputs are durable aggregate evidence only and cannot be delivered to a consumer.
export const illegalTerminalDeliveredOutput: WorkflowOutput = {
  ...workflowOutputTypeProofBase,
  kind: 'terminal',
  terminalStatus: 'completed',
  status: 'delivered',
  consumerId: 'consumer',
  route: 'route',
  deliveredAt: '2026-01-01T00:02:00.000Z',
  checkpoint: {
    consumerId: 'consumer',
    outputId: workflowOutputTypeProofBase.id,
    attemptId: workflowSucceededAttemptTypeProof.attemptId,
    appliedAt: '2026-01-01T00:01:30.000Z',
  },
  attempts: {
    beforeSucceeded: [],
    succeeded: workflowSucceededAttemptTypeProof,
    afterSucceeded: [],
  },
};

// @ts-expect-error terminal outputs are durable aggregate evidence only and cannot enter retryable failure delivery state.
export const illegalTerminalFailedOutput: WorkflowOutput = {
  ...workflowOutputTypeProofBase,
  kind: 'terminal',
  terminalStatus: 'failed',
  status: 'failed',
  consumerId: 'consumer',
  route: 'route',
  attempts: {
    previous: [],
    latest: workflowFailedAttemptTypeProof,
  },
};

// @ts-expect-error terminal outputs are durable aggregate evidence only and cannot be dead-lettered by the consumer dispatcher.
export const illegalTerminalDeadLetterOutput: WorkflowOutput = {
  ...workflowOutputTypeProofBase,
  kind: 'terminal',
  terminalStatus: 'cancelled',
  status: 'dead_letter',
  consumerId: 'consumer',
  route: 'route',
  attempts: {
    previous: [],
    latest: workflowFailedAttemptTypeProof,
  },
};

// @ts-expect-error claimed outputs cannot retain failed-state retryAt facts.
export const illegalClaimedOutputWithRetryAt: WorkflowOutput = {
  ...workflowOutputTypeProofBase,
  kind: 'actionable',
  correlation: { inputName: 'answer', token: 'token' },
  status: 'claimed',
  consumerId: 'consumer',
  route: 'route',
  claimExpiresAt: '2026-01-01T00:01:00.000Z',
  retryAt: '2026-01-01T00:02:00.000Z',
};

export const illegalClaimedOutputWithoutOpenAttempt = {
  ...workflowOutputTypeProofBase,
  kind: 'actionable',
  correlation: { inputName: 'answer', token: 'token' },
  status: 'claimed',
  consumerId: 'consumer',
  route: 'route',
  claimExpiresAt: '2026-01-01T00:01:00.000Z',
  // @ts-expect-error claimed outputs must carry the current open attempt separately from failed history.
  attempts: {
    failed: [workflowFailedAttemptTypeProof],
  },
} satisfies WorkflowOutput;

// @ts-expect-error delivered outputs require the durable checkpoint evidence recorded before delivery.
export const illegalDeliveredOutputWithoutCheckpoint: WorkflowOutput = {
  ...workflowOutputTypeProofBase,
  kind: 'actionable',
  correlation: { inputName: 'answer', token: 'token' },
  status: 'delivered',
  consumerId: 'consumer',
  route: 'route',
  deliveredAt: '2026-01-01T00:02:00.000Z',
  attempts: {
    beforeSucceeded: [],
    succeeded: workflowSucceededAttemptTypeProof,
    afterSucceeded: [],
  },
};

export const illegalDeliveredOutputWithoutSucceededAttempt = {
  ...workflowOutputTypeProofBase,
  kind: 'actionable',
  correlation: { inputName: 'answer', token: 'token' },
  status: 'delivered',
  consumerId: 'consumer',
  route: 'route',
  deliveredAt: '2026-01-01T00:02:00.000Z',
  checkpoint: {
    consumerId: 'consumer',
    outputId: workflowOutputTypeProofBase.id,
    attemptId: workflowFailedAttemptTypeProof.attemptId,
    appliedAt: '2026-01-01T00:01:30.000Z',
  },
  // @ts-expect-error delivered output histories must include exactly one succeeded attempt.
  attempts: {
    beforeSucceeded: [workflowFailedAttemptTypeProof],
    afterSucceeded: [],
  },
} satisfies WorkflowOutput;

export const illegalDeliveredOutputWithMultipleSucceededAttempts = {
  ...workflowOutputTypeProofBase,
  kind: 'actionable',
  correlation: { inputName: 'answer', token: 'token' },
  status: 'delivered',
  consumerId: 'consumer',
  route: 'route',
  deliveredAt: '2026-01-01T00:02:00.000Z',
  checkpoint: {
    consumerId: 'consumer',
    outputId: workflowOutputTypeProofBase.id,
    attemptId: workflowSucceededAttemptTypeProof.attemptId,
    appliedAt: '2026-01-01T00:01:30.000Z',
  },
  // @ts-expect-error delivered output histories cannot contain more than one succeeded attempt.
  attempts: {
    beforeSucceeded: [],
    succeeded: workflowSucceededAttemptTypeProof,
    afterSucceeded: [workflowSucceededAttemptTypeProof],
  },
} satisfies WorkflowOutput;

export const illegalDeliveredOutputWithOpenAttemptHistory = {
  ...workflowOutputTypeProofBase,
  kind: 'actionable',
  correlation: { inputName: 'answer', token: 'token' },
  status: 'delivered',
  consumerId: 'consumer',
  route: 'route',
  deliveredAt: '2026-01-01T00:02:00.000Z',
  checkpoint: {
    consumerId: 'consumer',
    outputId: workflowOutputTypeProofBase.id,
    attemptId: workflowOpenAttemptTypeProof.attemptId,
    appliedAt: '2026-01-01T00:01:30.000Z',
  },
  // @ts-expect-error delivered output histories cannot carry open attempts.
  attempts: {
    beforeSucceeded: [],
    succeeded: workflowOpenAttemptTypeProof,
    afterSucceeded: [],
  },
} satisfies WorkflowOutput;

export const illegalFailedOutputWithCheckpoint = {
  ...workflowOutputTypeProofBase,
  kind: 'actionable',
  correlation: { inputName: 'answer', token: 'token' },
  status: 'failed',
  consumerId: 'consumer',
  route: 'route',
  attempts: {
    previous: [],
    latest: workflowFailedAttemptTypeProof,
  },
  checkpoint: {
    consumerId: 'consumer',
    outputId: workflowOutputTypeProofBase.id,
    attemptId: workflowFailedAttemptTypeProof.attemptId,
    appliedAt: '2026-01-01T00:01:30.000Z',
  },
  // @ts-expect-error failed outputs cannot carry delivered checkpoint evidence.
} satisfies WorkflowOutput;

export const workflowClaimedOutputTypeProof = {
  ...workflowOutputTypeProofBase,
  kind: 'actionable',
  correlation: { inputName: 'answer', token: 'token' },
  status: 'claimed',
  consumerId: 'consumer',
  route: 'route',
  claimExpiresAt: '2026-01-01T00:01:00.000Z',
  attempts: {
    failed: [],
    open: workflowOpenAttemptTypeProof,
  },
} satisfies Extract<WorkflowOutput, { status: 'claimed' }>;

export const workflowClaimRefTypeProof = {
  outputId: workflowClaimedOutputTypeProof.id,
  consumerId: workflowClaimedOutputTypeProof.consumerId,
  attemptId: workflowOpenAttemptTypeProof.attemptId,
};

export const illegalWorkflowClaimWithoutRef = {
  output: workflowClaimedOutputTypeProof,
  checkpoint: null,
  // @ts-expect-error output delivery claims expose retry identity through ref.
} satisfies WorkflowOutputClaim;

export const illegalWorkflowClaimWithAttemptPayload = {
  output: workflowClaimedOutputTypeProof,
  ref: workflowClaimRefTypeProof,
  // @ts-expect-error output delivery claims carry a ref, not a duplicate attempt payload.
  attempt: workflowOpenAttemptTypeProof,
  checkpoint: null,
} satisfies WorkflowOutputClaim;

export const workflowClaimTypeProof = {
  output: workflowClaimedOutputTypeProof,
  ref: workflowClaimRefTypeProof,
  checkpoint: null,
} satisfies WorkflowOutputClaim;

export const waitTimeoutSnapshot = { id: 'wait-timeout-type-proof' };

export const waitTimeoutWithoutOutputs = sleep('5 minutes', {
  snapshot: waitTimeoutSnapshot,
  next: 'handleTimeout',
}) satisfies WorkflowWaitTimeout<typeof waitTimeoutSnapshot>;

export const waitForWithOutputFreeSleepTimeout = waitFor({
  token: 'approval:received',
  snapshot: waitTimeoutSnapshot,
  timeout: waitTimeoutWithoutOutputs,
}) satisfies WaitForResult<typeof waitTimeoutSnapshot>;

export const standaloneSleepOutput = {
  kind: 'actionable',
  name: 'sleep.output',
  payload: { accepted: true },
  correlation: { inputName: 'sleep-output', token: 'sleep-output-token' },
} satisfies WorkflowActionableOutputInput;

export const standaloneOutputBearingSleep = sleep('5 minutes', {
  snapshot: waitTimeoutSnapshot,
  next: 'resumeAfterSleep',
  outputs: [standaloneSleepOutput],
}) satisfies SleepResult<typeof waitTimeoutSnapshot>;

export const illegalWaitForTimeoutWithSleepOutputs = waitFor({
  token: 'approval:timed-out',
  snapshot: waitTimeoutSnapshot,
  // @ts-expect-error waitFor timeout descriptors must be output-free sleep results, not output-bearing standalone sleep stages.
  timeout: standaloneOutputBearingSleep,
});

test('waitFor constructs with an output-free sleep timeout descriptor', () => {
  expect(waitForWithOutputFreeSleepTimeout.type).toBe('waitFor');
  expect(waitForWithOutputFreeSleepTimeout.tokens).toEqual([
    'approval:received',
  ]);
  expect(waitForWithOutputFreeSleepTimeout.snapshot).toEqual(
    waitTimeoutSnapshot,
  );
  const timeout = waitForWithOutputFreeSleepTimeout.timeout;
  if (timeout?.type !== 'sleep') {
    throw new Error('Expected sleep timeout in fixture');
  }
  expect(timeout.duration).toBe('5 minutes');
  expect(timeout.snapshot).toEqual(waitTimeoutSnapshot);
  expect(timeout.next).toBe('handleTimeout');
  expect(timeout.outputs).toBeUndefined();
});

test('sleep preserves outputs for standalone stage results', () => {
  expect(standaloneOutputBearingSleep.type).toBe('sleep');
  expect(standaloneOutputBearingSleep.duration).toBe('5 minutes');
  expect(standaloneOutputBearingSleep.snapshot).toEqual(waitTimeoutSnapshot);
  expect(standaloneOutputBearingSleep.next).toBe('resumeAfterSleep');
  expect(standaloneOutputBearingSleep.outputs).toEqual([standaloneSleepOutput]);
});
