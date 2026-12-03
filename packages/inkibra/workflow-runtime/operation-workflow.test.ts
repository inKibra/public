import { afterAll, describe, expect, test } from 'bun:test';
import type {
  CellAlarm,
  CellAlarmHandler,
  CellAlarmRegistry,
  CellRuntimeContext,
} from '@inkibra/cell';
import initLogger from '@inkibra/logger';
import { defineWorkflow } from '@inkibra/workflow-api';
import { getWorkflowExecution } from '@inkibra/workflow-api/registry';
import { workflowRoutes } from '@inkibra/workflow-api/workflow.routes';
import { ok } from 'neverthrow';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import { createRoutedWorkflowTransport } from './__tests__/fixtures/routed-workflow-transport';
import {
  cellWorkflowCompletionSchema,
  cellWorkflowInputSchema,
  cellWorkflowSnapshotSchema,
} from './__tests__/workflow-cell-runtime.fixtures.schemas';
import { startOperationWorkflow } from './operation-workflow';
import { createWorkflowCellRuntime } from './workflow-cell-runtime';

const logger = initLogger('operation-workflow.test');
// Runs are only started and cancelled here; no stage executes.
const alarms: CellAlarmRegistry = {
  bindTransaction: () => ({
    schedule: async () => {},
    cancel: async () => {},
    publish: () => {},
  }),
  register: (_name: string, _handler: CellAlarmHandler): CellAlarm => ({
    schedule: async () => {},
    cancel: async () => {},
  }),
};
const probe = defineWorkflow(
  {
    name: 'per-person-probe',
    version: '1.0.0',
    input: cellWorkflowInputSchema,
    snapshot: cellWorkflowSnapshotSchema,
    events: {},
    outputs: {},
    completion: cellWorkflowCompletionSchema,
  },
  {
    initialize: (input) => input,
    events: {},
    stages: {
      start: {
        execute: async (snapshot) =>
          ok({ type: 'complete', result: { value: snapshot.value } }),
      },
    },
  },
);
const fixtures: { stop: () => Promise<void> }[] = [];
afterAll(async () => {
  for (const fixture of fixtures) await fixture.stop();
});

async function cellTransport(name: string) {
  const fixture = await createPgliteWorkflowStorageFixture(name);
  fixtures.push(fixture);
  const context: CellRuntimeContext<typeof fixture.driver> = {
    address: 'workflow/person-1',
    database: fixture.driver,
    alarms,
  };
  const cell = await createWorkflowCellRuntime({
    context,
    logger,
    definitions: new Map([
      [`${probe.name}:${probe.version}`, getWorkflowExecution(probe)],
    ]),
  });
  return createRoutedWorkflowTransport(cell, logger);
}

const declaration = (restartTerminal: boolean | undefined) => ({
  workflowName: probe.name,
  workflowVersion: probe.version,
  cellKey: (input: { value: string }) => input.value,
  startOptions: (input: { value: string }) => ({
    instanceId: `per-person-probe:${input.value}`,
    ...(restartTerminal === undefined ? {} : { restartTerminal }),
  }),
});

describe('startOperationWorkflow restart behaviour', () => {
  test.each([
    // A per-relationship chain: starting the same instance again is that run.
    { restartTerminal: undefined, secondStart: 'cancelled' },
    // A per-request run: a settled run restarts for the next request.
    { restartTerminal: true, secondStart: 'running' },
  ] as const)(
    'a second start of the same instance finds the settled run $secondStart',
    async ({ restartTerminal, secondStart }) => {
      const transport = await cellTransport(
        `operation-workflow-${String(restartTerminal)}`,
      );
      const start = () =>
        startOperationWorkflow({
          workflow: declaration(restartTerminal),
          input: { value: 'person-1' },
          cell: () => transport,
        });
      const first = await start();
      if (first.type !== 'Ok') throw new Error(JSON.stringify(first));
      expect(first.value.id).toBe('per-person-probe:person-1');
      const cancelled = await transport
        .createApiHandler(workflowRoutes.cancelWorkflowInstance)
        .execute(
          {
            body: { instanceId: first.value.id },
            files: undefined,
            pathParams: { address: 'workflow/person-1' },
            pathQuery: {},
          },
          {},
        );
      expect(cancelled.type).toBe('Ok');
      const second = await start();
      if (second.type !== 'Ok') throw new Error(JSON.stringify(second));
      expect(second.value.id).toBe(first.value.id);
      expect(second.value.status).toBe(secondStart);
    },
  );
});
