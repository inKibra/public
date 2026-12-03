// Cloudflare Workflows on Cell: a Worker's `WorkflowEntrypoint` classes,
// and the binding that creates and manages their instances.
//
// The engine is celld's own (`crates/celld/js/services/workflow.js`,
// unchanged): an instance is one cell, named `<workflow>.<instance id>`.
// `run()` executes in that cell and starts from the top on every resume;
// each step's result is kept in the cell's storage, so a finished step
// answers from there and does not run again. A sleep, a retry's wait and a
// wait for an event are the cell's alarm. An instance therefore has what
// any cell has: one owner on the fleet, its writes replicated before its
// effects leave, and its alarm found again when its node is gone.
//
// A step runs in the cell's process, which has no network of its own: its
// `fetch` goes through the node, held until the instance's writes are
// durable, to the hosts its namespace allows.
//
// This file is the host celld's code runs against here.

import { AsyncLocalStorage } from 'node:async_hooks';
import { deserialize, serialize } from 'node:v8';
import { CapabilityError, type CellOptions } from '../cell/cell';
import workflowSource from '../crates/celld/js/services/workflow.js' with { type: 'text' };
import {
  type DurableObjectLike,
  type DurableObjectStateLike,
  durableObjectCell,
} from './workers';

export const WORKFLOW_CELL = 'cf-workflow';
/** A workflow's name and an instance's id are letters, digits, `_` and `-`: a dot joins them into the cell's key. */
export const workflowKey = (workflow: string, instance: string) =>
  `${workflow}.${instance}`;
/** With the longest instance id (100 characters) the key must fit a cell's (160). */
const MAX_WORKFLOW_NAME = 59;
const NAME = /^[a-zA-Z0-9_][a-zA-Z0-9-_]*$/;

/** A `WorkflowEntrypoint` class: `run(event, step)` is the workflow. */
export type WorkflowClass = new (
  ctx: never,
  env: never,
) => { run(event: never, step: never): unknown };

type Frame = Map<unknown, unknown> | undefined;
type Storage = DurableObjectStateLike['storage'];
type Stub = Record<string, (argument?: unknown) => Promise<unknown>>;
type Host = {
  encode(value: unknown): Uint8Array;
  frame: { get(): Frame; set(frame: Frame): void };
  alarmSet(storage: Storage, atMs: number): void;
  alarmDelete(storage: Storage): void;
  workflowClass(workflow: string): {
    className: string | undefined;
    cls: unknown;
  };
  env(): unknown;
  waitUntil(promise: Promise<unknown>): void;
  stub(workflow: string, instance: string): Stub;
};
type InstanceCell = DurableObjectLike &
  Record<string, (argument?: unknown) => Promise<unknown>>;
type Service = (host: Host) => {
  WorkflowCell: new (state: DurableObjectStateLike) => InstanceCell;
  Workflow: new (workflow: string) => object;
};
const service = new Function(
  `${workflowSource as string}\nreturn workflowService;`,
)() as Service;

// The frame that names the step a callback runs in follows it through its awaits.
const frames = new AsyncLocalStorage<Frame>();
const absent = (what: string) => (): never => {
  throw new CapabilityError(`Workflows: ${what} is the instance's cell's`);
};

/** What crosses a call: a value as structured clone carries it (a `Date`, a `Map`, bytes), in base64. */
export const pack = (value: unknown): string =>
  Buffer.from(serialize(value)).toString('base64');
const unpack = (text: string): unknown =>
  deserialize(Buffer.from(text, 'base64'));

/** The instance's methods a binding may call. */
const METHODS = new Set([
  '__wfCreate',
  '__wfStatus',
  '__wfDelete',
  '__wfPause',
  '__wfResume',
  '__wfRestart',
  '__wfTerminate',
  '__wfSendEvent',
]);
type Answer = { ok: string } | { error: { name: string; message: string } };
type InstanceMethods = {
  workflowCall(method: string, argument: string): Promise<Answer>;
};
type Call = (
  target: { cell: string; key: string },
  method: string,
  args: unknown[],
) => Promise<unknown>;

