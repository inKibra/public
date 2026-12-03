# @inkibra/workflow-api

Portable workflow authoring contracts and the cell client for durable workflows.

## Authoring APIs

The package keeps both supported authoring styles:

- staged workflows: `defineWorkflow`, `stage`, `transition`, `sleep`, `waitFor`, `complete`, and `failure`
- function workflows: `workflow`, `event`, and the `step` API

```typescript
import { complete, defineWorkflow, stage } from '@inkibra/workflow-api';

export const example = defineWorkflow('example', {
  start: stage(async (input: { value: string }) =>
    complete({ result: { value: input.value } }),
  ),
});
```

```typescript
import { workflow } from '@inkibra/workflow-api';

export const example = workflow(
  { name: 'example', version: '1.0.0' },
  async ({ input, step }) => {
    const value = await step.run({ name: 'read-value' }, async () => input.value);
    return { value };
  },
);
```

Open instances resolve their definition by stored `(name, version)` and replay by step name. Before renaming or reordering steps, changing operations, or bumping a version, read [changing a deployed workflow](../../../skills/data-access/references/workflow-versions.md).

Function workflow steps also include
`step.runOperation(op, input, { retry, timeout })` and
`step.runOperations(op, inputs, { name, retry, timeout })`, which emit
operations, wait for their replies and retry results reporting
`status: 'retryable-failure'` (retried inputs are built per attempt:
`(attempt) => input`). `timeout` bounds each attempt's wait for its reply: a
dead-lettered output never gets one, so an unanswered attempt is retried and,
after the last, fails with `reply`. Without it the wait is unbounded.
`step.startWorkflow(definition, input, { instanceId })` durably starts another
workflow in the same cell. The handler receives its own `instanceId`,
unique per run.

An output contract may carry `modelView` and a contract
`completionModelView` (`defineWorkflowModelView(schema, viewSchema, project)`):
what a model may see of that payload, as data. Hosts that show workflow values
to a model apply it; see the ai-construct README's model-context boundary.

## Schedules

A workflow body is one run of the work; it does not loop. Recurrence is a
schedule:

```typescript
import { schedule } from '@inkibra/workflow-api';

// completion schema: ScheduledRun<Detail> = { status: 'idle' } | { status: 'worked'; detail }
const dispatch = schedule(dispatchWorkflow, {
  id: 'for-you-dispatch',
  input: { dispatchBatchSize: 200 },
  every: { base: '5m', cap: '1d' }, // or cron: '0 * * * *', timezone?: 'UTC'
  nudge: { delay: '2m' }, // optional; default: a nudge runs at once
  onFailure: { retryAfter: '5m' },
});
```

An adaptive schedule doubles its interval after each `{ status: 'idle' }` run
up to `cap` and returns to `base` after a `{ status: 'worked', detail }` run;
a cron schedule runs at fixed times. A failed run is retried after
`onFailure.retryAfter`. `onFailure.maxRetries` bounds the retries of one
scheduled run; after the last, the schedule waits for its next scheduled run
(without it, retries continue until then, or forever on an adaptive schedule).
`onFailure.backoff` grows later waits: a multiplier (`{ retryAfter: '15m',
backoff: 2 }` waits 15m, 30m, 1h, …) or the waits of the retries after the
first, the last repeating (`{ retryAfter: '15m', backoff: ['30m', '2h'] }`).
On a cron schedule a retry never passes the next cron time, which starts the
count again. The retry count lives in the scheduler's snapshot, so retries
survive restarts and add no history. Occurrences never overlap: each is its own instance,
`<scheduleId>:<generation>.<n>`, started in the workflow's cell by one
`current-stage` scheduler instance (`workflow-schedule:<scheduleId>`).
`applyWorkflowScheduleOverride` applies a per-environment
`{ enabled, base, cap, cron, timezone, retryAfter, maxRetries, backoff, timeout, nudgeDelay }`.

`createWorkflowScheduleClient()` ensures a cell's declared schedules
(`workflow.ensureSchedules`, run on deploy) and nudges one
(`workflow.nudgeSchedule`). A nudge says there is work: the schedule runs
`nudge.delay` after the first nudge not yet served (at once by default), at
its base interval. Later nudges never move that run back, so a burst batches
into one run and steady nudges still run once per delay; nudges during a run
lead to one follow-up run, `nudge.delay` after the first of them.

## Cell client

`createWorkflowClient()` invokes a workflow cell through `@inkibra/cell`. The portable API does not depend on Worker, Durable Object, Redis, BullMQ, or DAL implementations.

Hosted execution, SQLite persistence, and alarm-driven scheduling belong to `@inkibra/workflow-runtime`.

## License

SEE LICENSE
