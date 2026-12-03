import { complete, defineWorkflow } from '@inkibra/workflow-api';
import { ok } from 'neverthrow';
import {
  crashWorkflowCompletionSchema,
  crashWorkflowInputSchema,
  crashWorkflowOutputSchema,
  crashWorkflowSnapshotSchema,
} from './workflow-output.crash-recovery-fixture.schemas';
export type CrashWorkflowInput = { started: boolean };
export type CrashWorkflowSnapshot = { started: boolean };
export type CrashWorkflowCompletion = { started: boolean };
export type CrashWorkflowOutput = { ok: boolean };
const crashWorkflowResponseEvent = {
  name: 'answer',
  schema: crashWorkflowOutputSchema,
} as const;

export function createCrashWorkflow(name: 'crash-start' | 'crash-checkpoint') {
  return defineWorkflow(
    {
      name,
      version: '1.0.0',
      input: crashWorkflowInputSchema,
      snapshot: crashWorkflowSnapshotSchema,
      events: { answer: crashWorkflowResponseEvent },
      outputs: {
        'claim-before-schedule': {
          schema: crashWorkflowOutputSchema,
          response: crashWorkflowResponseEvent,
          answers: {},
        },
        'checkpoint-before-delivered': {
          schema: crashWorkflowOutputSchema,
          response: crashWorkflowResponseEvent,
          answers: {},
        },
      },
      completion: crashWorkflowCompletionSchema,
    },
    {
      initialize: (input) => input,
      events: { answer: () => 'answer' },
      stages: {
        start: {
          execute: async (snapshot) => ok(complete({ result: snapshot })),
        },
      },
    },
  );
}
