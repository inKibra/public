import type { Logger } from '@inkibra/logger';
import {
  createFetchTransport,
  createMemoryStorageAdapter,
  type FetchTransport,
} from '@inkibra/router/client';
import type { WorkflowCellRuntime } from '../../workflow-cell-runtime';
import { createWorkflowRouterBackend } from '../../workflow.backend';

/**
 * A router transport served in process by the real workflow cell backend over
 * `cell`: the routes, schemas and handlers a workflow Durable Object serves.
 */
export function createRoutedWorkflowTransport(
  cell: Pick<WorkflowCellRuntime, 'invoke'>,
  logger: Logger,
): FetchTransport {
  const backend = createWorkflowRouterBackend({
    cell: async () => cell,
    logger,
  });
  return createFetchTransport({
    baseUrl: 'https://workflow-cell.test',
    fetch: (request) => backend.fetch(request),
    logger,
    appName: 'workflow-cell-test',
    storageAdapters: {
      session: createMemoryStorageAdapter(),
      device: createMemoryStorageAdapter(),
    },
  });
}
