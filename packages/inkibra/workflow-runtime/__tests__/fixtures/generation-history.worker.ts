/**
 * A Durable Object workflow cell holding one per-owner instance that restarts
 * for every request, the way ToneTempo generation does (`workflow/<ownerId>`,
 * `restartTerminal`). Each request carries a large payload, emitted as an
 * output the host answers. Every invocation runs under an enforced 16 MiB
 * read budget, the limit the oversized production cell hit. Regression
 * fixture for #1452.
 */
import { ok } from 'neverthrow';
import { Logger } from '@inkibra/logger';
import { DurableSqliteDriver } from '@inkibra/dal-connection/drivers/durable-sqlite-driver';
import { ReadBudget } from '@inkibra/dal-connection/read-safety';
import {
  workflow,
  workflowEventToken,
  type WorkflowOutputConsumer,
} from '@inkibra/workflow-api';
import { getWorkflowExecution } from '@inkibra/workflow-api/registry';
import { createCellRuntime } from '../../../cell-runtime/create-cell-runtime';
import type { CellRuntime } from '../../../cell-runtime/type-cell-runtime';
import { DalWorkflowStorage } from '../../storage-dal';
import {
  createWorkflowCellRuntime,
  type WorkflowCellRuntime,
} from '../../workflow-cell-runtime';
import {
  generationHistoryCompletionSchema,
  generationHistoryInputSchema,
  generationHistoryReplySchema,
} from './generation-history.schemas';

const logger = Logger.createLogger('generation-history-workerd', {}, 'fatal');
const day = 24 * 60 * 60 * 1000;
const replied = {
  name: 'replied' as const,
  schema: generationHistoryReplySchema,
};

const generation = workflow(
  {
    name: 'owner-generation',
    version: '1',
    input: generationHistoryInputSchema,
    completion: generationHistoryCompletionSchema,
    events: { replied },
    outputs: {
      request: {
        schema: generationHistoryInputSchema,
        response: replied,
        answers: { replied: { kind: 'none' as const } },
      },
    },
    retention: {
      historyMs: day,
      receiptMs: 7 * day,
      failedMs: 7 * day,
      pendingEventMs: day,
    },
  },
  async ({ input, step, events }) => {
    const token = workflowEventToken(
      events.replied,
      `generation:${input.requestId}`,
    );
    const emitted = await step.emitOutput('request', input, {
      inputName: 'replied',
      token,
    });
    if (emitted.isErr())
      return step.fail({ type: 'failure', reason: 'emit failed' });
    await step.waitForAny({
      name: `generation:${input.requestId}`,
      tokens: [token],
    });
    return ok({ requestId: input.requestId });
  },
);

const instanceId = (owner: string) => `owner-generation:${owner}`;

/** Each invocation under production's cell limits, enforced. */
function budgeted<T>(work: () => Promise<T>): Promise<T> {
  return new ReadBudget({
    rowsRead: 100_000,
    returnedBytes: 16 * 1024 * 1024,
    maxPageSize: 1000,
  }).runInvocation(work);
}

export class GenerationHistoryObject {
  private readonly cell: CellRuntime<
    DurableSqliteDriver,
    { workflows: WorkflowCellRuntime; storage: DalWorkflowStorage },
    'workflow/generation-history'
  >;

  constructor(private readonly state: DurableObjectState) {
    let runtime: WorkflowCellRuntime | undefined;
    // The host: answers each request the way the generation host replies.
    const host: WorkflowOutputConsumer = {
      consumerId: 'generation-host',
      route: 'generation-host',
      application: 'external',
      leaseMs: 30_000,
      maxAttempts: 3,
      retryDelayMs: 1_000,
      apply: async () =>
        ok({ appliedAt: new Date().toISOString(), data: { answered: true } }),
      afterCheckpoint: async (claim) => {
        if (runtime === undefined) throw new Error('Cell is not ready');
        const reply = await runtime.runtime.emitEventToInstanceAndReport({
          instanceId: claim.output.workflowInstanceId,
          workflowName: claim.output.workflowName,
          workflowVersion: claim.output.workflowVersion,
          eventName: claim.output.correlation.inputName,
          token: claim.output.correlation.token,
          payload: { responseKind: 'replied' },
        });
        if (reply.isErr()) return reply.map(() => undefined);
        return ok(undefined);
      },
    };
    this.cell = createCellRuntime({
      address: 'workflow/generation-history',
      state,
      logger,
      createDatabase: (storage) => DurableSqliteDriver.fromStorage(storage),
      start: async (context) => {
        runtime = await createWorkflowCellRuntime({
          context,
          logger,
          definitions: new Map([
            [
              `${generation.name}:${generation.version}`,
              getWorkflowExecution(generation),
            ],
          ]),
          outputConsumer: host,
          sweepRetainedInstances: true,
        });
        return {
          workflows: runtime,
          storage: new DalWorkflowStorage(context.database, logger),
        };
      },
    });
  }

