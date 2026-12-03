// Cron Triggers on a local fleet of three nodes (docs/environments.md,
// "Cron Triggers"): a Worker's `scheduled()` handler runs once for each
// occurrence of each expression, once for the fleet.
//
//   1. A release with `* * * * *` and `*/2 * * * *` lands: each node asks
//      the schedule's cell to arm, and the cell is armed once.
//   2. Each minute runs once, not once per node, with its expression and
//      its minute; an even minute runs both expressions; what the handler
//      left with waitUntil ran too.
//   3. A handler that fails is run again for the same minute, before the
//      next one.
//   4. The node that has the schedule's cell is killed: the minute that
//      was due runs on another node, late (the fleet's waker finds it).
//   5. A release with no expressions: nothing runs any more.
//   6. A release with an expression that does not parse says so when it
//      lands, and schedules nothing.
//
// It takes up to nine minutes: a cron's smallest step is one minute, and
// the waker's is another.
//
// usage: bun drills/cron.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/cron' },
    out: { type: 'string', default: '/tmp/inkibra-cell/cron.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21660;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1200)}`}`,
  );
  if (!ok) failures.push(what);
}

const bucket = await fleet.bucket('cell-cron', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `n${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
    keyFile,
  });

function build(name: string, crons: string[]): string {
  const bundle = join(fleet.dir, `${name}.js`);
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(ROOT, 'celld-node/__tests__/fixtures/workers/cron.cell.ts'),
    '--target',
    'bun',
    '--define',
    `__CRONS__=${JSON.stringify(crons)}`,
    '--outfile',
    bundle,
  ]);
  if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
  return bundle;
}
const made = await createEnvironment(bucket.store, FLEET, 'cron', 'main', {
  switches: { effects: 'on' },
});
await waitForGeneration(bucket.store, FLEET, made.generation, {
  timeoutMs: 30_000,
  intervalMs: 100,
});
const host = made.route.hostnames[0] as string;
async function release(name: string, crons: string[]) {
  const bundle = build(name, crons);
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: 'cron',
    environment: made.route.id,
    name,
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, 'cron', made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  return deployed;
}

let alive = [0, 1, 2];
async function web(
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const port = ports[alive[attempt % alive.length] as number] as number;
    const response = await fetch(`http://127.0.0.1:${port + 100}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { host },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    if (response !== undefined && response.status < 500)
      return (await response.json()) as Record<string, unknown>;
    if (Date.now() - started > 60_000)
      throw new Error(`${path}: ${response?.status ?? 'no answer'}`);
    await Bun.sleep(300);
  }
}
type Ran = {
  cron: string;
  scheduled: number;
  at: number;
  instance: string;
  part: string;
};
const ran = async () => (await web('/log')).ran as Ran[];
const MINUTE = 60_000;
const minute = (time: number) => new Date(time).toISOString().slice(11, 16);
/** Waits until the minute after `after` has had `ms` to run. */
async function past(after: number, ms: number): Promise<number> {
  const tick = Math.floor(after / MINUTE) * MINUTE + MINUTE;
  await Bun.sleep(Math.max(0, tick + ms - Date.now()));
  return tick;
}
const deployed = (releaseId: string) =>
  fleet
    .events('deploy')
    .filter(
      (event) =>
        event.release === releaseId && String(event.cell).startsWith('cron:'),
    );

