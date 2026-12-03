// A cell too large for a close to carry its image (above the snapshot
// budget, 80 MiB) is still given a new base (docs/warm-handoff.md, "Epochs
// continue"): the node makes one after the close, from the bucket.
//
// One node, one cell of 96 MiB. It is written to and put to sleep until its
// chain is due a base (8 epochs):
//
//   1. no close uploads the cell (each uploads its changes only);
//   2. after the close that makes the chain due, a base image appears in
//      that epoch;
//   3. the cell was woken and written to before the base was made: it is
//      then put to sleep, its file on the node removed, and restored from
//      the bucket: the restore reads the base and what followed, and the
//      cell holds every byte and every write;
//   4. the chain a restore reads is short again.
//
// usage: bun drills/rebase.ts [--dir DIR] [--out FILE]

import {
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { deploy } from '../cli/release';
import { callCell, Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/rebase' },
    out: { type: 'string', default: '/tmp/inkibra-cell/rebase.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const BASE = 23000;
const port = BASE + 2;
const scope = 'store:big';
const MIB = 96;
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 900)}`}`,
  );
  if (!ok) failures.push(what);
}
const bucket = await fleet.bucket('cell-rebase', BASE);
const ltx = join(
  fleet.dir,
  'minio-cell-rebase',
  'cell-rebase',
  'cells',
  scope,
  'ltx',
);
const bytesUnder = (dir: string): number => {
  let total = 0;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    total += stat.isDirectory() ? bytesUnder(path) : stat.size;
  }
  return total;
};
/** What the bucket holds of the cell: each epoch's levels, and all its bytes. */
const held = () => {
  const epochs: Record<string, string[]> = {};
  let names: string[] = [];
  try {
    names = readdirSync(ltx).filter((name) => name.startsWith('e'));
  } catch {}
  for (const epoch of names)
    epochs[epoch] = readdirSync(join(ltx, epoch)).map(
      (level) => `L${Number.parseInt(level, 16)}`,
    );
  return {
    epochs,
    MiB: names.length === 0 ? 0 : Math.round(bytesUnder(ltx) / 1048576),
  };
};
/** The node's log lines for `event`, as fields (`levels` whole: it has spaces). */
const logged = (event: string) =>
  ['log', 'err']
    .flatMap((ext) => {
      try {
        return readFileSync(join(fleet.dir, `r-0.${ext}`), 'utf8').split('\n');
      } catch {
        return [];
      }
    })
    .filter((line) => line.includes(`event="${event}"`))
    .map((line) => {
      const fields: Record<string, string> = {};
      for (const match of line.matchAll(/(\w+)=("[^"]*"|\S+)/g))
        fields[match[1] as string] = (match[2] as string).replace(/^"|"$/g, '');
      const levels = / levels=(.*?) total_us=/.exec(line)?.[1];
      if (levels !== undefined) fields.levels = levels;
      return fields;
    });
const sleep = async () => {
  for (let t = 0; t < 40; t++) {
    const answer = await fetch(`http://127.0.0.1:${port + 1}/evict/${scope}`, {
      method: 'POST',
    });
    if (answer.ok) return;
    await Bun.sleep(500);
  }
  throw new Error('the cell would not sleep');
};
const call = async <T>(method: string, args: unknown[]) => {
  let last = await callCell<T>(port, scope, method, args);
  for (let t = 0; !last.ok && t < 60; t++) {
    await Bun.sleep(500);
    last = await callCell<T>(port, scope, method, args);
  }
  if (!last.ok)
    throw new Error(`${method}: ${last.code} ${last.message ?? ''}`);
  return last.value;
};

try {
  await deploy({
    store: bucket.store,
    bundle: fleet.build(
      'v1',
      false,
      join(ROOT, 'drills/fixtures/handoff-app.ts'),
    ),
    deployment: 'web',
    environment: 'pilot',
    vars: {},
  });
  await fleet.start({
    name: 'r-0',
    port,
    bucket,
    deployment: 'web',
    environment: 'pilot',
  });
  for (let done = 0; done < MIB; done += 8) await call('fill', [8]);
  const whole = await call<{ rows: number; digest: string }>('scan', []);
  await sleep();
  await Bun.sleep(1500);
  const first = held();
  log(`asleep, full: ${JSON.stringify(first)}`);

  // Written to and put to sleep, epoch after epoch. Two bases are due: one
  // at once (the cell never had an image: all of it is beyond any base),
  // and one when the chain from that base reaches eight epochs.
  let id = 0;
  const bases = () => logged('ltx_background_base');
  const madeAt: number[] = [];
  for (let round = 1; round <= 12 && bases().length < 2; round++) {
    await call('put', [++id]);
    await sleep();
    // (Woken again at once, and written to: a base this close left to be
    // made is made of a cell that has moved on.)
    await call('put', [++id]);
    // The first close's base, and from the eighth epoch on, the second's.
    const waitFor = round === 1 ? 1 : round >= 7 ? 2 : 0;
    for (let t = 0; t < 40 && bases().length < waitFor; t++)
      await Bun.sleep(500);
    if (bases().length > madeAt.length) madeAt.push(round);
    log(`round ${round}: ${JSON.stringify(held().epochs)}`);
  }
  const made = bases();
  const after = held();
  const baseBytes = made.reduce((sum, base) => sum + Number(base.bytes), 0);
  const closesMiB = after.MiB - first.MiB - Math.round(baseBytes / 1048576);
  check(
    '1 no close of the 96 MiB cell uploaded it: beyond the two bases, the bucket grew by the changes only',
    first.MiB >= MIB && closesMiB < 8,
    { first, after: after.MiB, baseBytes, closesMiB },
  );
  check(
    '2 a base image was made after the first close (the cell had none), and again once the chain from it was eight epochs, each in the epoch that had closed',
    made.length === 2 &&
      made[0]?.epoch === '1' &&
      Number(made[1]?.epoch) >= 8 &&
      made.every(
        (base) =>
          after.epochs[`e${base.epoch}`]?.includes('L9') === true &&
          Number(base.bytes) > MIB * 1_000_000,
      ) &&
      logged('ltx_background_base_failed').length === 0,
    { madeAt, made, after, failed: logged('ltx_background_base_failed') },
  );

  // The cell, awake since before the base was made, is put to sleep; its
  // file on the node goes; it is restored from the bucket.
  await call('put', [++id]);
  await sleep();
  await Bun.sleep(1500);
  rmSync(join(fleet.dir, 'r-0-data', scope), { recursive: true, force: true });
  const restores = logged('restore_plan').length;
  const again = await call<{ rows: number; digest: string }>('scan', []);
  const ids = await call<number[]>('ids', []);
  const plan = logged('restore_plan').at(-1);
  check(
    '3 restored from the bucket, by the base and what followed it: every byte and every write is there',
    logged('restore_plan').length === restores + 1 &&
      again.rows === MIB &&
      again.digest === whole.digest &&
      ids.length === id &&
      ids.every((value, index) => value === index + 1),
    { again, whole, ids: ids.length, id, plan },
  );
  check(
    '4 the restore read the second base and the few changes after it, not the epochs before',
    plan !== undefined &&
      String(plan.levels).includes('L9:1') &&
      Number(plan.objects) <= 8,
    plan,
  );
  results.closesMiB = closesMiB;
  results.bases = made;
  results.restore = plan;
} catch (error) {
  check(
    'the drill ran to its end',
    false,
    error instanceof Error ? error.stack : String(error),
  );
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'rebase: all checks passed'
    : `rebase: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