/** An instance's cell as celld's client calls it: each `__wf*` method is one call, and a refusal comes back as the error it was. */
const stubOver =
  (call: Call) =>
  (workflow: string, instance: string): Stub =>
    new Proxy(
      {},
      {
        get: (_target, method) =>
          typeof method !== 'string'
            ? undefined
            : async (argument?: unknown) => {
                const answer = (await call(
                  { cell: WORKFLOW_CELL, key: workflowKey(workflow, instance) },
                  'workflowCall',
                  [method, pack(argument)],
                )) as Answer;
                if ('error' in answer)
                  throw Object.assign(new Error(answer.error.message), {
                    name: answer.error.name,
                  });
                return unpack(answer.ok);
              },
      },
    ) as Stub;

function checkName(workflow: string): void {
  if (!NAME.test(workflow) || workflow.length > MAX_WORKFLOW_NAME)
    throw new CapabilityError(
      `Workflows: ${JSON.stringify(workflow)} is not a workflow name: letters, digits, "_" and "-" (not starting with "-"), at most ${MAX_WORKFLOW_NAME} characters`,
    );
}

/** `env.MY_WORKFLOW`: celld's client (`create`, `createBatch`, `get`, and an instance's `status`, `sendEvent`, `pause`, `resume`, `restart`, `terminate`). */
export function workflowBinding(workflow: string, call: Call): object {
  checkName(workflow);
  const { Workflow } = service({
    encode: (value) => new Uint8Array(serialize(value)),
    stub: stubOver(call),
    frame: { get: absent('a step'), set: absent('a step') },
    alarmSet: absent('an alarm'),
    alarmDelete: absent('an alarm'),
    workflowClass: absent('a run'),
    env: absent('a run'),
    waitUntil: absent('a run'),
  });
  return new Workflow(workflow);
}

/** One instance's object, over its cell's state, and what its cell answers a binding with. */
export function workflowInstance(
  classes: Readonly<Record<string, WorkflowClass>>,
  call: Call,
  state: DurableObjectStateLike,
  env: unknown,
): InstanceCell {
  return new (service({
    encode: (value) => new Uint8Array(serialize(value)),
    frame: {
      get: () => frames.getStore(),
      set: (frame) => frames.enterWith(frame),
    },
    // (The storage's alarm calls write before they return, so inside
    // `transactionSync` the alarm commits with what set it.)
    alarmSet: (storage, atMs) => void storage.setAlarm(atMs),
    alarmDelete: (storage) => void storage.deleteAlarm(),
    workflowClass: (workflow) => ({
      className: classes[workflow]?.name,
      cls: classes[workflow],
    }),
    env: () => env,
    waitUntil: (promise) => state.waitUntil(promise),
    stub: stubOver(call),
  }).WorkflowCell)(state);
}
export const instanceMethods = (object: InstanceCell): InstanceMethods => ({
  async workflowCall(method, argument) {
    try {
      const run = METHODS.has(method) ? object[method] : undefined;
      if (run === undefined)
        throw new Error(`WORKFLOW_ERROR: no such operation ${method}`);
      return { ok: pack(await run.call(object, unpack(argument))) };
    } catch (error) {
      return {
        error: {
          name: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  },
});

/** The deployment's workflow instances: registered by `worker()` for its `workflows`. */
export function workflowCell(
  classes: Readonly<Record<string, WorkflowClass>>,
  call: Call,
  options: Omit<CellOptions, 'id'> = {},
) {
  for (const workflow of Object.keys(classes)) checkName(workflow);
  return durableObjectCell(
    WORKFLOW_CELL,
    (state: DurableObjectStateLike, env) =>
      workflowInstance(classes, call, state, env),
    instanceMethods,
    options,
  );
}

// ---- `cloudflare:workers` and `cloudflare:workflows` ----------------------------

/** The base class of a workflow: `this.env`, `this.ctx`, and `run(event, step)`. */
export class WorkflowEntrypoint<Env = unknown> {
  constructor(
    readonly ctx: unknown,
    readonly env: Env,
  ) {}
}

/** Thrown from a step: the step fails at once, without its retries. (The engine knows it by its name.) */
export class NonRetryableError extends Error {
  constructor(message: string, name = 'NonRetryableError') {
    super(message);
    this.name = name;
  }
}
