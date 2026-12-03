import type { CellAddress } from '@inkibra/cell';
import { defineError, type ErrorDescriptorType } from '@inkibra/error-base';
import { err, ok, type Result } from 'neverthrow';
import type { tags } from 'typia/lib/module';
import type {
  WorkflowOutputContract,
  WorkflowSchema,
  WorkflowSchemaData,
} from './type-workflow-contract';
import {
  type StepApi,
  type StepWaitOptions,
  type WorkflowOutputClaim,
  type WorkflowOutputCorrelation,
} from './type-workflow';
import { JsonValue } from '@inkibra/api-base/json-value';

export type WorkflowOperationConfig = {
  deploymentId: string & tags.MinLength<1>;
  secret: string & tags.MinLength<1>;
  tokenLifetimeSeconds: number & tags.Type<'uint32'> & tags.Minimum<1>;
  timeoutMs: number & tags.Type<'uint32'> & tags.Minimum<1>;
};

export type WorkflowOperationOrigin = Pick<
  WorkflowOutputClaim['output'],
  | 'id'
  | 'workflowInstanceId'
  | 'workflowName'
  | 'workflowVersion'
  | 'correlation'
> & { address: CellAddress<'workflow' | 'construct'> };

export type WorkflowOperationInvocation = {
  deploymentId: WorkflowOperationConfig['deploymentId'];
  operation: WorkflowOutputClaim['output']['name'];
  origin: WorkflowOperationOrigin;
  ref: WorkflowOutputClaim['ref'];
  input: JsonValue;
};

export type WorkflowOperationFailureReason =
  'transport' | 'http' | 'invalid-result' | 'prior-uncheckpointed-dispatch';

export const WorkflowOperationError = defineError<
  'WORKFLOW_OPERATION_FAILED',
  {
    boundary:
      'input' | 'scope' | 'result' | 'checkpoint' | 'reply' | 'implementation';
  }
>('WORKFLOW_OPERATION_FAILED').message<'Workflow operation failed'>();
export type WorkflowOperationError = ErrorDescriptorType<
  typeof WorkflowOperationError
>;

export function workflowOperationFailure(
  boundary: WorkflowOperationError['data']['boundary'],
): WorkflowOperationError {
  return WorkflowOperationError.create('Workflow operation failed', {
    boundary,
  });
}

export type WorkflowOperation<
  N extends string,
  I extends JsonValue,
  R extends JsonValue,
> = {
  readonly name: N;
  readonly input: WorkflowSchema<I>;
  readonly result: WorkflowSchema<R>;
  readonly responseEvent: string;
  readonly replaySafe: boolean;
  readonly dispatchFailure: (
    input: I,
    reason: WorkflowOperationFailureReason,
  ) => R;
};

export function defineWorkflowOperation<
  const N extends string,
  I extends WorkflowSchema,
  R extends WorkflowSchema,
>(spec: {
  name: N;
  input: I & WorkflowSchema<WorkflowSchemaData<I>>;
  result: R & WorkflowSchema<WorkflowSchemaData<R>>;
  responseEvent: string;
  replaySafe: boolean;
  dispatchFailure: (
    input: NoInfer<WorkflowSchemaData<I>>,
    reason: WorkflowOperationFailureReason,
  ) => NoInfer<WorkflowSchemaData<R>>;
}): WorkflowOperation<N, WorkflowSchemaData<I>, WorkflowSchemaData<R>> {
  return spec;
}

/** Closed adapter: its input is the actual persisted/signed invocation boundary. */
export type WorkflowOperationBindingRuntime = {
  readonly name: WorkflowOperationInvocation['operation'];
  readonly output: WorkflowOutputContract;
  readonly replaySafe: boolean;
  readonly authorize: (
    invocation: WorkflowOperationInvocation,
  ) => Result<void, WorkflowOperationError>;
  readonly parseResult: (
    invocation: WorkflowOperationInvocation,
    body: unknown,
  ) => Result<JsonValue, WorkflowOperationError>;
  readonly dispatchFailure: (
    invocation: WorkflowOperationInvocation,
    reason: WorkflowOperationFailureReason,
  ) => Result<JsonValue, WorkflowOperationError>;
};

export type WorkflowOperationBinding<
  N extends string,
  I extends JsonValue,
  R extends JsonValue,
