// What a cell's history does when its process dies under it (not its node):
// an experiment for docs/roadmap.md, "History growth". One node, one cell;
// the cell's process is killed (SIGKILL) again and again, and the cell
// written to after each kill. Prints what the bucket holds of it each time.
//
// usage: bun drills/process-crash.ts [--dir DIR] [--kills 12]

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { deploy } from '../cli/release';
import { callCell, Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/process-crash' },
    kills: { type: 'string', default: '12' },
  },
});
const fleet = new Fleet(values.dir as string);
const BASE = 22900;
const port = BASE + 2;
const scope = 'store:c0';
const bucket = await fleet.bucket('cell-crash', BASE);
const ltx = join(
  fleet.dir,
  'minio-cell-crash',
  'cell-crash',
  'cells',
  scope,
  'ltx',
);
const held = () => {
  const out: string[] = [];
  let epochs: string[] = [];
  try {
    epochs = readdirSync(ltx).filter((name) => name.startsWith('e'));
  } catch {}
  for (const epoch of epochs.sort(
    (a, b) => Number(a.slice(1)) - Number(b.slice(1)),
  ))
    out.push(
      `${epoch}:${readdirSync(join(ltx, epoch))
        .map(
          (level) =>
            `L${Number.parseInt(level, 16)}x${readdirSync(join(ltx, epoch, level)).length}`,
        )
        .join(',')}`,
    );
  return out.join(' ');
};
let failed = false;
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
    name: 'crash-0',
    port,
    bucket,
    deployment: 'web',
    environment: 'pilot',
  });
  const filled = await callCell<number>(port, scope, 'fill', [4]);
  if (!filled.ok) throw new Error(`fill: ${filled.code}`);
  await Bun.sleep(3000);
  log(`start: ${held()}`);
  for (let kill = 1; kill <= Number(values.kills); kill++) {
    const seen = (await (
      await fetch(`http://127.0.0.1:${port + 1}/cell-inspect/${scope}`)
    ).json()) as {
      running: { epoch: number; process: { pid: number | null } | null } | null;
    };
    const pid = seen.running?.process?.pid;
    if (typeof pid !== 'number')
      throw new Error(`no process to kill: ${JSON.stringify(seen.running)}`);
    process.kill(pid, 'SIGKILL');
    const at = Date.now();
    let put = await callCell<number>(port, scope, 'put', [kill]);
    for (let t = 0; !put.ok && t < 100; t++) {
      await Bun.sleep(200);
      put = await callCell<number>(port, scope, 'put', [kill]);
    }
    if (!put.ok) throw new Error(`put after kill ${kill}: ${put.code}`);
    const backMs = Date.now() - at;
    await Bun.sleep(2500);
    log(
      `kill ${kill} (pid ${pid}, epoch ${seen.running?.epoch}, answered again in ${backMs} ms): ${held()}`,
    );
  }
  const rows = await callCell<number>(port, scope, 'fill', [0]);
  log(`rows after: ${JSON.stringify(rows)}`);
} catch (error) {
  failed = true;
  log(`FAIL ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  fleet.stop();
}
process.exit(failed ? 1 : 0);