  alarm(): Promise<void> {
    return budgeted(() => this.cell.alarm());
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // Raw SQL is the fixture's own measuring tape: it never enters a budget.
    if (url.pathname === '/footprint') return this.footprint(url);
    return budgeted(() => this.handle(url));
  }

  /** Rows and stored bytes of one instance, events and outputs included. */
  private async footprint(url: URL): Promise<Response> {
    await this.cell.ready;
    const id = instanceId(url.searchParams.get('owner') ?? '');
    const [row] = this.state.storage.sql
      .exec<{ rows: number; bytes: number; live: number }>(
        `SELECT count(*) AS "rows", coalesce(sum(length("data")), 0) AS "bytes",
                count(*) FILTER (WHERE "deleted" IS NULL) AS "live"
           FROM "workflow_runtime"
          WHERE "id" = ? OR json_extract("data", '$.instanceId') = ?`,
        id,
        id,
      )
      .toArray();
    return Response.json(row);
  }

  private async handle(url: URL): Promise<Response> {
    const { modules } = await this.cell.ready;
    const owner = url.searchParams.get('owner') ?? '';
    const context = 'x'.repeat(
      Number(url.searchParams.get('kb') ?? '1') * 1024,
    );
    switch (url.pathname) {
      case '/generate': {
        const started = await generation.start(
          modules.workflows.runtime,
          { requestId: url.searchParams.get('request') ?? '', context },
          { instanceId: instanceId(owner), restartTerminal: true },
        );
        if (started.isErr())
          return new Response(started.error.message, { status: 500 });
        return Response.json({ status: started.value.status });
      }
      case '/seed-legacy-run': {
        // What a run left behind before #1452: a restart kept every earlier
        // run's rows. Written as running history so nothing executes it yet.
        const storage = modules.storage;
        const id = instanceId(owner);
        const input = {
          requestId: url.searchParams.get('request') ?? '',
          context,
        };
        const now = new Date().toISOString();
        const existing = await storage.getInstance(id);
        const started = {
          eventType: 'started' as const,
          payload: { input, definitionKind: 'function' },
          timestamp: now,
        };
        if (existing === null) {
          await storage.saveInstance(
            {
              id,
              workflowName: generation.name,
              version: generation.version,
              status: 'running',
              definitionKind: 'function',
              currentStage: '__function__',
              snapshot: {},
              input,
              eventTokens: [],
              contextData: {},
              created: now,
              modified: now,
            },
            [started],
          );
        } else {
          await storage.commitTransition({
            instanceId: id,
            updates: { input },
            events: [started],
            now,
          });
        }
        return Response.json({ seeded: true });
      }
      case '/seed-retained': {
        // A finished run whose retention elapsed while the cell slept: written
        // past the runtime, so no wake of its own removes it.
        const storage = modules.storage;
        const id = instanceId(owner);
        const now = new Date().toISOString();
        const input = { requestId: 'retained', context };
        await storage.saveInstance({
          id,
          workflowName: generation.name,
          version: generation.version,
          status: 'running',
          definitionKind: 'function',
          currentStage: '__function__',
          snapshot: {},
          input,
          eventTokens: [],
          contextData: {},
          created: now,
          modified: now,
        });
        await storage.commitTransition({
          instanceId: id,
          updates: {
            status: 'completed',
            snapshot: { requestId: 'retained' },
          },
          events: [{ eventType: 'completed', payload: {}, timestamp: now }],
          terminalOutput: {
            kind: 'terminal',
            name: 'completed',
            payload: { requestId: 'retained' },
            status: 'completed',
          },
          retainUntil: new Date(
            Date.now() - Number(url.searchParams.get('elapsedMs') ?? '0'),
          ).toISOString(),
          now,
        });
        return Response.json({ seeded: true });
      }
      case '/instance': {
        const instance = await modules.workflows.runtime.getWorkflowInstance(
          instanceId(owner),
        );
        if (instance.isErr())
          return new Response(instance.error.message, { status: 500 });
        return Response.json({
          status: instance.value?.status ?? null,
          requestId:
            typeof instance.value?.input === 'object' &&
            instance.value.input !== null &&
            'requestId' in instance.value.input
              ? instance.value.input.requestId
              : null,
        });
      }
      case '/restart':
        // A fresh cell over the same storage, as after a deploy.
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