> = WorkflowOperationBindingRuntime & {
  readonly output: WorkflowOutputContract & {
    readonly schema: WorkflowSchema<I>;
    readonly response: WorkflowOutputContract['response'] & {
      readonly schema: WorkflowSchema<R>;
    };
  };
  readonly operation: WorkflowOperation<N, I, R>;
  readonly correlation: (input: I) => WorkflowOutputCorrelation;
  readonly acceptsResult: (input: I, result: R) => boolean;
};

export type WorkflowOperationBindings = Readonly<
  Record<string, WorkflowOperationBindingRuntime>
>;

/** Domain-owned identity reused by the workflow definition and its Bun registration. */
export type WorkflowOperationScope<
  O extends WorkflowOperationBindings = WorkflowOperationBindings,
> = {
  name: WorkflowOperationOrigin['workflowName'];
  version: WorkflowOperationOrigin['workflowVersion'];
  operations: O;
};

export function defineWorkflowOperationScope<
  const O extends WorkflowOperationBindings,
>(scope: WorkflowOperationScope<O>): WorkflowOperationScope<O> {
  return scope;
}

export function bindWorkflowOperation<
  N extends string,
  I extends JsonValue,
  R extends JsonValue,
>(
  operation: WorkflowOperation<N, I, R>,
  spec: {
    correlation: (input: NoInfer<I>) => WorkflowOutputCorrelation;
    scope: (
      input: NoInfer<I>,
      origin: WorkflowOperationOrigin,
    ) => Result<void, WorkflowOperationError>;
    acceptsResult: (input: NoInfer<I>, result: NoInfer<R>) => boolean;
  },
): WorkflowOperationBinding<N, I, R> {
  const readInput = (
    invocation: WorkflowOperationInvocation,
  ): Result<I, WorkflowOperationError> => {
    const input = operation.input.validate(invocation.input);
    if (!input.success || invocation.operation !== operation.name)
      return err(workflowOperationFailure('input'));
    const correlation = spec.correlation(input.data);
    if (
      invocation.origin.correlation.inputName !== correlation.inputName ||
      invocation.origin.correlation.token !== correlation.token ||
      invocation.ref.outputId !== invocation.origin.id
    )
      return err(workflowOperationFailure('scope'));
    return spec.scope(input.data, invocation.origin).map(() => input.data);
  };
  return {
    operation,
    name: operation.name,
    replaySafe: operation.replaySafe,
    output: {
      schema: operation.input,
      response: { name: operation.responseEvent, schema: operation.result },
      answers: {},
    },
    correlation: spec.correlation,
    acceptsResult: spec.acceptsResult,
    authorize: (invocation) => readInput(invocation).map(() => undefined),
    parseResult: (invocation, body) =>
      readInput(invocation).andThen((input) => {
        const result = operation.result.validate(body);
        if (!result.success || !spec.acceptsResult(input, result.data))
          return err(workflowOperationFailure('result'));
        return JsonValue.parse(result.data).mapErr(() =>
          workflowOperationFailure('result'),
        );
      }),
    dispatchFailure: (invocation, reason) =>
      readInput(invocation).andThen((input) => {
        const result = operation.result.validate(
          operation.dispatchFailure(input, reason),
        );
        if (!result.success || !spec.acceptsResult(input, result.data))
          return err(workflowOperationFailure('result'));
        return JsonValue.parse(result.data).mapErr(() =>
          workflowOperationFailure('result'),
        );
      }),
  };
}

export async function emitWorkflowOperation<
  N extends string,
  I extends JsonValue,
  R extends JsonValue,
>(
  step: Pick<StepApi, 'emitOutput'>,
  binding: WorkflowOperationBinding<N, I, R>,
  input: NoInfer<I>,
): Promise<Result<void, WorkflowOperationError>> {
  const validated = binding.operation.input.validate(input);
  if (!validated.success) return err(workflowOperationFailure('input'));
  const payload = JsonValue.parse(validated.data).mapErr(() =>
    workflowOperationFailure('input'),
  );
  if (payload.isErr()) return err(payload.error);
  await step.emitOutput(
    binding.name,
    payload.value,
    binding.correlation(input),
  );
  return ok(undefined);
}

