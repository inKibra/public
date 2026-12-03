// Cron Triggers (Wrangler's `triggers.crons`) on Cell: the Worker's
// `scheduled()` handler runs once for each occurrence of each expression,
// once for the whole fleet.
//
// The schedule is celld's reserved cron cell
// (`crates/celld/js/services/cron.js`, unchanged), hosted here as one cell
// of the deployment: its alarm is the next occurrence, so the fleet's
// ownership of that one cell is what makes a trigger fire once and not once
// per node, and a node that dies takes no occurrence with it. The decisions
// (which expressions an occurrence belongs to, when to arm next, the retry
// backoff) are celld's Rust (`celld_logic::cron`), loaded into the cell's
// process as a library (`crates/policy`).
//
// The cell is armed when a release lands (`onDeploy`), from the expressions
// in that release, so a changed schedule needs nothing else. The handler
// runs in the Worker's app process: the cell asks it and waits, and a
// handler that fails is tried again with the alarm's backoff, never past
// the next occurrence.

import {
  appFetch,
  CALLER_HEADER,
  type CellOptions,
  SELF_CALLER,
} from '../cell/cell';
import cronSource from '../crates/celld/js/services/cron.js' with { type: 'text' };
import { policy } from './policy';
import {
  type DurableObjectLike,
  type DurableObjectStateLike,
  durableObjectCell,
} from './workers';

export const CRON_CELL = 'cron';
/** The one cell that carries a deployment's schedule. */
export const CRON_KEY = 'schedule';
export const CRON_ROUTE = '/__cell/scheduled';

type Plan = { matching: number[]; armAt: number | null; armIsRetry: boolean };
type Controller = { scheduledTime: number; cron: string; noRetry(): void };
type Host = {
  crons(): readonly string[];
  plan(
    crons: readonly string[],
    firedMs: number,
    nowMs: number,
    retry: number,
    failed: boolean,
  ): Plan;
  run(controller: Controller): Promise<void>;
};
type Service = (host: Host) => {
  CronSchedule: new (state: DurableObjectStateLike) => DurableObjectLike;
};

type Ask = (request: string) => string;
let asked: Ask | undefined;
const cronPolicy = (): Ask => {
  asked ??= policy('cell_cron_policy', 'CRON_ERROR');
  return asked;
};

/** The expressions that do not parse, each with why (celld's parser, which follows Cloudflare's syntax). */
export function checkCrons(
  crons: readonly string[],
  ask: Ask = cronPolicy(),
): { index: number; error: string }[] {
  return JSON.parse(ask(JSON.stringify({ op: 'check', crons }))) as {
    index: number;
    error: string;
  }[];
}

/**
 * A release's cron expressions: the same in every environment, or by
 * environment (`(environment) => environment.name === 'main' ? [...] : []`).
 */
export type Crons =
  | readonly string[]
  | ((environment: {
      /** The environment's name on its fleet (`main`, `pr-123`). */
      name: string;
      deployment: string;
    }) => readonly string[]);

/** celld's cron cell class over a host. */
export function cronService(host: Host) {
  return (
    new Function(`${cronSource as string}\nreturn cronService;`)() as Service
  )(host);
}

