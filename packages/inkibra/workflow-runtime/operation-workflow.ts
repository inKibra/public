import { CellAddress } from '@inkibra/cell';
import { toThrowable } from '@inkibra/error-base';
import type { FetchTransport } from '@inkibra/router/client';
import type { OperationWorkflowSpec } from '@inkibra/workflow-api/operation-workflow.routes';
import { JsonValue } from '@inkibra/api-base/json-value';
import { workflowRoutes } from '@inkibra/workflow-api/workflow.routes';

/**
 * Starts a declared operation workflow for `input` in the cell its
 * declaration names, through the cell's generic `startWorkflow` route. The
 * front door calls this for a signed operation workflow route; in-process
 * hosts and tests call it with a transport to their cell.
 */
export async function startOperationWorkflow<
  TInput extends Record<string, unknown>,
>(args: {
  readonly workflow: Pick<
    OperationWorkflowSpec<string, `/workflows/${string}/start`, TInput>,
    'workflowName' | 'workflowVersion' | 'cellKey' | 'startOptions'
  >;
  readonly input: TInput;
  readonly cell: (address: CellAddress<'workflow'>) => FetchTransport;
  readonly signal?: AbortSignal;
}) {
  const address = CellAddress.create(
    'workflow',
    args.workflow.cellKey(args.input),
  );
  if (address.isErr()) throw toThrowable(address.error);
  // The declaration's validator admitted the input; it is plain JSON.
  const input = JsonValue.parse(args.input);
  if (input.isErr())
    throw new Error(
      `Operation workflow input is not JSON at ${input.error.path}: ${input.error.reason}`,
    );
  return args
    .cell(address.value)
    .createApiHandler(workflowRoutes.startWorkflow)
    .execute(
      {
        body: {
          workflowName: args.workflow.workflowName,
          workflowVersion: args.workflow.workflowVersion,
          input: input.value,
          options: args.workflow.startOptions(args.input),
        },
        files: undefined,
        pathParams: { address: address.value },
        pathQuery: {},
      },
      {},
      { signal: args.signal },
    );
}