export function decodeWorkflowOperationResult<
  N extends string,
  I extends JsonValue,
  R extends JsonValue,
>(
  binding: WorkflowOperationBinding<N, I, R>,
  input: NoInfer<I>,
  payload: unknown,
): Result<R, WorkflowOperationError> {
  const result = binding.operation.result.validate(payload);
  return result.success && binding.acceptsResult(input, result.data)
    ? ok(result.data)
    : err(workflowOperationFailure('result'));
}

export async function waitForWorkflowOperation<
  N extends string,
  I extends JsonValue,
  R extends JsonValue,
>(
  step: Pick<StepApi, 'waitForAny'>,
  binding: WorkflowOperationBinding<N, I, R>,
  input: NoInfer<I>,
  options: Omit<StepWaitOptions, 'tokens'>,
): Promise<
  Result<
    { status: 'timed-out' } | { status: 'received'; result: R },
    WorkflowOperationError
  >
> {
  const token = binding.correlation(input).token;
  const reply = await step.waitForAny({
    ...options,
    tokens: [token],
  });
  if (reply.timedOut) return ok({ status: 'timed-out' });
  if (reply.token !== token) return err(workflowOperationFailure('reply'));
  return decodeWorkflowOperationResult(binding, input, reply.payload).map(
    (result) => ({ status: 'received' as const, result }),
  );
}

/** Re-run an operation whose result reports `status: 'retryable-failure'`. */
export type WorkflowOperationRetry = {
  attempts: number & tags.Type<'uint32'> & tags.Minimum<1>;
  delay: string | number;
};

export type WorkflowOperationRunOptions = {
  retry?: WorkflowOperationRetry;
  /**
   * How long one attempt waits for its reply. Delivery dead-letters an output
   * it cannot apply without replying, so without a timeout that reply never
   * comes. A timed-out attempt is retried like a retryable failure; after the
   * last attempt the run gets `reply`. Default: wait indefinitely.
   */
  timeout?: string | number;
};

/**
 * An operation input, or one built per attempt. Retried inputs must differ per
 * attempt (their reply token is the correlation), so retries take a builder.
 */
export type WorkflowOperationAttemptInput<I extends JsonValue> =
  I | ((attempt: number) => I);

type WorkflowOperationEngine = Pick<
  StepApi,
  'emitOutput' | 'waitForAny' | 'waitForAll' | 'sleep'
>;

function attemptInput<I extends JsonValue>(
  input: WorkflowOperationAttemptInput<I>,
  attempt: number,
): I {
  return typeof input === 'function' ? input(attempt) : input;
}

function retryable(result: { readonly status: string }): boolean {
  return result.status === 'retryable-failure';
}

/** Emit an operation and wait for its reply, retrying retryable failures. */
export async function runWorkflowOperation<
  N extends string,
  I extends JsonValue,
  R extends JsonValue & { readonly status: string },
