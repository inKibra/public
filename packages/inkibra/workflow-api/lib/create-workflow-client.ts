import {
  clientTransportFailureMessage,
  isClientTransportFailure,
  type ClientTransportFailure,
} from '@inkibra/router/lib/api-route-handler';
import type { Immutable } from '@inkibra/query-cache';
import type { RouteResponse } from '@inkibra/router/lib/api-route';
import { err, errAsync, ok, ResultAsync } from 'neverthrow';
import {
  WorkflowCellTransportError,
  WorkflowCellWireError,
  type CreateWorkflowClientOptions,
  type WorkflowClient,
  type WorkflowWireRequests,
} from '../type-workflow-cell';
import { workflowRoutes } from '../workflow.routes';
import type { WorkflowDefinitionCarrier } from '../type-workflow';
import { validateWorkflowPayload } from '../type-workflow-contract';
import type { WorkflowEventAdmissionFailure } from '../type-workflow-admission';
import { WorkflowEventAdmissionError } from '../type-workflow-admission';
import type { WorkflowEventDispatchResult } from '../type-workflow-service';
import type {
  WorkflowScheduleEnsureResult,
  WorkflowScheduleId,
} from '../type-workflow-schedule';

type RouteResult =
  | {
      readonly type: 'Ok';
      readonly value: unknown;
      readonly origin?: undefined;
    }
  | {
      readonly type: 'Err';
      readonly error: unknown;
      readonly origin?: undefined;
    };

const cellUnreachable = (failure: Immutable<ClientTransportFailure>) =>
  failure.error.type === 'TransportError';

/**
 * Settles a workflow route call (a cell route or a domain's operation
 * workflow route) into the client's typed result.
 */
export function settleWorkflowRoute<TResponse extends RouteResult>(
  name: string,
  pending: Promise<TResponse | Immutable<ClientTransportFailure>>,
): ResultAsync<
  Extract<TResponse, { readonly type: 'Ok' }>['value'],
  | Extract<TResponse, { readonly type: 'Err' }>['error']
  | WorkflowCellTransportError
  | WorkflowCellWireError
> {
  return ResultAsync.fromPromise(pending, (cause) =>
    WorkflowCellTransportError.create('Workflow cell transport failed', {
      reason: cause instanceof Error ? cause.message : String(cause),
    }),
  ).andThen((response) => {
    if (isClientTransportFailure(response)) {
      const reason = `${name}: ${clientTransportFailureMessage(response)}`;
      return err(
        cellUnreachable(response)
          ? WorkflowCellTransportError.create(
              'Workflow cell transport failed',
              { reason },
            )
          : WorkflowCellWireError.create(
              'Workflow cell returned an invalid response',
              { reason },
            ),
      );
    }
    return response.type === 'Ok' ? ok(response.value) : err(response.error);
  });
}

function createCellInvoker(options: CreateWorkflowClientOptions) {
  const call = <TBody>(body: TBody) => ({
    body,
    files: undefined,
    pathParams: { address: options.address },
    pathQuery: {},
  });
  const route = <TName extends keyof typeof workflowRoutes>(name: TName) =>
    options.transport.createApiHandler(workflowRoutes[name]);
  return {
    acceptWorkflowEvent: (body: WorkflowWireRequests['acceptEvent']) =>
      settleWorkflowRoute<
        RouteResponse<(typeof workflowRoutes)['acceptWorkflowEvent']>
      >(
        'acceptWorkflowEvent',
        route('acceptWorkflowEvent').execute(call(body), {}),
      ),
    startWorkflow: (body: WorkflowWireRequests['start']) =>
      settleWorkflowRoute<
        RouteResponse<(typeof workflowRoutes)['startWorkflow']>
      >('startWorkflow', route('startWorkflow').execute(call(body), {})),
    emitWorkflowEventToInstance: (
      body: WorkflowWireRequests['emitEventToInstance'],
    ) =>
      settleWorkflowRoute<
        RouteResponse<(typeof workflowRoutes)['emitWorkflowEventToInstance']>
      >(
        'emitWorkflowEventToInstance',
        route('emitWorkflowEventToInstance').execute(call(body), {}),
      ),
    getWorkflowInstance: (body: WorkflowWireRequests['getInstance']) =>
      settleWorkflowRoute<
        RouteResponse<(typeof workflowRoutes)['getWorkflowInstance']>
      >(
        'getWorkflowInstance',
        route('getWorkflowInstance').execute(call(body), {}),
      ),
    cancelWorkflowInstance: (body: WorkflowWireRequests['cancel']) =>
      settleWorkflowRoute<
        RouteResponse<(typeof workflowRoutes)['cancelWorkflowInstance']>
      >(
        'cancelWorkflowInstance',
        route('cancelWorkflowInstance').execute(call(body), {}),
      ),
    ensureWorkflowSchedules: (body: WorkflowWireRequests['ensureSchedules']) =>
      settleWorkflowRoute<
        RouteResponse<(typeof workflowRoutes)['ensureWorkflowSchedules']>
      >(
        'ensureWorkflowSchedules',
        route('ensureWorkflowSchedules').execute(call(body), {}),
      ),
    nudgeWorkflowSchedule: (body: WorkflowWireRequests['nudgeSchedule']) =>
      settleWorkflowRoute<
        RouteResponse<(typeof workflowRoutes)['nudgeWorkflowSchedule']>
      >(
        'nudgeWorkflowSchedule',
        route('nudgeWorkflowSchedule').execute(call(body), {}),
      ),
  };
}

