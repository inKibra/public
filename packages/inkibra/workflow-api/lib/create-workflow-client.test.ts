import { describe, expect, test } from 'bun:test';
import { ok } from 'neverthrow';
import { Logger } from '@inkibra/logger';
import {
  createFetchTransport,
  createMemoryStorageAdapter,
} from '@inkibra/router/client';
import { workflow } from '../index';
import {
  WorkflowCellWireError,
  WorkflowDefinitionNotFoundError,
} from '../type-workflow-cell';
import type { WorkflowInstance } from '../type-workflow';
import { approvalInputSchema, approvalResultSchema } from '../example.schemas';
import { createWorkflowClient } from './create-workflow-client';

const address = 'workflow/test-cell';
const definition = workflow(
  {
    name: 'portable-client-test',
    version: '1.0.0',
    input: approvalInputSchema,
    completion: approvalResultSchema,
    events: {},
    outputs: {},
  },
  async ({ input }) => ok({ approved: input.documentId.length > 0 }),
);

const input = { documentId: 'hello' };

/** A router transport whose cell answers every request with `body`. */
function cellAnswering(body: unknown, status = 200) {
  return createFetchTransport({
    baseUrl: 'https://workflow-cell.test',
    fetch: async () => Response.json(body, { status }),
    logger: Logger.createLogger('create-workflow-client.test', {}, 'fatal'),
    appName: 'workflow-client-test',
    storageAdapters: {
      session: createMemoryStorageAdapter(),
      device: createMemoryStorageAdapter(),
    },
  });
}

const instance: WorkflowInstance<{ readonly state: 'initial' }> = {
  id: 'workflow-instance-1',
  workflowName: definition.name,
  version: definition.version,
  status: 'running',
  definitionKind: 'function',
  currentStage: '__function__',
  snapshot: { state: 'initial' },
  input,
  eventTokens: [],
  nextEventSequence: 1,
  nextOutputSequence: 1,
  priorLives: 0,
  terminalOutputCount: 0,
  created: '2026-01-01T00:00:00.000Z',
  modified: '2026-01-01T00:00:00.000Z',
};

describe('createWorkflowClient', () => {
  test('returns the start route ok value', async () => {
    const transport = cellAnswering({
      type: 'Ok',
      value: instance,
      statusCode: 200,
    });
    const client = createWorkflowClient({ transport, address }, definition);

    const result = await client.start(input);

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual(instance);
  });

  test('preserves a workflow definition not found route error as its declared error', async () => {
    const expectedError = WorkflowDefinitionNotFoundError.create(
      'Workflow definition is not installed in this cell',
      {
        workflowName: definition.name,
        workflowVersion: definition.version,
      },
    );
    const transport = cellAnswering(
      { type: 'Err', error: expectedError, statusCode: 422 },
      422,
    );
    const client = createWorkflowClient({ transport, address }, definition);

    const result = await client.start(input);

    expect(result.isErr()).toBe(true);
    const error = result._unsafeUnwrapErr();
    if (!WorkflowDefinitionNotFoundError.is(error)) {
      throw new Error('Expected a workflow definition not found error');
    }
    expect(error.code).toBe('WORKFLOW_DEFINITION_NOT_FOUND');
    expect(error.message).toBe(
      'Workflow definition is not installed in this cell',
    );
    expect(error.data.workflowName).toBe(definition.name);
    expect(error.data.workflowVersion).toBe(definition.version);
  });

  test('maps a malformed start payload to WorkflowCellWireError', async () => {
    const transport = cellAnswering({
      type: 'Ok',
      value: { id: 42 },
      statusCode: 200,
    });
    const client = createWorkflowClient({ transport, address }, definition);

    const result = await client.start(input);

    expect(result.isErr()).toBe(true);
    const error = result._unsafeUnwrapErr();
    if (!WorkflowCellWireError.is(error)) {
      throw new Error('Expected a workflow cell wire error');
    }
    expect(error.code).toBe('WORKFLOW_CELL_WIRE');
    expect(error.message).toBe('Workflow cell returned an invalid response');
    expect(error.data.reason).toBe('startWorkflow: Response validation failed');
  });
});