>(
  step: WorkflowOperationEngine,
  binding: WorkflowOperationBinding<N, I, R>,
  input: WorkflowOperationAttemptInput<NoInfer<I>>,
  options: WorkflowOperationRunOptions = {},
): Promise<Result<R, WorkflowOperationError>> {
  const attempts = options.retry?.attempts ?? 1;
  if (attempts > 1 && typeof input !== 'function')
    return err(workflowOperationFailure('input'));
  let last: R | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const operation = attemptInput(input, attempt);
    const token = binding.correlation(operation).token;
    if (attempt > 1 && options.retry !== undefined)
      await step.sleep(
        `operation-retry:${binding.name}:${token}`,
        options.retry.delay,
      );
    const emitted = await emitWorkflowOperation(step, binding, operation);
    if (emitted.isErr()) return err(emitted.error);
    const reply = await waitForWorkflowOperation(step, binding, operation, {
      name: `operation:${binding.name}:${token}`,
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    if (reply.isErr()) return err(reply.error);
    if (reply.value.status === 'timed-out') {
      // An earlier retryable result is not this attempt's answer.
      last = undefined;
      continue;
    }
    last = reply.value.result;
    if (!retryable(last)) return ok(last);
  }
  return last === undefined ? err(workflowOperationFailure('reply')) : ok(last);
}

/**
 * Emit one operation per input, wait for every reply, and retry the retryable
 * (or, after `timeout`, unanswered) ones together. Results keep the order of
 * `inputs`.
 */
export async function runWorkflowOperations<
  N extends string,
  I extends JsonValue,
  R extends JsonValue & { readonly status: string },
>(
  step: WorkflowOperationEngine,
  binding: WorkflowOperationBinding<N, I, R>,
  inputs: readonly WorkflowOperationAttemptInput<NoInfer<I>>[],
  options: WorkflowOperationRunOptions & { name: string },
): Promise<Result<R[], WorkflowOperationError>> {
  const attempts = options.retry?.attempts ?? 1;
  if (attempts > 1 && inputs.some((input) => typeof input !== 'function'))
    return err(workflowOperationFailure('input'));
  const results = new Map<number, R>();
  let pending = inputs.map((input, index) => ({ index, input }));
  for (let attempt = 1; attempt <= attempts && pending.length > 0; attempt++) {
    if (attempt > 1 && options.retry !== undefined)
      await step.sleep(`${options.name}:retry:${attempt}`, options.retry.delay);
    const remaining = new Map<
      WorkflowOutputCorrelation['token'],
      { index: number; operation: I }
    >();
    for (const { index, input } of pending) {
      const operation = attemptInput(input, attempt);
      const emitted = await emitWorkflowOperation(step, binding, operation);
      if (emitted.isErr()) return err(emitted.error);
      remaining.set(binding.correlation(operation).token, {
        index,
        operation,
      });
    }
    // One wait for every reply: the instance stays waiting until the last
    // arrives, so replies delivered back to back are all admitted.
    const replies = await step.waitForAll({
      name: `${options.name}:${attempt}`,
      tokens: [...remaining.keys()],
      ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    });
    if (replies.payloads === undefined)
      return err(workflowOperationFailure('reply'));
    const retry: typeof pending = [];
    for (const [token, selected] of remaining) {
      const payload = replies.payloads[token];
      if (payload === undefined) {
        // Only a timed-out wait leaves replies missing: ask again.
        if (!replies.timedOut) return err(workflowOperationFailure('reply'));
        results.delete(selected.index);
        const input = inputs[selected.index];
        if (input !== undefined) retry.push({ index: selected.index, input });
        continue;
      }
      const result = decodeWorkflowOperationResult(
        binding,
        selected.operation,
        payload,
      );
      if (result.isErr()) return err(result.error);
      results.set(selected.index, result.value);
      const input = inputs[selected.index];
      if (retryable(result.value) && input !== undefined)
        retry.push({ index: selected.index, input });
    }
    pending = retry.sort((left, right) => left.index - right.index);
  }
  const ordered: R[] = [];
  for (let index = 0; index < inputs.length; index++) {
    const result = results.get(index);
    if (result === undefined) return err(workflowOperationFailure('reply'));
    ordered.push(result);
  }
  return ok(ordered);
}

export type WorkflowOperationStepApi = {
  runOperation: <
    N extends string,
    I extends JsonValue,
    R extends JsonValue & { readonly status: string },
  >(
    binding: WorkflowOperationBinding<N, I, R>,
    input: WorkflowOperationAttemptInput<NoInfer<I>>,
    options?: WorkflowOperationRunOptions,
  ) => Promise<Result<R, WorkflowOperationError>>;
  runOperations: <
    N extends string,
    I extends JsonValue,
    R extends JsonValue & { readonly status: string },
  >(
    binding: WorkflowOperationBinding<N, I, R>,
    inputs: readonly WorkflowOperationAttemptInput<NoInfer<I>>[],
    options: WorkflowOperationRunOptions & { name: string },
  ) => Promise<Result<R[], WorkflowOperationError>>;
  emitOperation: <N extends string, I extends JsonValue, R extends JsonValue>(
    binding: WorkflowOperationBinding<N, I, R>,
    input: NoInfer<I>,
  ) => Promise<Result<void, WorkflowOperationError>>;
  waitForOperation: <
    N extends string,
    I extends JsonValue,
    R extends JsonValue,
  >(
    binding: WorkflowOperationBinding<N, I, R>,
    input: NoInfer<I>,
    options: Omit<StepWaitOptions, 'tokens'>,
  ) => Promise<
    Result<
      { status: 'timed-out' } | { status: 'received'; result: R },
      WorkflowOperationError
    >
  >;
};
