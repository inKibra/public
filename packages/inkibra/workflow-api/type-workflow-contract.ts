import { validateWorkflowNeverCompletion } from './type-workflow.schemas';
import type {
  WorkflowBoundSchemaEvent,
  WorkflowEventAdmissionPolicy,
  WorkflowEventWaitResult,
  WorkflowRetentionPolicy,
} from './type-workflow-admission';
import type {
  WorkflowOperationBindings,
  WorkflowOperationStepApi,
} from './type-workflow-operation';
import { defineError, type ErrorDescriptorType } from '@inkibra/error-base';
import { err, ok, type Result } from 'neverthrow';
import type { IJsonSchemaUnit, IValidation } from 'typia/lib/module';
import type { JsonObject } from '@inkibra/api-base/json-value';
import type {
  RuntimeContext,
  StageResult,
  StageWorkflowContract,
  StepApi,
  StepRunOptions,
  WorkflowEvent,
  WorkflowChildStart,
  WorkflowDefinitionCarrier,
  WorkflowEventToken,
  WorkflowInstance,
} from './type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';

export type WorkflowSchema<T extends JsonValue = JsonValue> = {
  readonly validate: (input: unknown) => IValidation<T>;
  readonly jsonSchema:
    | IJsonSchemaUnit<'3.1', T>
    | { readonly kind: 'runtime-json-schema'; readonly document: JsonObject };
};
export type WorkflowSchemaData<S extends WorkflowSchema> = Extract<
  ReturnType<S['validate']>,
  { success: true }
>['data'];

export function defineWorkflowSchema<T extends JsonValue>(): WorkflowSchema<T> {
  throw new Error(
    'defineWorkflowSchema<T>() requires the build-pack type-macro transform.',
  );
}

export const workflowNeverCompletionSchema: WorkflowSchema<never> = {
  validate: validateWorkflowNeverCompletion,
  jsonSchema: { kind: 'runtime-json-schema', document: { not: {} } },
};

export const WorkflowValidationError = defineError<
  'WORKFLOW_VALIDATION',
  {
    workflowName: string;
    workflowVersion: string;
    boundary: string;
    errors: IValidation.IError[];
  }
>(
  'WORKFLOW_VALIDATION',
).message<'Workflow payload failed its selected owner schema'>();
export type WorkflowValidationError = ErrorDescriptorType<
  typeof WorkflowValidationError
>;

/**
 * A child workflow could not be started for a reason other than its payload
 * (storage was unavailable, for example). Unlike a validation error, asking
 * again later can succeed.
 */
export const WorkflowStartFailedError = defineError<
  'WORKFLOW_START_FAILED',
  {
    workflowName: string;
    workflowVersion: string;
    instanceId: string;
    cause: string;
  }
>('WORKFLOW_START_FAILED').message<'Workflow child start failed'>();
export type WorkflowStartFailedError = ErrorDescriptorType<
  typeof WorkflowStartFailedError
>;

export type WorkflowEventContract = {
  readonly name: string;
  readonly schema: WorkflowSchema;
  readonly admission?: WorkflowEventAdmissionPolicy;
};
export type WorkflowAnswerDescriptor =
  | { readonly kind: 'none' }
  | { readonly kind: 'payload'; readonly schema: WorkflowSchema };
export const workflowNoAnswerPayload = { kind: 'none' } as const;
/**
 * What a model may see of a workflow payload: a pure projection to its own
 * schema, versioned with the contract. Data only, never text: whoever shows it
 * to a model formats it, names its references and bounds its size. A view of
 * `null` shows nothing.
 */
export type WorkflowModelView<T = never, V extends JsonValue = JsonValue> = {
  readonly schema: WorkflowSchema<V>;
  // A method, so a view of one payload type is a view of any (bivariance).
  project(payload: T): V;
};
/** A model view of the payloads `payload` accepts. */
export function defineWorkflowModelView<
  S extends WorkflowSchema,
  V extends JsonValue,
