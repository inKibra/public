// Narrow router entry points: Durable Object bundles import this contract.
import type { CellAddress } from '@inkibra/cell';
import { createAPIRoute } from '@inkibra/router/lib/api-route';
import type { SerializableResult } from '@inkibra/router/lib/result';
import { HttpMethod } from '@inkibra/router/constants/http-method';
import type { StatusCode } from '@inkibra/router/constants/status-code';
import type {
  WorkflowCellAdmissionRefusedError,
  WorkflowWireError,
  WorkflowWireRequests,
  WorkflowWireResponses,
} from './type-workflow-cell';
import {
  acceptWorkflowEventSchema,
  cancelWorkflowInstanceSchema,
  emitWorkflowEventToInstanceSchema,
  ensureWorkflowSchedulesSchema,
  getWorkflowInstanceSchema,
  nudgeWorkflowScheduleSchema,
  startWorkflowSchema,
} from './workflow.routes.schemas';

/** The cell hosting the workflow; it is the Durable Object identity. */
export type WorkflowCellPathParams = { readonly address: CellAddress };

/**
 * Every way a workflow cell route can refuse or fail a request. Domain
 * failures are 4xx so the client receives them typed; the router client treats
 * any 5xx as an opaque transport failure.
 */
export type WorkflowRouteFailure =
  | SerializableResult.ErrWithStatusCode<
      WorkflowWireError['error'],
      StatusCode.UNPROCESSABLE_ENTITY
    >
  | SerializableResult.ErrWithStatusCode<
      WorkflowCellAdmissionRefusedError,
      StatusCode.FORBIDDEN | StatusCode.NOT_AUTHENTICATED
    >;

export type WorkflowRouteContract<M extends keyof WorkflowWireRequests> = {
  pathParams: WorkflowCellPathParams;
  pathQuery: Record<string, never>;
  body: WorkflowWireRequests[M];
  response:
    | SerializableResult.OkWithStatusCode<
        Extract<WorkflowWireResponses[M], { readonly outcome: 'ok' }>['value'],
        StatusCode.OK
      >
    | WorkflowRouteFailure;
};

/**
 * Workflow cell routes. A cell that hosts workflows serves these through its
 * own router backend; callers reach it through `createFetchTransport` with the
 * Durable Object stub's (or the front-door Worker's) `fetch`.
 */
export const workflowRoutes = {
  startWorkflow: createAPIRoute({
    name: 'startWorkflow',
    method: HttpMethod.POST,
    path: '/cells/:address/workflow/start',
    schema: startWorkflowSchema,
  }),
  acceptWorkflowEvent: createAPIRoute({
    name: 'acceptWorkflowEvent',
    method: HttpMethod.POST,
    path: '/cells/:address/workflow/accept-event',
    schema: acceptWorkflowEventSchema,
  }),
  emitWorkflowEventToInstance: createAPIRoute({
    name: 'emitWorkflowEventToInstance',
    method: HttpMethod.POST,
    path: '/cells/:address/workflow/emit-event-to-instance',
    schema: emitWorkflowEventToInstanceSchema,
  }),
  getWorkflowInstance: createAPIRoute({
    name: 'getWorkflowInstance',
    method: HttpMethod.POST,
    path: '/cells/:address/workflow/get-instance',
    schema: getWorkflowInstanceSchema,
  }),
  cancelWorkflowInstance: createAPIRoute({
    name: 'cancelWorkflowInstance',
    method: HttpMethod.POST,
    path: '/cells/:address/workflow/cancel',
    schema: cancelWorkflowInstanceSchema,
  }),
  /** Reconciles the cell's declared schedules with its scheduler instances. */
  ensureWorkflowSchedules: createAPIRoute({
    name: 'ensureWorkflowSchedules',
    method: HttpMethod.POST,
    path: '/cells/:address/workflow/ensure-schedules',
    schema: ensureWorkflowSchedulesSchema,
  }),
  nudgeWorkflowSchedule: createAPIRoute({
    name: 'nudgeWorkflowSchedule',
    method: HttpMethod.POST,
    path: '/cells/:address/workflow/nudge-schedule',
    schema: nudgeWorkflowScheduleSchema,
  }),
} as const;

/** The workflow cell method each route serves. */
export const workflowRouteMethods = {
  startWorkflow: 'start',
  acceptWorkflowEvent: 'acceptEvent',
  emitWorkflowEventToInstance: 'emitEventToInstance',
  getWorkflowInstance: 'getInstance',
  cancelWorkflowInstance: 'cancel',
  ensureWorkflowSchedules: 'ensureSchedules',
  nudgeWorkflowSchedule: 'nudgeSchedule',
} as const satisfies Record<
  keyof typeof workflowRoutes,
  keyof WorkflowWireRequests
>;
