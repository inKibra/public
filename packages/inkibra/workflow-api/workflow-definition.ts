import type { CellAddress, CellAddressError } from '@inkibra/cell';
import {
  emitWorkflowOperation,
  runWorkflowOperation,
  runWorkflowOperations,
  waitForWorkflowOperation,
  workflowOperationFailure,
} from './type-workflow-operation';
import { err, ok, type Result } from 'neverthrow';
import { registerWorkflow } from './registry';
import {
  workflowRuntimeStart,
  type CheckedFunctionWorkflowDefinition,
  type CheckedStageWorkflowDefinition,
} from './workflow-execution';
import type {
  FunctionWorkflowDefinition,
  RuntimeContext,
  StageWorkflowContract,
  StageWorkflowDefinition,
  StepApi,
  WorkflowEvent,
  WorkflowActionableOutputInput,
  StageResult,
} from './type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';
import {
  validateWorkflowPayload,
  WorkflowValidationError,
  workflowEventToken,
  type FunctionWorkflowHandlerFor,
  type ProtocolStepApi,
  type WorkflowCompletionFor,
  type WorkflowContract,
  type WorkflowDeliveredToken,
  type WorkflowInputFor,
  type WorkflowOutputArguments,
  type WorkflowSchema,
  type WorkflowSchemaData,
  type WorkflowTypedToken,
  type WorkflowEventFor,
  type StageProtocolContext,
  type StageProtocolEvents,
  type StageResultFor,
  type WorkflowActionableOutputFor,
  type WorkflowAnswer,
  type WorkflowOutputContract,
} from './type-workflow-contract';

type AnswerEventContract<O extends WorkflowOutputContract> =
  keyof O['answers'] extends never
    ? unknown
    : WorkflowAnswer<O> extends WorkflowSchemaData<O['response']['schema']>
      ? WorkflowSchemaData<O['response']['schema']> extends WorkflowAnswer<O>
        ? unknown
        : never
      : never;