>(
  _payload: S,
  schema: WorkflowSchema<V>,
  project: (payload: WorkflowSchemaData<S>) => V,
): WorkflowModelView<WorkflowSchemaData<S>, V> {
  return { schema, project };
}
export type WorkflowOutputContract = {
  readonly schema: WorkflowSchema;
  readonly response: WorkflowEventContract;
  readonly answers: Readonly<Record<string, WorkflowAnswerDescriptor>>;
  /** What a model may see of this output; all of it (bounded) when absent. */
  readonly modelView?: WorkflowModelView<JsonValue>;
};
export type WorkflowContract = {
  readonly name: string;
  readonly version: string;
  readonly input: WorkflowSchema;
  readonly events: Readonly<Record<string, WorkflowEventContract>>;
  readonly outputs: Readonly<Record<string, WorkflowOutputContract>>;
  readonly completion: WorkflowSchema;
  /** What a model may see of the completion; all of it (bounded) when absent. */
  readonly completionModelView?: WorkflowModelView<JsonValue>;
  readonly operations?: WorkflowOperationBindings;
  readonly retention?: WorkflowRetentionPolicy;
};
export type WorkflowInputFor<C extends WorkflowContract> = WorkflowSchemaData<
  C['input']
>;
export type WorkflowCompletionFor<C extends WorkflowContract> =
  WorkflowSchemaData<C['completion']>;
export type WorkflowOutputPayload<O extends WorkflowOutputContract> =
  WorkflowSchemaData<O['schema']>;
export type WorkflowAnswerForDescriptor<
  K extends string,
  D extends WorkflowAnswerDescriptor,
> = D extends { kind: 'none' }
  ? { responseKind: K }
  : D extends { kind: 'payload' }
    ? { responseKind: K; payload: WorkflowSchemaData<D['schema']> }
    : never;
export type WorkflowAnswer<O extends WorkflowOutputContract> = {
  [K in keyof O['answers'] & string]: WorkflowAnswerForDescriptor<
    K,
    O['answers'][K]
  >;
}[keyof O['answers'] & string];

const tokenOwner: unique symbol = Symbol('workflow-event-token');
export type WorkflowTypedToken<
  E extends WorkflowEventContract = WorkflowEventContract,
> = {
  readonly [tokenOwner]: true;
  readonly event: E;
  readonly token: WorkflowEventToken;
};
export function workflowEventToken<const E extends WorkflowEventContract>(
  event: E,
  token: WorkflowEventToken,
): WorkflowTypedToken<E> {
  return { [tokenOwner]: true, event, token };
}
export type WorkflowDeliveredToken<T extends WorkflowTypedToken> =
  T extends WorkflowTypedToken
    ? {
        timedOut: false;
        token: T['token'];
        eventName: T['event']['name'];
        payload: WorkflowSchemaData<T['event']['schema']>;
      }
    : never;
export type WorkflowOutputArguments<C extends WorkflowContract> = {
  [K in keyof C['outputs'] & string]: [
    name: K,
    payload: WorkflowOutputPayload<C['outputs'][K]>,
    correlation: {
      inputName: C['outputs'][K]['response']['name'];
      token: WorkflowTypedToken<C['outputs'][K]['response']>;
    },
  ];
}[keyof C['outputs'] & string];
export type WorkflowEventFor<C extends WorkflowContract> =
  | C['events'][keyof C['events']]
  | NonNullable<C['operations']>[keyof NonNullable<
      C['operations']
    >]['output']['response'];
export type WorkflowProtocolWait<C extends WorkflowContract> = <
  const T extends readonly WorkflowTypedToken<WorkflowEventFor<C>>[],
>(options: {
  name: string;
  tokens: T;
  timeout?: string | number;
}) => Promise<
  Result<
    { timedOut: true } | WorkflowDeliveredToken<T[number]>,
    WorkflowValidationError
  >
