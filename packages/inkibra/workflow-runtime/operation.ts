import { toIsoDateTime } from '@inkibra/api-base/constants/timestamp';
import {
  workflowOperationFailure,
  type ExternalWorkflowOutputConsumer,
  type WorkflowContract,
  type WorkflowOperation,
  type WorkflowOperationBindingRuntime,
  type WorkflowOperationConfig,
  type WorkflowOperationError,
  type WorkflowOperationFailureReason,
  type WorkflowOperationInvocation,
  type WorkflowOutputAfterCheckpointClaim,
  type WorkflowOutputConsumer,
  type WorkflowRuntime,
} from '@inkibra/workflow-api';
import { JsonValue } from '@inkibra/api-base/json-value';
import { validateWorkflowOperationInvocation } from '@inkibra/workflow-api/type-workflow-operation.schemas';
import { err, ok, type Result, type ResultAsync } from 'neverthrow';

export type WorkflowOperationDefinition = Pick<
  WorkflowContract,
  'name' | 'version' | 'operations'
>;

export type WorkflowOperationResolver = {
  resolve: (
    invocation: WorkflowOperationInvocation,
  ) => Result<WorkflowOperationBindingRuntime, WorkflowOperationError>;
  accepts: (
    workflowName: WorkflowOperationInvocation['origin']['workflowName'],
    workflowVersion: WorkflowOperationInvocation['origin']['workflowVersion'],
    operation: WorkflowOperationInvocation['operation'],
  ) => boolean;
};

export function createWorkflowOperationResolver(args: {
  deploymentId: WorkflowOperationConfig['deploymentId'];
  workflows: Iterable<WorkflowOperationDefinition>;
}): WorkflowOperationResolver {
  const workflows = new Map<
    WorkflowOperationDefinition['name'],
    Map<
      WorkflowOperationDefinition['version'],
      Map<
        WorkflowOperationInvocation['operation'],
        WorkflowOperationBindingRuntime
      >
    >
  >();
  for (const workflow of args.workflows) {
    let versions = workflows.get(workflow.name);
    if (!versions) {
      versions = new Map();
      workflows.set(workflow.name, versions);
    }
    const operations = new Map<
      WorkflowOperationInvocation['operation'],
      WorkflowOperationBindingRuntime
    >();
    for (const binding of Object.values(workflow.operations ?? {})) {
      if (operations.has(binding.name))
        throw new Error('Duplicate installed workflow operation');
      operations.set(binding.name, binding);
    }
    if (versions.has(workflow.version))
      throw new Error('Duplicate installed workflow operation scope');
    versions.set(workflow.version, operations);
  }
  return {
    accepts: (name, version, operation) =>
      workflows.get(name)?.get(version)?.has(operation) === true,
    resolve: (invocation) => {
      if (invocation.deploymentId !== args.deploymentId)
        return err(workflowOperationFailure('scope'));
      const binding = workflows
        .get(invocation.origin.workflowName)
        ?.get(invocation.origin.workflowVersion)
        ?.get(invocation.operation);
      if (!binding) return err(workflowOperationFailure('scope'));
      return binding.authorize(invocation).map(() => binding);
    },
  };
}

export type WorkflowOperationImplementation = {
  readonly name: WorkflowOperationInvocation['operation'];
  readonly execute: (
    invocation: WorkflowOperationInvocation,
  ) => Promise<Result<JsonValue, WorkflowOperationError>>;
};

export function bindWorkflowOperationImplementation<
  N extends string,
  I extends JsonValue,
  R extends JsonValue,
  E,
>(
  operation: WorkflowOperation<N, I, R>,
  implementation: (
    input: NoInfer<I>,
    invocation: WorkflowOperationInvocation,
  ) => ResultAsync<NoInfer<R>, E>,
  onError: (error: E) => WorkflowOperationError,
): WorkflowOperationImplementation {
  return {
    name: operation.name,
    async execute(invocation) {
      const input = operation.input.validate(invocation.input);
      if (!input.success || invocation.operation !== operation.name)
        return err(workflowOperationFailure('input'));
      const executed = await implementation(input.data, invocation).mapErr(
        onError,
      );
      if (executed.isErr()) return err(executed.error);
      const result = operation.result.validate(executed.value);
      if (!result.success) return err(workflowOperationFailure('result'));
      return JsonValue.parse(result.data).mapErr(() =>
        workflowOperationFailure('result'),
      );
    },
  };
}

export type WorkflowOperationExecutor = {
  execute: (
    invocation: WorkflowOperationInvocation,
  ) => Promise<Result<JsonValue, WorkflowOperationError>>;
};

