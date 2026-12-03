import type { CellAddress } from '@inkibra/cell';
import type { Logger } from '@inkibra/logger';
import { createApiRouteHandler } from '@inkibra/router/lib/api-route-handler';
import { SerializableResult } from '@inkibra/router/lib/result';
import { StatusCode } from '@inkibra/router/constants/status-code';
import {
  createBackend,
  defineBackend,
  type BackendRunContextArgs,
} from '@inkibra/router-runtime';
import { workflowRoutes } from '@inkibra/workflow-api/workflow.routes';
import type { WorkflowCellRuntime } from './workflow-cell-runtime';

/** What the workflow backend needs: the workflow runtime of a cell. */
export type WorkflowBackendInfra = {
  /**
   * The workflow runtime of the cell `address` names. A Durable Object
   * resolves only its own address and rejects any other.
   */
  readonly cell: (
    address: CellAddress,
  ) => Promise<Pick<WorkflowCellRuntime, 'invoke'>>;
  readonly logger: Logger;
};

type WorkflowRunContext = {
  readonly logger: BackendRunContextArgs['logger'];
};

/** A workflow cell's wire outcome as its route result. */
function routeResult<TValue extends {} | null, TError extends {}>(
  response:
    | { readonly outcome: 'ok'; readonly value: TValue }
    | { readonly outcome: 'error'; readonly error: TError },
) {
  return response.outcome === 'ok'
    ? SerializableResult.toOk(response.value, StatusCode.OK)
    : SerializableResult.toErr(response.error, StatusCode.UNPROCESSABLE_ENTITY);
}

/** A workflow cell's routes over its workflow runtime. */
export function createWorkflowRouterBackend({
  cell,
  logger,
}: WorkflowBackendInfra) {
  return createBackend({
    name: 'Workflow',
    logger,
    buildHandlerRunContext: ({
      logger: routeLogger,
    }: BackendRunContextArgs): WorkflowRunContext => ({ logger: routeLogger }),
    apiHandlers: {
      startWorkflow: createApiRouteHandler<
        typeof workflowRoutes.startWorkflow,
        WorkflowRunContext
      >({
        route: workflowRoutes.startWorkflow,
        handler: async ({ pathParams, body }) =>
          routeResult(
            await (
              await cell(pathParams.address)
            ).invoke({ method: 'start', payload: body }),
          ),
      }),
      acceptWorkflowEvent: createApiRouteHandler<
        typeof workflowRoutes.acceptWorkflowEvent,
        WorkflowRunContext
      >({
        route: workflowRoutes.acceptWorkflowEvent,
        handler: async ({ pathParams, body }) =>
          routeResult(
            await (
              await cell(pathParams.address)
            ).invoke({ method: 'acceptEvent', payload: body }),
          ),
      }),
      emitWorkflowEventToInstance: createApiRouteHandler<
        typeof workflowRoutes.emitWorkflowEventToInstance,
        WorkflowRunContext
      >({
        route: workflowRoutes.emitWorkflowEventToInstance,
        handler: async ({ pathParams, body }) =>
          routeResult(
            await (
              await cell(pathParams.address)
            ).invoke({ method: 'emitEventToInstance', payload: body }),
          ),
      }),
      getWorkflowInstance: createApiRouteHandler<
        typeof workflowRoutes.getWorkflowInstance,
        WorkflowRunContext
      >({
        route: workflowRoutes.getWorkflowInstance,
        handler: async ({ pathParams, body }) =>
          routeResult(
            await (
              await cell(pathParams.address)
            ).invoke({ method: 'getInstance', payload: body }),
          ),
      }),
      cancelWorkflowInstance: createApiRouteHandler<
        typeof workflowRoutes.cancelWorkflowInstance,
        WorkflowRunContext
      >({
        route: workflowRoutes.cancelWorkflowInstance,
        handler: async ({ pathParams, body }) =>
          routeResult(
            await (
              await cell(pathParams.address)
            ).invoke({ method: 'cancel', payload: body }),
          ),
      }),
      ensureWorkflowSchedules: createApiRouteHandler<
        typeof workflowRoutes.ensureWorkflowSchedules,
        WorkflowRunContext
      >({
        route: workflowRoutes.ensureWorkflowSchedules,
        handler: async ({ pathParams, body }) =>
          routeResult(
            await (
              await cell(pathParams.address)
            ).invoke({ method: 'ensureSchedules', payload: body }),
          ),
      }),
      nudgeWorkflowSchedule: createApiRouteHandler<
        typeof workflowRoutes.nudgeWorkflowSchedule,
        WorkflowRunContext
      >({
        route: workflowRoutes.nudgeWorkflowSchedule,
        handler: async ({ pathParams, body }) =>
          routeResult(
            await (
              await cell(pathParams.address)
            ).invoke({ method: 'nudgeSchedule', payload: body }),
          ),
      }),
    },
  });
}

/**
 * A workflow cell's router backend. A Durable Object hosting workflows mounts
 * it with `mount.apis`; in-process hosts call `createWorkflowRouterBackend`'s
 * `fetch`.
 */
export const workflowBackend = defineBackend({
  name: 'Workflow',
  apiRoutes: workflowRoutes,
  handlers: createWorkflowRouterBackend,
});