>;
export type ProtocolStepApi<C extends WorkflowContract> =
  WorkflowOperationStepApi & {
    sleep: StepApi['sleep'];
    run: <S extends WorkflowSchema>(
      options: StepRunOptions<WorkflowSchemaData<S>> & {
        schema: S & WorkflowSchema<NoInfer<WorkflowSchemaData<S>>>;
      },
      fn: () => Promise<WorkflowSchemaData<S>>,
    ) => Promise<WorkflowSchemaData<S>>;
    fail: StepApi['fail'];
    waitForEvent: <
      E extends Extract<
        C['events'][keyof C['events']],
        WorkflowBoundSchemaEvent
      >,
    >(
      event: E,
      options: Parameters<StepApi['waitForEvent']>[1],
    ) => Promise<WorkflowEventWaitResult<WorkflowSchemaData<E['schema']>>>;
    emitOutput: (
      ...args: WorkflowOutputArguments<C>
    ) => Promise<Result<void, WorkflowValidationError>>;
    waitForAny: WorkflowProtocolWait<C>;
    waitForAll: WorkflowProtocolWait<C>;
    /**
     * Durably starts another workflow in this cell; idempotent on instance id.
     * `WorkflowStartFailedError` is transient: fail with `retry` to ask again.
     */
    startWorkflow: <W extends WorkflowDefinitionCarrier>(
      workflow: W,
      input: WorkflowInputFor<W['contract']>,
      options: { instanceId: WorkflowInstance<JsonValue>['id'] },
    ) => Promise<
      Result<void, WorkflowValidationError | WorkflowStartFailedError>
    >;
  };
export type FunctionWorkflowHandlerFor<C extends WorkflowContract> = (context: {
  /** This run's instance id; distinct for every run of the workflow. */
  instanceId: WorkflowInstance<JsonValue>['id'];
  input: WorkflowInputFor<C>;
  step: ProtocolStepApi<C>;
  events: C['events'];
}) => Promise<Result<WorkflowCompletionFor<C>, WorkflowValidationError>>;

export type WorkflowActionableOutputFor<C extends WorkflowContract> = {
  [K in keyof C['outputs'] & string]: {
    kind: 'actionable';
    name: K;
    payload: WorkflowOutputPayload<C['outputs'][K]>;
    correlation: {
      inputName: C['outputs'][K]['response']['name'];
      token: WorkflowEventToken;
    };
  };
}[keyof C['outputs'] & string];

export type StageProtocolEvents<C extends StageWorkflowContract> = {
  [K in keyof C['events']]: {
    token: (
      snapshot: WorkflowSchemaData<C['snapshot']>,
    ) => WorkflowTypedToken<C['events'][K]>;
    received: () => Array<
      Pick<WorkflowEvent, 'id' | 'sequence' | 'timestamp'> & {
        payload: WorkflowSchemaData<C['events'][K]['schema']>;
      }
    >;
  };
};
export type StageProtocolContext<C extends StageWorkflowContract> = {
  instanceId: WorkflowInstance<JsonValue>['id'];
  stageExecutionId: WorkflowEvent['id'];
  events: StageProtocolEvents<C>;
  output: (
    ...args: WorkflowOutputArguments<C>
  ) => Result<WorkflowActionableOutputFor<C>, WorkflowValidationError>;
  /**
   * Starts (or returns) an instance of an installed workflow in this cell. With
   * `notify`, this instance receives that event once the child is terminal.
   */
  startWorkflow: (
    child: Omit<WorkflowChildStart, 'notify'> & {
      notify?: WorkflowTypedToken<C['events'][keyof C['events']]>;
    },
  ) => Promise<Result<WorkflowInstance<JsonValue>, WorkflowValidationError>>;
  cancelWorkflow: RuntimeContext<JsonValue>['cancelWorkflow'];
  isWorkflowInstalled: RuntimeContext<JsonValue>['isWorkflowInstalled'];
};
type StageResultWithContract<C extends StageWorkflowContract, R> = R extends {
  type: 'complete';
}
  ? Omit<R, 'result' | 'outputs'> & {
      result: WorkflowCompletionFor<C>;
      outputs?: WorkflowActionableOutputFor<C>[];
    }
  : Omit<R, 'outputs'> & { outputs?: WorkflowActionableOutputFor<C>[] };
export type StageResultFor<C extends StageWorkflowContract> =
  StageResultWithContract<C, StageResult<WorkflowSchemaData<C['snapshot']>>>;

export function validateWorkflowPayload<T extends JsonValue>(
  contract: Pick<WorkflowContract, 'name' | 'version'>,
  boundary: string,
  schema: WorkflowSchema<T>,
  raw: unknown,
): Result<T, WorkflowValidationError> {
  const validated = schema.validate(raw);
  return validated.success
    ? ok(validated.data)
    : err(
        WorkflowValidationError.create(
          'Workflow payload failed its selected owner schema',
          {
            workflowName: contract.name,
            workflowVersion: contract.version,
            boundary,
            errors: validated.errors,
          },
        ),
      );
}