export function createWorkflowOperationExecutor(args: {
  resolver: WorkflowOperationResolver;
  implementations: Iterable<WorkflowOperationImplementation>;
}): WorkflowOperationExecutor {
  const implementations = new Map<
    WorkflowOperationImplementation['name'],
    WorkflowOperationImplementation
  >();
  for (const implementation of args.implementations) {
    if (implementations.has(implementation.name))
      throw new Error('Duplicate workflow operation implementation');
    implementations.set(implementation.name, implementation);
  }
  return {
    async execute(invocation) {
      const binding = args.resolver.resolve(invocation);
      if (binding.isErr()) return err(binding.error);
      const implementation = implementations.get(invocation.operation);
      if (!implementation)
        return err(workflowOperationFailure('implementation'));
      const result = await implementation.execute(invocation);
      return result.andThen((body) =>
        binding.value.parseResult(invocation, body),
      );
    },
  };
}

/** The host transport authenticates the exact invocation before sending it to the implementation host. */
export type WorkflowOperationTransport = {
  invoke: (
    invocation: WorkflowOperationInvocation,
  ) => ResultAsync<
    unknown,
    Exclude<WorkflowOperationFailureReason, 'prior-uncheckpointed-dispatch'>
  >;
};

export type WorkflowOperationOutputConsumerOptions = {
  address: WorkflowOperationInvocation['origin']['address'];
  deploymentId: WorkflowOperationConfig['deploymentId'];
  delivery: Pick<
    WorkflowOutputConsumer,
    'consumerId' | 'route' | 'leaseMs' | 'maxAttempts' | 'retryDelayMs'
  >;
  resolver: WorkflowOperationResolver;
  transport: WorkflowOperationTransport;
  emitReply: WorkflowRuntime['emitEventToInstanceAndReport'];
};

export function createWorkflowOperationOutputConsumer(
  args: WorkflowOperationOutputConsumerOptions,
): ExternalWorkflowOutputConsumer {
  const invocationFor = (
    claim: WorkflowOutputAfterCheckpointClaim,
  ): Result<WorkflowOperationInvocation, WorkflowOperationError> => {
    const validation = validateWorkflowOperationInvocation({
      operation: claim.output.name,
      deploymentId: args.deploymentId,
      origin: {
        address: args.address,
        id: claim.output.id,
        workflowInstanceId: claim.output.workflowInstanceId,
        workflowName: claim.output.workflowName,
        workflowVersion: claim.output.workflowVersion,
        correlation: claim.output.correlation,
      },
      ref: claim.ref,
      input: claim.output.payload,
    });
    return validation.success
      ? ok(validation.data)
      : err(workflowOperationFailure('input'));
  };
  return {
    application: 'external',
    ...args.delivery,
    acceptsOutput: (output) =>
      output.kind === 'actionable' &&
      args.resolver.accepts(
        output.workflowName,
        output.workflowVersion,
        output.name,
      ),
    async apply(claim) {
      const invocation = invocationFor(claim);
      if (invocation.isErr()) return err(invocation.error);
      const resolved = args.resolver.resolve(invocation.value);
      if (resolved.isErr()) return err(resolved.error);
      const binding = resolved.value;
      let result: Result<JsonValue, WorkflowOperationError>;
      // A failed attempt may have executed remotely without recording a checkpoint.
      // Non-replay-safe operations return the owner's uncertainty result instead.
      if (!binding.replaySafe && claim.output.attempts.failed.length > 0) {
        result = binding.dispatchFailure(
          invocation.value,
          'prior-uncheckpointed-dispatch',
        );
      } else {
        const dispatched = await args.transport.invoke(invocation.value);
        result = dispatched.isErr()
          ? binding.dispatchFailure(invocation.value, dispatched.error)
          : binding
              .parseResult(invocation.value, dispatched.value)
              .orElse(() =>
                binding.dispatchFailure(invocation.value, 'invalid-result'),
              );
      }
      return result.map((data) => ({
        appliedAt: toIsoDateTime(new Date()),
        data,
      }));
    },
    async afterCheckpoint(claim, checkpoint) {
      const invocation = invocationFor(claim);
      if (invocation.isErr()) return err(invocation.error);
      const resolved = args.resolver.resolve(invocation.value);
      if (resolved.isErr()) return err(resolved.error);
      if (checkpoint.outputId !== claim.output.id)
        return err(workflowOperationFailure('checkpoint'));
      const result = resolved.value.parseResult(
        invocation.value,
        checkpoint.data,
      );
      if (result.isErr()) return err(result.error);
      const reply = await args.emitReply({
        instanceId: claim.output.workflowInstanceId,
        workflowName: claim.output.workflowName,
        workflowVersion: claim.output.workflowVersion,
        eventName: claim.output.correlation.inputName,
        token: claim.output.correlation.token,
        payload: result.value,
      });
      if (reply.isErr()) return err(reply.error);
      return reply.value.status === 'delivered' ||
        reply.value.status === 'observed-equivalent' ||
        reply.value.status === 'cancelled'
        ? ok(undefined)
        : err(workflowOperationFailure('reply'));
    },
  };
}