const EVERY = '* * * * *';
const EVEN = '*/2 * * * *';
try {
  // ---- 1: a release with crons lands --------------------------------------------------
  // Clear of a minute's turn: a release that lands in a minute's last
  // seconds arms the schedule for a minute this drill then does not expect
  // (it took the time after the release for when the schedule was armed).
  while (new Date().getSeconds() < 2 || new Date().getSeconds() > 35)
    await Bun.sleep(500);
  const first = await release('v1', [EVERY, EVEN]);
  await web('/fail', { cron: EVERY });
  const armedAt = Date.now();
  let asked = deployed(first.release);
  for (
    const from = Date.now();
    Date.now() - from < 20_000 &&
    asked.filter((event) => event.ok === true).length < NODES;
    await Bun.sleep(200)
  )
    asked = deployed(first.release);
  const ranOnce = asked.filter(
    (event) => (event.value as { ran?: boolean } | undefined)?.ran === true,
  ).length;
  check(
    '1 a release with cron expressions lands: every node asks the schedule to arm, and the cell arms once',
    asked.filter((event) => event.ok === true).length === NODES &&
      ranOnce === 1,
    asked,
  );

  // ---- 2 and 3: two minutes ---------------------------------------------------------------
  const one = await past(armedAt, 15_000);
  const two = await past(one, 15_000);
  const seen = await ran();
  const handlers = seen.filter((entry) => entry.part === 'handler');
  const of = (cron: string, tick: number) =>
    handlers.filter((entry) => entry.cron === cron && entry.scheduled === tick);
  const even = [one, two].find((tick) => (tick / MINUTE) % 2 === 0) as number;
  const odd = [one, two].find((tick) => (tick / MINUTE) % 2 === 1) as number;
  log(
    `ran: ${JSON.stringify(seen.map((entry) => [entry.cron, minute(entry.scheduled), entry.part, entry.at - entry.scheduled, entry.instance]))}`,
  );
  check(
    `2 the minutes ${minute(one)} and ${minute(two)} each ran, with the expression and the minute; the even one ran both expressions, the odd one only the first`,
    of(EVEN, even).length === 1 &&
      of(EVEN, odd).length === 0 &&
      of(EVERY, one).length >= 1 &&
      of(EVERY, two).length >= 1 &&
      handlers.every(
        (entry) => entry.scheduled === one || entry.scheduled === two,
      ),
    handlers,
  );
  check(
    '2 what the handler left with waitUntil ran for each occurrence that succeeded',
    [
      ...new Set(
        seen
          .filter((entry) => entry.part === 'waitUntil')
          .map((entry) => `${entry.cron} ${entry.scheduled}`),
      ),
    ].length === 3,
    seen.filter((entry) => entry.part === 'waitUntil'),
  );
  const attempts = [one, two].map((tick) => of(EVERY, tick));
  check(
    '3 a handler that failed ran again for the same minute, before the next minute; the expression that did not fail ran once',
    attempts.every(
      (tries) =>
        tries.length === 2 &&
        (tries[1] as Ran).at < (tries[1] as Ran).scheduled + MINUTE,
    ),
    attempts,
  );
  // How late each occurrence's first run was.
  results.lateMs = [one, two].map(
    (tick) => (of(EVERY, tick)[0]?.at ?? 0) - tick,
  );
  results.retryAfterMs = attempts.map(
    (tries) => (tries[1]?.at ?? 0) - (tries[0]?.at ?? 0),
  );

  // ---- 4: the owner is killed ------------------------------------------------------------------
  const scope = `cron:cron$${made.route.id}$schedule`;
  const owner = Number(
    String(
      fleet
        .events('started')
        .filter((event) => event.scope === scope)
        .at(-1)?.session ?? 'n?',
    ).slice(1, 2),
  );
  fleet.nodes[owner]?.child?.kill(9);
  alive = alive.filter((i) => i !== owner);
  const killedAt = Date.now();
  // Nothing calls the schedule's cell, so what finds its alarm is the
  // fleet's waker: one node, once a minute, wakes the cells of dead nodes
  // whose alarms are due. The minute that was due runs late, once.
  const three = await past(killedAt, 0);
  let afterKill: Ran[] = [];
  for (
    const from = Date.now();
    Date.now() - from < 240_000 && afterKill.length === 0;
    await Bun.sleep(1000)
  )
    afterKill = (await ran()).filter(
      (entry) => entry.part === 'handler' && entry.scheduled >= three,
    );
  await Bun.sleep(8000);
  afterKill = (await ran()).filter(
    (entry) => entry.part === 'handler' && entry.scheduled >= three,
  );
  const before = new Set(handlers.map((entry) => entry.instance));
  const missed = afterKill.filter(
    (entry) => entry.cron === EVERY && entry.scheduled === three,
  );
  check(
    `4 the node with the schedule's cell (n${owner}) is killed: the minute that was due (${minute(three)}) runs late on another node, for each of its expressions`,
    Number.isInteger(owner) &&
      // The handler fails once and runs again, unless the late run came so
      // near the minute's end that the next minute's run overtook its
      // retry (a retry is for the same minute, before the next).
      (missed.length === 2 ||
        (missed.length === 1 &&
          (missed[0] as Ran).at % MINUTE > MINUTE - 6000)) &&
      missed.every((entry) => !before.has(entry.instance)) &&
      afterKill.filter(
        (entry) => entry.cron === EVEN && entry.scheduled === three,
      ).length === ((three / MINUTE) % 2 === 0 ? 1 : 0),
    { owner, afterKill, before: [...before] },
  );
  results.afterKillLateMs = (afterKill[0]?.at ?? 0) - three;

  // ---- 5: a release without crons ----------------------------------------------------------------
  const second = await release('v2', []);
  const quietFrom = Date.now();
  const four = await past(await past(quietFrom, 0), 10_000);
  const later = (await ran()).filter(
    (entry) => entry.part === 'handler' && entry.scheduled >= four,
  );
  check(
    `5 after a release with no expressions, the minute ${minute(four)} runs nothing`,
    later.length === 0 && second.seq !== null,
    later,
  );

  // ---- 6: an expression that does not parse ----------------------------------------------------------
  const third = await release('v3', ['every minute']);
  // (A node may ask before the cell has moved to the release; the cell says so and is asked again.)
  const answers = () =>
    deployed(third.release).filter(
      (event) => !String(event.error).includes('RELEASE_NOT_HERE'),
    );
  let refused = answers();
  for (
    const from = Date.now();
    Date.now() - from < 30_000 && refused.length === 0;
    await Bun.sleep(200)
  )
    refused = answers();
  check(
    '6 a release with an expression that does not parse says so when it lands',
    refused.length > 0 &&
      refused.every(
        (event) =>
          event.ok === false &&
          String(event.error).includes('CRON_ERROR') &&
          String(event.error).includes('every minute'),
      ),
    refused,
  );
  log(
    `timings: ${JSON.stringify({ lateMs: results.lateMs, retryAfterMs: results.retryAfterMs, afterKillLateMs: results.afterKillLateMs })}`,
  );
} catch (error) {
  check(
    'the drill ran to its end',
    false,
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error),
  );
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'cron: all checks passed'
    : `cron: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