/** The deployment's schedule: registered by `worker()` for its `triggers.crons`. */
export function cronCell(
  declared: Crons,
  options: Omit<CellOptions, 'id' | 'onDeploy'> = {},
) {
  // Each schedule's state and expressions, for what an operator asks of it.
  const schedules = new WeakMap<
    object,
    { state: DurableObjectStateLike; crons: readonly string[] }
  >();
  const of = (object: object) => {
    const schedule = schedules.get(object);
    if (schedule === undefined) throw new Error('CRON_ERROR: no schedule');
    return schedule;
  };
  const run = async (controller: Controller): Promise<void> => {
    const response = await appFetch(
      new Request(`http://app${CRON_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cron: controller.cron,
          scheduledTime: controller.scheduledTime,
        }),
      }),
    );
    const outcome = (
      response.status === 200
        ? await response.json()
        : {
            error: `the app answered ${response.status}: ${(await response.text()).slice(0, 200)}`,
          }
    ) as { error?: string; noRetry?: boolean };
    if (outcome.noRetry === true) controller.noRetry();
    if (outcome.error !== undefined) throw new Error(outcome.error);
  };
  const plan: Host['plan'] = (list, firedMs, nowMs, retry, failed) =>
    JSON.parse(
      cronPolicy()(
        JSON.stringify({
          op: 'plan',
          crons: list,
          firedMs,
          nowMs,
          retry,
          failed,
        }),
      ),
    ) as Plan;
  return durableObjectCell(
    CRON_CELL,
    (state: DurableObjectStateLike, _env, release) => {
      // The environment's own expressions: a release can declare them by
      // environment (none in a preview, say).
      const crons =
        typeof declared === 'function'
          ? declared({
              name: release.environment,
              deployment: release.deployment,
            })
          : declared;
      const schedule = new (cronService({
        crons: () => crons,
        plan,
        run,
      }).CronSchedule)(state);
      schedules.set(schedule, { state, crons });
      return schedule;
    },
    (object) => ({
      /** An operator's: the expressions this release declares, and when the schedule next wakes. */
      async cronStatus(): Promise<{
        crons: readonly string[];
        next: number | null;
      }> {
        const { state, crons } = of(object);
        return { crons, next: await state.storage.getAlarm() };
      },
      /**
       * An operator's: runs `scheduled()` now for one expression (or each),
       * as the occurrence of the current minute. Outside the schedule: it
       * is not retried and moves no alarm.
       */
      async cronRun(
        only?: string,
      ): Promise<{ cron: string; ok: boolean; error?: string }[]> {
        const { crons } = of(object);
        const scheduledTime = Math.floor(Date.now() / 60_000) * 60_000;
        const out: { cron: string; ok: boolean; error?: string }[] = [];
        for (const cron of crons.filter(
          (expression) => only === undefined || expression === only,
        )) {
          try {
            await run({ cron, scheduledTime, noRetry() {} });
            out.push({ cron, ok: true });
          } catch (error) {
            out.push({
              cron,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (out.length === 0)
          throw new Error(
            only === undefined
              ? 'CRON_ERROR: this release declares no cron expressions'
              : `CRON_ERROR: this release declares no expression ${JSON.stringify(only)}`,
          );
        return out;
      },
      /** A release landed: an expression that does not parse stops here, where the deploy reports it. */
      async onDeploy(): Promise<{ crons: readonly string[] }> {
        const { crons } = of(object);
        const bad = checkCrons(crons);
        if (bad.length > 0)
          throw new Error(
            `CRON_ERROR: ${bad.map(({ index, error }) => `${JSON.stringify(crons[index])}: ${error}`).join('; ')}`,
          );
        await object.fetch(new Request('http://cron/arm'));
        return { crons };
      },
    }),
    {
      ...options,
      onDeploy: { keys: [CRON_KEY] },
      restricted: {
        cronStatus: ['ingress'],
        cronRun: ['ingress'],
        ...options.restricted,
      },
    },
  );
}

// ---- the app process ----------------------------------------------------------

type Handler<Env, Context> = (
  controller: Controller,
  env: Env,
  ctx: Context,
) => unknown;

/**
 * The app process's side: an occurrence from the deployment's cron cell,
 * run through the Worker's `scheduled()` handler. It answers when the
 * handler and what it left with `waitUntil` are done.
 */
export function cronRoute<
  Env,
  Context extends { waitUntil(promise: Promise<unknown>): void },
>(handler: Handler<Env, Context> | undefined) {
  return async (
    request: Request,
    env: () => Env,
    ctx: Context,
  ): Promise<Response | undefined> => {
    if (
      new URL(request.url).pathname !== CRON_ROUTE ||
      request.method !== 'POST' ||
      request.headers.get(CALLER_HEADER) !== SELF_CALLER
    )
      return undefined;
    const { cron, scheduledTime } = (await request.json()) as {
      cron: string;
      scheduledTime: number;
    };
    if (handler === undefined)
      return Response.json({
        error:
          'a cron trigger needs the Worker to export a `scheduled` handler',
      });
    let noRetry = false;
    // The occurrence's own waitUntil work: the event is done when it is.
    const pending: Promise<unknown>[] = [];
    const context: Context = Object.create(ctx, {
      waitUntil: {
        value(promise: Promise<unknown>) {
          pending.push(Promise.resolve(promise));
          ctx.waitUntil(promise);
        },
      },
    }) as Context;
    try {
      await handler(
        {
          scheduledTime,
          cron,
          noRetry() {
            noRetry = true;
          },
        },
        env(),
        context,
      );
      // (A waitUntil promise may add another.)
      for (let done = 0; done < pending.length; done++) await pending[done];
      return Response.json({});
    } catch (error) {
      console.error(
        `scheduled handler for cron ${JSON.stringify(cron)} failed:`,
        error,
      );
      return Response.json({
        error:
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
        noRetry,
      });
    }
  };
}
