/**
 * A Durable Object cell that hosts the workflow runtime the way production
 * does: `createCellRuntime` (its alarm coordinator on Durable Object storage),
 * a `DurableSqliteDriver`, and `createWorkflowCellRuntime`. The platform alarm
 * fires on its own when due. Regression fixture for #1396.
 */
import { ok } from 'neverthrow';
import { Logger } from '@inkibra/logger';
import { DurableSqliteDriver } from '@inkibra/dal-connection/drivers/durable-sqlite-driver';
import {
  complete,
  defineWorkflow,
  failure,
  sleep,
  workflow,
} from '@inkibra/workflow-api';
import { getWorkflowExecution } from '@inkibra/workflow-api/registry';
import { createCellRuntime } from '../../../cell-runtime/create-cell-runtime';
import type { CellRuntime } from '../../../cell-runtime/type-cell-runtime';
import {
  createWorkflowCellRuntime,
  type WorkflowCellRuntime,
} from '../../workflow-cell-runtime';
import {
  stagedSleepCompletionSchema,
  stagedSleepInputSchema,
  stagedSleepSnapshotSchema,
  stagedSleepTimingSchema,
} from './staged-sleep.schemas';

const logger = Logger.createLogger('staged-sleep-workerd', {}, 'fatal');

/** When each stage execution ran, per instance (this isolate only). */
const stageRuns = new Map<string, { stage: string; at: number }[]>();
function recordRun(instanceId: string, stage: string): number {
  const at = Date.now();
  const runs = stageRuns.get(instanceId) ?? [];
  runs.push({ stage, at });
  stageRuns.set(instanceId, runs);
  return at;
}

/** Objects built in this isolate: a restart builds another. */
let constructed = 0;

const stagedSleep = defineWorkflow(
  {
    name: 'staged-sleep',
    version: '1.0.0',
    input: stagedSleepInputSchema,
    snapshot: stagedSleepSnapshotSchema,
    events: {},
    outputs: {},
    completion: stagedSleepCompletionSchema,
  },
  {
    initialize: (input) => ({ sleepMs: input.sleepMs, sleptAt: null }),
    events: {},
    stages: {
      start: {
        execute: async (snapshot, context) => {
          const sleptAt = recordRun(context.instanceId, 'start');
          return ok(
            sleep(snapshot.sleepMs, {
              snapshot: { ...snapshot, sleptAt },
              next: 'finish',
            }),
          );
        },
      },
      finish: {
        execute: async (snapshot, context) => {
          const finishedAt = recordRun(context.instanceId, 'finish');
          return ok(
            complete({
              result: { sleptAt: snapshot.sleptAt ?? -1, finishedAt },
            }),
          );
        },
      },
    },
  },
);

const stagedRetry = defineWorkflow(
  {
    name: 'staged-retry',
    version: '1.0.0',
    input: stagedSleepInputSchema,
    snapshot: stagedSleepSnapshotSchema,
    events: {},
    outputs: {},
    completion: stagedSleepCompletionSchema,
  },
  {
    initialize: (input) => ({ sleepMs: input.sleepMs, sleptAt: null }),
    events: {},
    stages: {
      start: {
        execute: async (snapshot, context) => {
          const at = recordRun(context.instanceId, 'start');
          const runs = stageRuns.get(context.instanceId) ?? [];
          if (runs.length < 2)
            return ok(
              failure({
                reason: 'briefly unavailable',
                retry: { maxAttempts: 2, backoffMs: snapshot.sleepMs },
              }),
            );
          return ok(
            complete({
              result: { sleptAt: runs[0]?.at ?? -1, finishedAt: at },
            }),
          );
        },
      },
    },
  },
);

/** Other work in the same cell: each start is an alarm wake of its own. */
const quick = defineWorkflow(
  {
    name: 'staged-sleep-quick',
    version: '1.0.0',
    input: stagedSleepInputSchema,
    snapshot: stagedSleepSnapshotSchema,
    events: {},
    outputs: {},
    completion: stagedSleepCompletionSchema,
  },
  {
    initialize: (input) => ({ sleepMs: input.sleepMs, sleptAt: null }),
    events: {},
    stages: {
      start: {
        execute: async (_snapshot, context) => {
          const at = recordRun(context.instanceId, 'start');
          return ok(complete({ result: { sleptAt: at, finishedAt: at } }));
        },
      },
    },
  },
);

