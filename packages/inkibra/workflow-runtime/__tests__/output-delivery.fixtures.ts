import { defineWorkflow } from '@inkibra/workflow-api';
import { ok } from 'neverthrow';
import {
  outputDeliveryAnswerPayloadSchema,
  outputDeliveryAnswerSchema,
  outputDeliveryCompletionSchema,
  outputDeliveryInputSchema,
  outputDeliverySnapshotSchema,
  outputDeliveryValuePayloadSchema,
} from './output-delivery.fixtures.schemas';

export type OutputDeliveryInput = { prompt: string };
export type OutputDeliverySnapshot = { prompt: string };
export type OutputDeliveryPayload = { prompt: string };
export type OutputDeliveryValuePayload = { value: number };
export type OutputDeliveryCompletion = { prompt: string };
export type OutputDeliveryAnswerPayload = { accepted: boolean };
export type OutputDeliveryAnswer = {
  responseKind: 'accepted';
  payload: OutputDeliveryAnswerPayload;
};
type OutputDeliveryEvent<TName extends string = string> = {
  readonly name: TName;
  readonly schema: typeof outputDeliveryAnswerSchema;
};
type OutputDeliveryOutput<TName extends string = string> = {
  readonly schema: typeof outputDeliveryValuePayloadSchema;
  readonly response: OutputDeliveryEvent<TName>;
  readonly answers: {
    readonly accepted: {
      readonly kind: 'payload';
      readonly schema: typeof outputDeliveryAnswerPayloadSchema;
    };
  };
};

const event = <const TName extends string>(
  name: TName,
): OutputDeliveryEvent<TName> => ({
  name,
  schema: outputDeliveryAnswerSchema,
});
const output = <const TName extends string>(
  response: OutputDeliveryEvent<TName>,
): OutputDeliveryOutput<TName> => ({
  schema: outputDeliveryValuePayloadSchema,
  response,
  answers: {
    accepted: { kind: 'payload', schema: outputDeliveryAnswerPayloadSchema },
  },
});

const phaseOneEvents = {
  'retry.answer': event('retry.answer'),
  'stale.answer': event('stale.answer'),
  'checkpoint.answer': event('checkpoint.answer'),
  'race.answer': event('race.answer'),
  'reconcile.answer': event('reconcile.answer'),
  'afterCheckpoint.replay': event('afterCheckpoint.replay'),
  'afterCheckpoint.hookRetry': event('afterCheckpoint.hookRetry'),
  'missing.answer': event('missing.answer'),
} as const;

const phaseOneOutputs = {
  retry: output(phaseOneEvents['retry.answer']),
  stale: output(phaseOneEvents['stale.answer']),
  'apply-once': output(phaseOneEvents['checkpoint.answer']),
  race: output(phaseOneEvents['race.answer']),
  'reconcile-race': output(phaseOneEvents['reconcile.answer']),
  'after-checkpoint-replay': output(phaseOneEvents['afterCheckpoint.replay']),
  'after-checkpoint-hook-retry': output(
    phaseOneEvents['afterCheckpoint.hookRetry'],
  ),
  'missing-consumer-output': output(phaseOneEvents['missing.answer']),
} as const;

/** Installs the exact owner schemas for manually seeded phase-one outputs. */
export const phaseOneOutputWorkflow = defineWorkflow(
  {
    name: 'phase-one-output-test',
    version: '1.0.0',
    input: outputDeliveryInputSchema,
    snapshot: outputDeliverySnapshotSchema,
    events: phaseOneEvents,
    outputs: phaseOneOutputs,
    completion: outputDeliveryCompletionSchema,
  },
  {
    initialize: (input) => input,
    events: {
      'retry.answer': () => 'retry.answer',
      'stale.answer': () => 'stale.answer',
      'checkpoint.answer': () => 'checkpoint.answer',
      'race.answer': () => 'race.answer',
      'reconcile.answer': () => 'reconcile.answer',
      'afterCheckpoint.replay': () => 'afterCheckpoint.replay',
      'afterCheckpoint.hookRetry': () => 'afterCheckpoint.hookRetry',
      'missing.answer': () => 'missing.answer',
    },
    stages: {
      start: {
        execute: async (snapshot) =>
          ok({ type: 'complete' as const, result: snapshot }),
      },
    },
  },
);

const outputFlowEvents = {
  'afterCheckpoint.answer': event('afterCheckpoint.answer'),
  'consumer.answer': event('consumer.answer'),
} as const;

export const outputFlowWorkflow = defineWorkflow(
  {
    name: 'output-flow',
    version: '1.0.0',
    input: outputDeliveryInputSchema,
    snapshot: outputDeliverySnapshotSchema,
    events: outputFlowEvents,
    outputs: {
      'after-checkpoint-test-output': output(
        outputFlowEvents['afterCheckpoint.answer'],
      ),
      'consumer-reject-output': output(outputFlowEvents['consumer.answer']),
    },
    completion: outputDeliveryCompletionSchema,
  },
  {
    initialize: (input) => input,
    events: {
      'afterCheckpoint.answer': () => 'afterCheckpoint.answer',
      'consumer.answer': () => 'consumer.answer',
    },
    stages: {
      start: {
        execute: async (snapshot) =>
          ok({ type: 'complete' as const, result: snapshot }),
      },
    },
  },
);
