// Cron Triggers: celld's cron cell class and its Rust decisions (the policy
// library), over a state that records the alarm. drills/cron.ts runs the
// same on a fleet.

import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { join } from 'node:path';
import { CALLER_HEADER, SELF_CALLER } from '../cell/cell';
import { CRON_ROUTE, checkCrons, cronRoute, cronService } from './cron';
import { policy } from './policy';

const ask = policy(
  'cell_cron_policy',
  'CRON_ERROR',
  process.env.CELL_POLICY_LIB ??
    join(import.meta.dir, '../target/lab/libcellpolicy.so'),
);
const at = (time: string) => Date.parse(`2026-03-10T${time}Z`);
afterEach(() => setSystemTime());

type Ran = { cron: string; scheduledTime: number };
/** A schedule over `crons`, with the alarm it armed and the occurrences it ran; `fail` says which throw. */
function schedule(
  crons: string[],
  fail: (ran: Ran, attempt: number) => boolean | 'noRetry' = () => false,
) {
  let alarm: number | null = null;
  const ran: Ran[] = [];
  const { CronSchedule } = cronService({
    crons: () => crons,
    plan: (list, firedMs, nowMs, retry, failed) =>
      JSON.parse(
        ask(
          JSON.stringify({
            op: 'plan',
            crons: list,
            firedMs,
            nowMs,
            retry,
            failed,
          }),
        ),
      ),
    async run(controller) {
      const occurrence = {
        cron: controller.cron,
        scheduledTime: controller.scheduledTime,
      };
      ran.push(occurrence);
      const failed = fail(
        occurrence,
        ran.filter(
          (earlier) =>
            earlier.cron === occurrence.cron &&
            earlier.scheduledTime === occurrence.scheduledTime,
        ).length,
      );
      if (failed === 'noRetry') controller.noRetry();
      if (failed !== false) throw new Error('the handler failed');
    },
  });
  const state = {
    storage: {
      getAlarm: async () => alarm,
      setAlarm: async (time: number) => void (alarm = time),
      deleteAlarm: async () => void (alarm = null),
    },
  };
  const object = new CronSchedule(state as never);
  return {
    ran,
    alarm: () => alarm,
    arm: () => object.fetch(new Request('http://cron/arm')),
    /** The armed alarm fires, at its time. */
    async fire() {
      if (alarm === null) throw new Error('no alarm is armed');
      const scheduledTime = alarm;
      setSystemTime(new Date(scheduledTime + 20));
      await object.alarm?.({ scheduledTime, retryCount: 0, isRetry: false });
    },
  };
}

test('arming sets the alarm for the next occurrence, and leaves a due one alone', async () => {
  setSystemTime(new Date(at('12:02:30')));
  const cron = schedule(['*/5 * * * *']);
  await cron.arm();
  expect(cron.alarm()).toBe(at('12:05:00'));
  // Another node arms too; then the fleet is late.
  await cron.arm();
  expect(cron.alarm()).toBe(at('12:05:00'));
  setSystemTime(new Date(at('12:07:00')));
  await cron.arm();
  expect(cron.alarm()).toBe(at('12:05:00'));
  expect(cron.ran).toEqual([]);
});

test('an occurrence runs each expression it belongs to, with its expression and its minute', async () => {
  setSystemTime(new Date(at('12:02:30')));
  const cron = schedule(['*/5 * * * *', '10 12 * * *', '0 0 1 1 *']);
  await cron.arm();
  await cron.fire();
  expect(cron.ran).toEqual([
    { cron: '*/5 * * * *', scheduledTime: at('12:05:00') },
  ]);
  expect(cron.alarm()).toBe(at('12:10:00'));
  await cron.fire();
  expect(cron.ran.slice(1)).toEqual([
    { cron: '*/5 * * * *', scheduledTime: at('12:10:00') },
    { cron: '10 12 * * *', scheduledTime: at('12:10:00') },
  ]);
  expect(cron.alarm()).toBe(at('12:15:00'));
});

