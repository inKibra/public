// Spike 12: an alarm whose handler outruns its deadline is retried.
//
// The pilot found a ConstructCell alarm overdue for over ten minutes: its
// firing hung until the alarm's deadline, and the core's retry then queued
// behind the handler, which was still running in the executor and holding
// the cell's input gate. A Durable Object is reset when its alarm passes its
// wall-clock limit; the engine now replaces the cell's executor in place.
//
// One node, the alarm deadline at 3 s. The fixture's `hang` alarm never
// finishes its first firing; the retry must complete.
//
// usage: bun drills/alarm-deadline.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { deploy } from '../cli/release';
import { callCell, Fleet, log, waitFor } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/alarm-deadline' },
    out: { type: 'string', default: '/tmp/inkibra-cell/alarm-deadline.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = {};
try {
  const bucket = await fleet.bucket('cell-alarm-deadline', 19790);
  await deploy({
    store: bucket.store,
    bundle: fleet.build('v1'),
    deployment: 'web',
    environment: 'pilot',
    vars: {},
  });
  const port = 19792;
  await fleet.start({
    name: 'deadline-0',
    port,
    bucket,
    deployment: 'web',
    environment: 'pilot',
    env: { CELLD_ALARM_DEADLINE_MS: '3000' },
  });
  const armed = await callCell(port, 'counter:hang', 'arm', ['hang', 500]);
  if (!armed.ok) throw new Error(`arm: ${armed.code} ${armed.message ?? ''}`);
  const started = Date.now();
  const ms = await waitFor(
    'the retry completed the hung alarm',
    async () => {
      const fired = await callCell<{ name: string }[]>(
        port,
        'counter:hang',
        'fired',
        [],
      );
      return fired.ok && fired.value.some((f) => f.name === 'hang');
    },
    60_000,
  ).catch(() => -1);
  const fired = await callCell<{ name: string; at_ms: number }[]>(
    port,
    'counter:hang',
    'fired',
    [],
  );
  results.retried_after_deadline_ms = ms;
  results.fired = fired.ok
    ? fired.value.map((f) => ({ name: f.name, after_ms: f.at_ms - started }))
    : fired;
  results.resets = fleet.events('alarm-deadline-reset');
  results.firings = fleet.events('alarm-fired').map((e) => ({
    ok: e.ok ?? null,
    error: (e.error as { code?: string } | undefined)?.code ?? null,
    ms: Math.round(Number(e.ms)),
  }));
  results.pass = ms >= 0 && (results.resets as unknown[]).length >= 1;
} catch (error) {
  results.error = String(error);
  results.pass = false;
} finally {
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  log(`${JSON.stringify(results)}`);
  log(results.pass === true ? 'PASS' : 'FAIL');
  fleet.stop();
  process.exit(results.pass === true ? 0 : 1);
}