/** The function-workflow sleep production workflows use (`step.sleep`). */
const functionSleep = workflow(
  {
    name: 'function-sleep',
    version: '1.0.0',
    input: stagedSleepInputSchema,
    completion: stagedSleepCompletionSchema,
    events: {},
    outputs: {},
  },
  async ({ instanceId, input, step }) => {
    const slept = await step.run(
      { name: 'slept-at', schema: stagedSleepTimingSchema },
      async () => ({ at: recordRun(instanceId, 'start') }),
    );
    await step.sleep('hold', input.sleepMs);
    return ok({
      sleptAt: slept.at,
      finishedAt: recordRun(instanceId, 'finish'),
    });
  },
);

const definitions = { stagedSleep, stagedRetry, quick, functionSleep };
type DefinitionKey = keyof typeof definitions;
function isDefinitionKey(value: string): value is DefinitionKey {
  return Object.hasOwn(definitions, value);
}

export class StagedSleepObject {
  private readonly cell: CellRuntime<
    DurableSqliteDriver,
    { workflows: WorkflowCellRuntime },
    'workflow/staged-sleep'
  >;

  constructor(private readonly state: DurableObjectState) {
    constructed += 1;
    this.cell = createCellRuntime({
      address: 'workflow/staged-sleep',
      state,
      logger,
      createDatabase: (storage) => DurableSqliteDriver.fromStorage(storage),
      start: async (context) => ({
        workflows: await createWorkflowCellRuntime({
          context,
          logger,
          definitions: new Map(
            Object.values(definitions).map((definition) => [
              `${definition.name}:${definition.version}`,
              getWorkflowExecution(definition),
            ]),
          ),
        }),
      }),
    });
  }

  alarm(): Promise<void> {
    return this.cell.alarm();
  }

  async fetch(request: Request): Promise<Response> {
    const { modules } = await this.cell.ready;
    const runtime = modules.workflows.runtime;
    const url = new URL(request.url);
    const instanceId = url.searchParams.get('id') ?? '';
    switch (url.pathname) {
      case '/start': {
        const kind = url.searchParams.get('kind') ?? '';
        if (!isDefinitionKey(kind))
          return new Response('unknown kind', { status: 400 });
        const started = await definitions[kind].start(
          runtime,
          { sleepMs: Number(url.searchParams.get('ms') ?? '0') },
          { instanceId },
        );
        if (started.isErr())
          return new Response(started.error.message, { status: 500 });
        return Response.json({ startedAt: Date.now() });
      }
      case '/instance': {
        const instance = await runtime.getWorkflowInstance(instanceId);
        if (instance.isErr())
          return new Response(instance.error.message, { status: 500 });
        return Response.json({
          now: Date.now(),
          constructed,
          status: instance.value?.status ?? null,
          currentStage: instance.value?.currentStage ?? null,
          waitTimeoutAt: instance.value?.waitTimeoutAt ?? null,
          snapshot: instance.value?.snapshot ?? null,
          runs: stageRuns.get(instanceId) ?? [],
        });
      }
      case '/cancel':
        return Response.json({
          cancelled: await runtime.cancelWorkflowInstance({
            instanceId,
            reason: 'test',
          }),
        });
      case '/alarm':
        return Response.json({ alarm: await this.state.storage.getAlarm() });
      case '/restart':
        // Reset the object: the next request builds a fresh cell runtime, with
        // no in-memory jobs, over the same durable storage.
        this.state.abort('restart');
        return new Response('unreachable', { status: 500 });
      default:
        return new Response('not found', { status: 404 });
    }
  }
}

export default {
  fetch(request: Request, env: { DURABLE: DurableObjectNamespace }) {
    const url = new URL(request.url);
    const cell = url.searchParams.get('cell') ?? 'default';
    return env.DURABLE.get(env.DURABLE.idFromName(cell)).fetch(request);
  },
};