test('a failed expression is tried again before the next occurrence, alone, as the same occurrence', async () => {
  setSystemTime(new Date(at('12:02:30')));
  const cron = schedule(
    ['*/5 * * * *', '5 12 * * *'],
    (ran, attempt) => ran.cron === '5 12 * * *' && attempt === 1,
  );
  await cron.arm();
  await cron.fire();
  const retryAt = cron.alarm();
  expect(retryAt).toBeGreaterThan(at('12:05:00'));
  expect(retryAt).toBeLessThan(at('12:10:00'));
  await cron.fire();
  expect(cron.ran).toEqual([
    { cron: '*/5 * * * *', scheduledTime: at('12:05:00') },
    { cron: '5 12 * * *', scheduledTime: at('12:05:00') },
    { cron: '5 12 * * *', scheduledTime: at('12:05:00') },
  ]);
  expect(cron.alarm()).toBe(at('12:10:00'));
});

test('noRetry() gives the occurrence up; a handler that always fails does not hold the next occurrence back', async () => {
  setSystemTime(new Date(at('12:02:30')));
  const gaveUp = schedule(['*/5 * * * *'], () => 'noRetry');
  await gaveUp.arm();
  await gaveUp.fire();
  expect(gaveUp.alarm()).toBe(at('12:10:00'));

  setSystemTime(new Date(at('12:02:30')));
  const failing = schedule(['* * * * *'], () => true);
  await failing.arm();
  for (let n = 0; n < 12; n++) await failing.fire();
  // Every minute was attempted, and no alarm was ever armed past the next minute.
  const minutes = [...new Set(failing.ran.map((ran) => ran.scheduledTime))];
  expect(minutes.length).toBeGreaterThan(1);
  expect(minutes).toEqual(minutes.map((_, n) => at('12:03:00') + n * 60_000));
});

test('a release without crons retires the cell', async () => {
  setSystemTime(new Date(at('12:02:30')));
  const crons = ['*/5 * * * *'];
  const cron = schedule(crons);
  await cron.arm();
  crons.length = 0;
  await cron.fire();
  expect(cron.ran).toEqual([]);
  expect(cron.alarm()).toBeNull();
});

test('expressions are checked by the parser that schedules them', () => {
  expect(
    checkCrons(['*/5 * * * *', '0 9 * * MON-FRI', '0 0 L * *'], ask),
  ).toEqual([]);
  const bad = checkCrons(['* * * * *', 'every minute', '61 * * * *'], ask);
  expect(bad.map(({ index }) => index)).toEqual([1, 2]);
});

test("the app's route runs scheduled() and waits for its waitUntil work; a failure is answered, not thrown", async () => {
  const done: string[] = [];
  const context = { waitUntil(_promise: Promise<unknown>) {} };
  const request = (caller = SELF_CALLER) =>
    new Request(`http://app${CRON_ROUTE}`, {
      method: 'POST',
      headers: { [CALLER_HEADER]: caller },
      body: JSON.stringify({ cron: '* * * * *', scheduledTime: 60_000 }),
    });
  const route = cronRoute<object, typeof context>((controller, _env, ctx) => {
    done.push(`${controller.cron} ${controller.scheduledTime}`);
    ctx.waitUntil(Bun.sleep(30).then(() => done.push('after')));
  });
  const answer = await route(request(), () => ({}), context);
  expect(await answer?.json()).toEqual({});
  expect(done).toEqual(['* * * * * 60000', 'after']);
  // Only the deployment's own cells reach it.
  expect(await route(request('ingress'), () => ({}), context)).toBeUndefined();

  const failing = cronRoute<object, typeof context>((controller) => {
    controller.noRetry();
    throw new RangeError('no');
  });
  expect(await (await failing(request(), () => ({}), context))?.json()).toEqual(
    { error: 'RangeError: no', noRetry: true },
  );
  expect(
    await (
      await cronRoute<object, typeof context>(undefined)(
        request(),
        () => ({}),
        context,
      )
    )?.json(),
  ).toEqual({
    error: 'a cron trigger needs the Worker to export a `scheduled` handler',
  });
});