export type ExecutableWorkflowContract<C extends WorkflowContract> = C & {
  input: WorkflowSchema<WorkflowInputFor<C>>;
  completion: WorkflowSchema<WorkflowCompletionFor<C>>;
  outputs: {
    [K in keyof C['outputs']]: C['outputs'][K] &
      AnswerEventContract<NoInfer<C['outputs'][K]>> & {
        response: C['events'][keyof C['events']];
      };
  };
};
export type WorkflowPlacement<C extends WorkflowContract> = {
  placement?: (
    input: WorkflowInputFor<C>,
  ) => Result<CellAddress, CellAddressError>;
};
function executionContract(spec: WorkflowContract): WorkflowContract {
  if (spec.operations === undefined) return spec;
  const events = { ...spec.events };
  const outputs = { ...spec.outputs };
  for (const operation of Object.values(spec.operations)) {
    if (outputs[operation.name] !== undefined)
      throw new Error('Workflow operation duplicates an output name.');
    const response =
      events[operation.output.response.name] ?? operation.output.response;
    if (response.schema !== operation.output.response.schema)
      throw new Error('Workflow operation reply has a different event schema.');
    events[response.name] = response;
    outputs[operation.name] = { ...operation.output, response };
  }
  const contract = { ...spec, events, outputs };
  assertContractOwners(contract);
  return contract;
}
function assertContractOwners(contract: WorkflowContract): void {
  for (const eventName in contract.events) {
    if (contract.events[eventName]?.name !== eventName)
      throw new Error(
        'Workflow event map key differs from its declared event name.',
      );
  }
  for (const output of Object.values(contract.outputs)) {
    if (!Object.values(contract.events).includes(output.response))
      throw new Error(
        'Workflow output response is not owned by its selected event map.',
      );
  }
}
function invalid(
  contract: WorkflowContract,
  boundary: string,
  expected: string,
): WorkflowValidationError {
  return WorkflowValidationError.create(
    'Workflow payload failed its selected owner schema',
    {
      workflowName: contract.name,
      workflowVersion: contract.version,
      boundary,
      errors: [{ path: '$', expected, value: undefined }],
    },
  );
}
function protocolOutput<C extends WorkflowContract>(
  contract: C,
  args: WorkflowOutputArguments<C>,
): Result<WorkflowActionableOutputFor<C>, WorkflowValidationError> {
  const [name, payload, correlation] = args;
  const output = contract.outputs[name];
  if (
    output === undefined ||
    output.response !== correlation.token.event ||
    output.response.name !== correlation.inputName
  ) {
    return err(
      invalid(
        contract,
        `output:${name}`,
        'selected output and response event correlation',
      ),
    );
  }
  return validateWorkflowPayload(
    contract,
    `output:${name}`,
    output.schema,
    payload,
  ).map((value) => {
    // Owner construction: selected output schema validated the payload and correlation.
    return {
      kind: 'actionable',
      name,
      payload: value,
      correlation: {
        inputName: correlation.inputName,
        token: correlation.token.token,
      },
    } as WorkflowActionableOutputFor<C>;
  });
}
function protocolStep<C extends WorkflowContract>(
  contract: C,
  engine: StepApi,
): ProtocolStepApi<C> {
  async function wait<
    const T extends readonly WorkflowTypedToken<WorkflowEventFor<C>>[],
  >(
    options: { name: string; tokens: T; timeout?: string | number },
    mode: 'any' | 'all',
  ): Promise<
    Result<
      { timedOut: true } | WorkflowDeliveredToken<T[number]>,
      WorkflowValidationError
    >
  > {
    for (const token of options.tokens) {
      if (
        !Object.values(contract.events).includes(token.event) &&
        !Object.values(contract.operations ?? {}).some(
          (operation) => operation.output.response === token.event,
        )
      )
        return err(
          invalid(
            contract,
            `wait:${options.name}`,
            'tokens owned by the selected event map',
          ),
        );
    }
    const engineOptions = {
      ...options,
      tokens: options.tokens.map((token) => token.token),
    };
    const delivered = await (mode === 'any'
      ? engine.waitForAny(engineOptions)
      : engine.waitForAll(engineOptions));
    if (delivered.timedOut) return ok({ timedOut: true });
    const selected = options.tokens.find(
      (token) => token.token === delivered.token,
    );
    if (selected === undefined)
      return err(
        invalid(
          contract,
          `wait:${options.name}`,
          'recorded delivery matching a selected event token',
        ),
      );
    return validateWorkflowPayload(
      contract,
      `wait:${selected.event.name}`,
      selected.event.schema,
      delivered.payload,
    ).map((payload) => {
      // Owner construction after validating the selected event payload.
      return {
        timedOut: false,
        token: selected.token,
        eventName: selected.event.name,
        payload,
      } as WorkflowDeliveredToken<T[number]>;
    });
  }
  return {
    sleep: engine.sleep,
    run: async (options, fn) => {
      const validated = options.schema.validate(await engine.run(options, fn));
      if (!validated.success)
        return engine.fail({
          type: 'failure',
          reason: 'Durable step result failed its selected schema',
        });
      return validated.data;
    },
    fail: engine.fail,
    waitForEvent: (event, options) => engine.waitForEvent(event, options),
    emitOperation: (binding, input) => {
      if (!Object.values(contract.operations ?? {}).includes(binding))
        return Promise.resolve(err(workflowOperationFailure('scope')));
      return emitWorkflowOperation(engine, binding, input);
    },
    waitForOperation: (binding, input, options) => {
      if (!Object.values(contract.operations ?? {}).includes(binding))
        return Promise.resolve(err(workflowOperationFailure('scope')));
      return waitForWorkflowOperation(engine, binding, input, options);
    },
    runOperation: (binding, input, options) => {
      if (!Object.values(contract.operations ?? {}).includes(binding))
        return Promise.resolve(err(workflowOperationFailure('scope')));
      return runWorkflowOperation(engine, binding, input, options);
    },
    runOperations: (binding, inputs, options) => {
      if (!Object.values(contract.operations ?? {}).includes(binding))
        return Promise.resolve(err(workflowOperationFailure('scope')));
      return runWorkflowOperations(engine, binding, inputs, options);
    },
    startWorkflow: async (workflow, input, options) => {
      const validated = validateWorkflowPayload(
        workflow.contract,
        'child-input',
        workflow.contract.input,
        input,
      );
      if (validated.isErr()) return err(validated.error);
      return engine.startWorkflow({
        workflowName: workflow.name,
        workflowVersion: workflow.version,
        input: validated.value,
        instanceId: options.instanceId,
      });
    },
    emitOutput: async (...args) => {
      const output = protocolOutput(contract, args);
      if (output.isErr()) return err(output.error);
      await engine.emitOutput(
        output.value.name,
        output.value.payload,
        output.value.correlation,
      );
      return ok(undefined);
    },
    waitForAny: (options) => wait(options, 'any'),
    waitForAll: (options) => wait(options, 'all'),
  };
}
export function workflow<const C extends WorkflowContract>(
  spec: ExecutableWorkflowContract<C>,
  handler: FunctionWorkflowHandlerFor<NoInfer<C>>,
  options?: WorkflowPlacement<NoInfer<C>>,
): FunctionWorkflowDefinition<C> {
  assertContractOwners(spec);
  const contract = executionContract(spec);
  const placement = options?.placement;
  const inputSchema: WorkflowSchema<WorkflowInputFor<C>> = spec.input;
  const completionSchema: WorkflowSchema<WorkflowCompletionFor<C>> =
    spec.completion;
  const execution: CheckedFunctionWorkflowDefinition = {
    kind: 'function',
    name: spec.name,
    version: spec.version,
    contract,
    placement:
      placement === undefined
        ? undefined
        : (raw) =>
            validateWorkflowPayload(
              spec,
              'placement',
              inputSchema,
              raw,
            ).andThen((input) => placement(input)),
    validateAdmissionPlacement:
      placement === undefined
        ? undefined
        : (raw, address) => {
            const input = inputSchema.validate(raw);
            return input.success
              ? placement(input.data).map((expected) => expected === address)
              : ok(false);
          },
    start: async (runtime, raw, options) => {
      const input = validateWorkflowPayload(spec, 'start', inputSchema, raw);
      return input.isErr()
        ? err(input.error)
        : runtime[workflowRuntimeStart](execution, input.value, options);
    },
    execute: async (raw, engine) => {
      const input = validateWorkflowPayload(
        spec,
        'handler-input',
        inputSchema,
        raw,
      );
      if (input.isErr()) return err(input.error);
      const result = await handler({
        instanceId: engine.instanceId,
        input: input.value,
        step: protocolStep<C>(spec, engine),
        events: spec.events,
      });
      return result.andThen((value) =>
        validateWorkflowPayload(spec, 'completion', completionSchema, value),
      );
    },
  };
  const definition: FunctionWorkflowDefinition<C> = {
    kind: 'function',
    name: spec.name,
    version: spec.version,
    contract: spec,
    start: (runtime, input, options) =>
      execution.start(runtime, input, options),
  };
  registerWorkflow(definition, execution);
  return definition;
}
export type StageWorkflowImplementation<C extends StageWorkflowContract> = {
  initialize: (input: WorkflowInputFor<C>) => WorkflowSchemaData<C['snapshot']>;
  events: {
    [K in keyof C['events']]: (
      snapshot: WorkflowSchemaData<C['snapshot']>,
    ) => string;
  };
  stages: Readonly<
    Record<
      string,
      {
        execute: (
          snapshot: WorkflowSchemaData<C['snapshot']>,
          context: StageProtocolContext<C>,
        ) => Promise<Result<StageResultFor<C>, WorkflowValidationError>>;
      }
    >
  >;
};
function stageProtocolEvents<C extends StageWorkflowContract>(
  spec: C,
  implementation: StageWorkflowImplementation<C>,
  engine: RuntimeContext<JsonValue>,
): Result<StageProtocolEvents<C>, WorkflowValidationError> {
  const events: Record<
    string,
    {
      token: (
        snapshot: WorkflowSchemaData<C['snapshot']>,
      ) => WorkflowTypedToken;
      received: () => Array<
        Pick<WorkflowEvent, 'id' | 'sequence' | 'timestamp' | 'payload'>
      >;
    }
  > = {};
  for (const name in implementation.events) {
    const descriptor = spec.events[name];
    const capture = implementation.events[name];
    const source = engine.events[name];
    if (descriptor === undefined || source === undefined)
      return err(
        invalid(spec, `stage-event:${name}`, 'selected runtime event owner'),
      );
    const receipts: Array<
      Pick<WorkflowEvent, 'id' | 'sequence' | 'timestamp' | 'payload'>
    > = [];
    for (const receipt of source.received()) {
      const payload = validateWorkflowPayload(
        spec,
        `stage-event:${name}`,
        descriptor.schema,
        receipt.payload,
      );
      if (payload.isErr()) return err(payload.error);
      receipts.push({
        id: receipt.id,
        sequence: receipt.sequence,
        timestamp: receipt.timestamp,
        payload: payload.value,
      });
    }
    events[name] = {
      token: (snapshot) => workflowEventToken(descriptor, capture(snapshot)),
      received: () => receipts,
    };
  }
  // Owner construction: every declared entry and every receipt passed its selected validator.
  return ok(events as StageProtocolEvents<C>);
}
export function defineWorkflow<const C extends StageWorkflowContract>(
  spec: ExecutableWorkflowContract<C> & {
    snapshot: WorkflowSchema<WorkflowSchemaData<C['snapshot']>>;
  },
  implementation: StageWorkflowImplementation<NoInfer<C>>,
): StageWorkflowDefinition<C> {
  assertContractOwners(spec);
  const inputSchema: WorkflowSchema<WorkflowInputFor<C>> = spec.input;
  const snapshotSchema: WorkflowSchema<WorkflowSchemaData<C['snapshot']>> =
    spec.snapshot;
  const stages: Record<
    string,
    CheckedStageWorkflowDefinition['stages'][string]
  > = {};
  for (const [name, stage] of Object.entries(implementation.stages)) {
    stages[name] = {
      execute: async (raw, engine) => {
        const snapshot = validateWorkflowPayload(
          spec,
          `snapshot:${name}`,
          snapshotSchema,
          raw,
        );
        if (snapshot.isErr()) return err(snapshot.error);
        const events = stageProtocolEvents<C>(spec, implementation, engine);
        if (events.isErr()) return err(events.error);
        const context: StageProtocolContext<C> = {
          instanceId: engine.instanceId,
          stageExecutionId: engine.stageExecutionId,
          events: events.value,
          output: (...args) => protocolOutput<C>(spec, args),
          cancelWorkflow: engine.cancelWorkflow,
          isWorkflowInstalled: engine.isWorkflowInstalled,
          startWorkflow: ({ notify, ...child }) => {
            if (
              notify !== undefined &&
              !Object.values(spec.events).includes(notify.event)
            )
              return Promise.resolve(
                err(
                  invalid(
                    spec,
                    `child:${child.instanceId}`,
                    'notification token owned by the selected event map',
                  ),
                ),
              );
            return engine.startWorkflow({
              ...child,
              ...(notify === undefined
                ? {}
                : {
                    notify: {
                      eventName: notify.event.name,
                      token: notify.token,
                    },
                  }),
            });
          },
        };
        const executed = await stage.execute(snapshot.value, context);
        if (executed.isErr()) return err(executed.error);
        const result = executed.value;
        let outputs: WorkflowActionableOutputInput[] | undefined;
        if (result.outputs !== undefined) {
          outputs = [];
          for (const output of result.outputs) {
            const selected = spec.outputs[output.name];
            if (
              selected === undefined ||
              selected.response.name !== output.correlation.inputName
            )
              return err(
                invalid(
                  spec,
                  `output:${output.name}`,
                  'selected output response correlation',
                ),
              );
            const payload = validateWorkflowPayload(
              spec,
              `output:${output.name}`,
              selected.schema,
              output.payload,
            );
            if (payload.isErr()) return err(payload.error);
            outputs.push({ ...output, payload: payload.value });
          }
        }
        if (result.type === 'complete') {
          return validateWorkflowPayload(
            spec,
            'completion',
            spec.completion,
            result.result,
          ).map((value): StageResult<JsonValue> => ({
            ...result,
            result: value,
            outputs,
          }));
        }
        if (result.type === 'failure') return ok({ ...result, outputs });
        const next = validateWorkflowPayload(
          spec,
          'snapshot-production',
          snapshotSchema,
          result.snapshot,
        );
        if (next.isErr()) return err(next.error);
        if (result.type === 'waitFor' && result.timeout !== undefined) {
          const timeoutSnapshot = validateWorkflowPayload(
            spec,
            'timeout-snapshot-production',
            snapshotSchema,
            result.timeout.snapshot,
          );
          if (timeoutSnapshot.isErr()) return err(timeoutSnapshot.error);
          return ok({
            ...result,
            snapshot: next.value,
            timeout: { ...result.timeout, snapshot: timeoutSnapshot.value },
            outputs,
          });
        }
        return ok({ ...result, snapshot: next.value, outputs });
      },
    };
  }
  const execution: CheckedStageWorkflowDefinition = {
    kind: 'stage',
    name: spec.name,
    version: spec.version,
    contract: executionContract(spec),
    snapshot: spec.snapshot,
    history: spec.history,
    stages,
    start: async (runtime, raw, options) => {
      const input = validateWorkflowPayload(spec, 'start', inputSchema, raw);
      return input.isErr()
        ? err(input.error)
        : runtime[workflowRuntimeStart](execution, input.value, options);
    },
    initialize: (raw) =>
      validateWorkflowPayload(spec, 'initial-input', inputSchema, raw).andThen(
        (input) =>
          validateWorkflowPayload(
            spec,
            'initial-snapshot',
            snapshotSchema,
            implementation.initialize(input),
          ),
      ),
  };
  const definition: StageWorkflowDefinition<C> = {
    kind: 'stage',
    name: spec.name,
    version: spec.version,
    contract: spec,
    start: (runtime, input, options) =>
      execution.start(runtime, input, options),
  };
  registerWorkflow(definition, execution);
  return definition;
}
