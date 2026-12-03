// Narrow router entry points: domain -api packages and Durable Object bundles
// import these.
import { createAPIRoute } from '@inkibra/router/lib/api-route';
import { HttpMethod } from '@inkibra/router/constants/http-method';
import type { IValidation } from 'typia/lib/module';
import type { ResultAsync } from 'neverthrow';
import type { JsonValue } from '@inkibra/api-base/json-value';
import type { WorkflowInstance } from './type-workflow';
import type { WorkflowCellFailure } from './type-workflow-cell';
import type { WorkflowStartOptions } from './type-workflow-service';
import {
  startWorkflowSchema,
  validateOperationWorkflowPathParams,
  validateOperationWorkflowPathQuery,
} from './workflow.routes.schemas';

/**
 * An operation workflow: one its own domain starts, never a caller-chosen
 * workflow, cell or instance. The domain declares it once, beside its
 * workflow definition, and the declaration is the route:
 *
 * - the route (`start<Workflow>` at `/workflows/<workflow>/start`) names the
 *   workflow;
 * - the body is the workflow's input, validated by the domain's own validator;
 * - the cell and the instance come from the input (`cellKey`,
 *   `startOptions`), so a caller cannot start the workflow anywhere else;
 * - the response is the started instance, as `startWorkflow` answers.
 *
 * The cells front door serves every declared operation workflow behind a
 * signed admission token and starts it in its cell with the generic
 * `startWorkflow` route; the generic route refuses operation workflows from
 * anyone else. Compose a declaration into the front door to make it live.
 */
export type OperationWorkflowSpec<
  TName extends string,
  TPath extends `/workflows/${string}/start`,
  TInput extends Record<string, unknown>,
> = {
  /** The start route's name, such as `startRecapCast`. */
  readonly name: TName;
  /** The start route's path, such as `/workflows/recap-cast/start`. */
  readonly path: TPath;
  readonly workflowName: string;
  readonly workflowVersion: string;
  readonly validateInput: (input: unknown) => IValidation<TInput>;
  /** The workflow cell a run of this input lives in (`workflow/<key>`). */
  readonly cellKey: (input: TInput) => string;
  /** The run's instance id (and restart policy) for this input. */
  readonly startOptions: (input: TInput) => WorkflowStartOptions & {
    readonly instanceId: string;
  };
  /**
   * Every instance id `startOptions` returns starts with this. The front door
   * keeps generic routes away from these instances.
   */
  readonly instanceIdPrefix: string;
  /**
   * The runs a signed caller may also read and cancel in a cell, such as a
   * member's own run in their cell. Without it, a run is only started.
   */
  readonly ownsInstance?: (cellKey: string, instanceId: string) => boolean;
};

export function defineOperationWorkflow<
  const TName extends string,
  const TPath extends `/workflows/${string}/start`,
  TInput extends Record<string, unknown>,
>(spec: OperationWorkflowSpec<TName, TPath, TInput>) {
  return {
    ...spec,
    start: createAPIRoute({
      name: spec.name,
      method: HttpMethod.POST,
      path: spec.path,
      schema: {
        pathParams: validateOperationWorkflowPathParams,
        pathQuery: validateOperationWorkflowPathQuery,
        body: spec.validateInput,
        response: startWorkflowSchema.response,
      },
    }),
  };
}

/** A declared operation workflow, as the front door composes them. */
export type OperationWorkflow<
  TName extends string,
  TPath extends `/workflows/${string}/start`,
  TInput extends Record<string, unknown>,
> = ReturnType<typeof defineOperationWorkflow<TName, TPath, TInput>>;

/** Starts a domain's operation workflow run for `input`. */
export type OperationWorkflowStart<TInput> = (
  input: TInput,
) => ResultAsync<WorkflowInstance<JsonValue>, WorkflowCellFailure>;