export function createWorkflowClient<const W extends WorkflowDefinitionCarrier>(
  options: CreateWorkflowClientOptions,
  workflow: W,
): WorkflowClient<W> {
  const invoke = createCellInvoker(options);
  return {
    acceptEvent: (event, params) => {
      if (workflow.contract.events[event.name] !== event) {
        return errAsync(
          WorkflowEventAdmissionError.create(
            'Event does not belong to this workflow',
            { reason: 'unknown-event', instanceId: params.instanceId },
          ),
        );
      }
      const validated = validateWorkflowPayload(
        workflow.contract,
        `admission:${event.name}`,
        event.schema,
        params.payload,
      );
      if (validated.isErr()) return errAsync(validated.error);
      let ifMissing = params.ifMissing;
      if (ifMissing.kind === 'create') {
        const input = validateWorkflowPayload(
          workflow.contract,
          'admission-input',
          workflow.contract.input,
          ifMissing.input,
        );
        if (input.isErr()) return errAsync(input.error);
        ifMissing = { kind: 'create', input: input.value };
      }
      return invoke.acceptWorkflowEvent({
        workflowName: workflow.name,
        workflowVersion: workflow.version,
        eventName: event.name,
        ...params,
        ifMissing,
        payload: validated.value,
      });
    },
    start: (input, startOptions) => {
      const validated = validateWorkflowPayload(
        workflow.contract,
        'client-input',
        workflow.contract.input,
        input,
      );
      if (validated.isErr()) return errAsync(validated.error);
      return invoke.startWorkflow({
        workflowName: workflow.name,
        workflowVersion: workflow.version,
        input: validated.value,
        ...(startOptions === undefined ? {} : { options: startOptions }),
      });
    },
    emitEventToInstance: (instanceId, token, payload) =>
      invoke.emitWorkflowEventToInstance({
        instanceId,
        workflowName: workflow.name,
        workflowVersion: workflow.version,
        eventName: token.event.name,
        token: token.token,
        payload,
      }),
    getInstance: (instanceId) => invoke.getWorkflowInstance({ instanceId }),
    cancel: (instanceId, options) =>
      invoke.cancelWorkflowInstance({ instanceId, ...options }),
  };
}

/** Cell-level schedule controls: deploy-time ensure and nudges. */
export function createWorkflowScheduleClient(
  options: CreateWorkflowClientOptions,
): {
  /** Run `scheduleId` as soon as possible and reset its interval. */
  nudge(
    scheduleId: WorkflowScheduleId,
  ): ResultAsync<WorkflowEventDispatchResult, WorkflowEventAdmissionFailure>;
  ensure(
    trigger: WorkflowWireRequests['ensureSchedules']['trigger'],
  ): ResultAsync<WorkflowScheduleEnsureResult, WorkflowEventAdmissionFailure>;
} {
  const invoke = createCellInvoker(options);
  return {
    nudge: (scheduleId) => invoke.nudgeWorkflowSchedule({ scheduleId }),
    ensure: (trigger) => invoke.ensureWorkflowSchedules({ trigger }),
  };
}
