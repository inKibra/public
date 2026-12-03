// Spike 13: a release switch quiesces a running alarm as a handoff does.
//
// The in-place switch waited for a running alarm before moving its cell to
// the new release, holding the cell's gate, and every call behind it, until
// the alarm's own deadline (15 minutes; it hung the soak's rollouts). It
// now calls celld's `abort_alarm`: the firing gets the handoff grace and is
// then cut; the alarm stays armed and fires again on the new release.
//
// One node, the handoff grace at 2 s, the alarm deadline at 10 minutes. The
// fixture's `hang` alarm never finishes its first firing. While it hangs, a
// new release is deployed at 100%: the cell must answer on it within the
// grace (not the deadline), and the alarm must fire again there.
//
// usage: bun drills/switch-alarm.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { deploy } from '../cli/release';
import { callCell, Fleet, log, waitFor } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/switch-alarm' },
    out: { type: 'string', default: '/tmp/inkibra-cell/switch-alarm.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = {};
const GRACE_MS = 2000;
try {
  const bucket = await fleet.bucket('cell-switch-alarm', 19800);
  await deploy({
    store: bucket.store,
    bundle: fleet.build('v1'),
    deployment: 'web',
    environment: 'pilot',
    vars: {},
  });
  const port = 19802;
  await fleet.start({
    name: 'switch-0',
    port,
    bucket,
    deployment: 'web',
    environment: 'pilot',
    env: {
      CELLD_ALARM_HANDOFF_GRACE_MS: String(GRACE_MS),
      CELLD_ALARM_DEADLINE_MS: '600000',
    },
  });
  const hit = await callCell<{ release: string }>(
    port,
    'counter:hang',
    'hit',
    [1],
  );
  if (!hit.ok || hit.value.release !== 'v1')
    throw new Error(`v1 hit: ${JSON.stringify(hit)}`);
  const armed = await callCell(port, 'counter:hang', 'arm', ['hang', 300]);
  if (!armed.ok) throw new Error(`arm: ${armed.code} ${armed.message ?? ''}`);
  await waitFor('the hung firing started', async () => {
    const fired = await callCell<{ name: string }[]>(
      port,
      'counter:hang',
      'fired',
      [],
    );
    return fired.ok && fired.value.some((f) => f.name === 'hang-started');
  });
  // The new release, every cell at once, while the alarm hangs on v1.
  await deploy({
    store: bucket.store,
    bundle: fleet.build('v2'),
    deployment: 'web',
    environment: 'pilot',
    vars: {},
  });
  const deployed = Date.now();
  let id = 2;
  const switchedMs = await waitFor(
    'the cell answers on v2',
    async () => {
      const answer = await callCell<{ release: string }>(
        port,
        'counter:hang',
        'hit',
        [id++],
      );
      return answer.ok && answer.value.release === 'v2';
    },
    120_000,
  ).catch(() => -1);
  results.switched_after_deploy_ms =
    switchedMs < 0 ? -1 : Date.now() - deployed;
  const refiredMs = await waitFor(
    'the alarm fired again on v2',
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
  results.refired = refiredMs >= 0;
  results.aborts = fleet.events('alarm-abort-after-grace');
  results.moves = fleet.events('release-move').map((e) => ({
    ok: e.ok,
    ms: Math.round(Number(e.ms)),
    error: e.error ?? null,
  }));
  // The switch waits for the release to be fetched and started as well as
  // the grace; well under the 10-minute deadline it used to wait for.
  results.pass =
    switchedMs >= 0 &&
    Number(results.switched_after_deploy_ms) < 45_000 &&
    results.refired === true &&
    (results.aborts as unknown[]).length >= 1;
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
