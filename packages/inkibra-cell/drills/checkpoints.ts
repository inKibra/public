// Spike 12: checkpoints and copies, end to end.
//
// A source fleet (3 nodes, its own bucket) runs the release fixture under
// traffic; some cells have an alarm armed for later. Then:
//   1. `export`: one cell, as SQLite, read back.
//   2. `checkpoint create` while traffic continues: every hit acknowledged
//      before it began is in its cell's copy.
//   3. `backup` to a directory (another store); every file checked.
//   4. `import` from the backup into a separate dev environment (another
//      bucket, its own node), which starts paused with effects off:
//      - every cell's data is the checkpoint's;
//      - the armed alarms are held past their time (they fire in the source);
//      - a fetch is refused, then allowed for one host (`effectsAllow`);
//      - resumed, the held alarms fire;
//      - writes in the copy never reach the source.
//
// usage: bun drills/checkpoints.ts [--dir DIR] [--out FILE]

import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  backupCheckpoint,
  type CheckpointManifest,
  createCheckpoint,
  exportCell,
  importCheckpoint,
} from '../cli/checkpoint';
import { setEnvironment } from '../cli/live';
import { restoreCells } from '../cli/migrations';
import { deploy } from '../cli/release';
import { directoryStore, keys, readJson } from '../cli/store';
import { callCell, Fleet, log, waitFor } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/checkpoints' },
    out: { type: 'string', default: '/tmp/inkibra-cell/checkpoints.json' },
    'port-base': { type: 'string', default: '19760' },
  },
});
const BASE = Number(values['port-base']);
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const D = 'web';
const CELLS = 30;
const ALARMED = [0, 1, 2, 3, 4];

// A sink the copy's effects would reach.
const sinkHits: string[] = [];
const sink = Bun.serve({
  port: BASE + 30,
  hostname: '127.0.0.1',
  fetch(request) {
    sinkHits.push(new URL(request.url).pathname);
    return new Response('ok');
  },
});
const SINK = `127.0.0.1:${sink.port}`;
const sqliteIds = (bytes: Uint8Array) => {
  const db = Database.deserialize(bytes);
  try {
    return new Set(
      db
        .query<{ id: number }, []>('SELECT id FROM hits')
        .all()
        .map((r) => r.id),
    );
  } finally {
    db.close();
  }
};

try {
  // The source environment.
  const source = await fleet.bucket('cell-pilot-src', BASE);
  await deploy({
    store: source.store,
    bundle: fleet.build('v1'),
    deployment: D,
    environment: 'pilot',
    vars: { COUNTERS_OUTBOUND: SINK },
  });
  const ports = [BASE + 2, BASE + 4, BASE + 6];
  for (const [i, port] of ports.entries())
    await fleet.start({
      name: `src-${i}`,
      port,
      bucket: source,
      deployment: D,
      environment: 'pilot',
    });
  const nodes = ports.map((p) => `127.0.0.1:${p + 1}`);
  log('source fleet ready');
  const acked = new Map<number, { cell: number; at: number }>();
  let nextId = 1;
  let running = true;
  const traffic = Array.from({ length: 8 }, async () => {
    while (running) {
      const cell = Math.floor(Math.random() * CELLS);
      const id = nextId++;
      for (let attempt = 0; attempt < 10; attempt++) {
        const port =
          ports[Math.floor(Math.random() * ports.length)] ?? BASE + 2;
        const result = await callCell(port, `counter:c${cell}`, 'hit', [id]);
        if (result.ok) {
          acked.set(id, { cell, at: Date.now() });
          break;
        }
        await Bun.sleep(100);
      }
    }
  });
  await Bun.sleep(5000);
  // Alarms a copy must hold: due 25 s from now.
  for (const cell of ALARMED) {
    const armed = await callCell(ports[0] ?? 0, `counter:c${cell}`, 'arm', [
      'later',
      25_000,
    ]);
    if (!armed.ok) throw new Error(`arm c${cell}: ${armed.code}`);
  }
  await Bun.sleep(3000);

  // 1. Export one cell.
  const exportStarted = Date.now();
  const one = await exportCell(nodes, 'counter:c0');
  if (one === null) throw new Error('export counter:c0: no node knows it');
  const exportedIds = sqliteIds(one.bytes);
  const c0Before = [...acked.entries()]
    .filter(([, a]) => a.cell === 0 && a.at < exportStarted)
    .map(([id]) => id);
  results.export = {
    scope: 'counter:c0',
    bytes: one.bytes.length,
    source: one.source,
    epoch: one.epoch,
    ms: Date.now() - exportStarted,
    acked_before: c0Before.length,
    missing: c0Before.filter((id) => !exportedIds.has(id)).length,
  };
  writeFileSync(join(values.dir as string, 'counter-c0.sqlite'), one.bytes);
  log(`export: ${JSON.stringify(results.export)}`);

  // 2. A checkpoint under traffic.
  const checkpointStarted = Date.now();
  const ackedBefore = [...acked.entries()].filter(
    ([, a]) => a.at < checkpointStarted,
  );
  const manifest = await createCheckpoint({
    store: source.store,
    cells: source.store,
    deployment: D,
    environment: 'pilot',
    nodes,
  });
  let missing = 0;
  const copies = new Map<number, Set<number>>();
  for (let cell = 0; cell < CELLS; cell++) {
    const bytes = await source.store.get(
      `${keys.checkpoint(D, manifest.id)}/cells/counter:c${cell}.sqlite`,
    );
    copies.set(cell, bytes === null ? new Set() : sqliteIds(bytes));
  }
  for (const [id, a] of ackedBefore)
    if (!copies.get(a.cell)?.has(id)) missing++;
  const sources = Object.values(manifest.cells).reduce<Record<string, number>>(
    (acc, c) => ({ ...acc, [c.source]: (acc[c.source] ?? 0) + 1 }),
    {},
  );
  results.checkpoint = {
    id: manifest.id,
    cells: Object.keys(manifest.cells).length,
    missing_cells: manifest.missing,
    sources,
    ms: Date.parse(manifest.finished) - Date.parse(manifest.started),
    acked_before: ackedBefore.length,
    acked_missing_from_copy: missing,
  };
  log(`checkpoint: ${JSON.stringify(results.checkpoint)}`);

  // 3. A backup in another store.
  const backup = directoryStore(join(values.dir as string, 'backup'));
  results.backup = await backupCheckpoint(source.store, backup, D, manifest.id);
  log(`backup: ${JSON.stringify(results.backup)}`);

  // 4. Import from the backup into a separate environment.
  const dev = await fleet.bucket('cell-pilot-dev', BASE + 10);
  results.import = await importCheckpoint({
    from: backup,
    to: dev.store,
    deployment: D,
    checkpoint: manifest.id,
    environment: 'dev-copy',
  });
  const devPort = BASE + 12;
  await fleet.start({
    name: 'dev-0',
    port: devPort,
    bucket: dev,
    deployment: D,
    environment: 'dev-copy',
    env: { INKIBRA_CELL_SEED_CHECKPOINT: manifest.id },
  });
  log('dev copy ready');
  const copied = await readJson<CheckpointManifest>(
    dev.store,
    `${keys.checkpoint(D, manifest.id)}/manifest.json`,
  );
  let devMismatch = 0;
  for (let cell = 0; cell < CELLS; cell++) {
    const read = await callCell<{ ids: number[] }>(
      devPort,
      `counter:c${cell}`,
      'read',
      [],
    );
    if (!read.ok)
      throw new Error(`dev read c${cell}: ${read.code} ${read.message ?? ''}`);
    const want = copies.get(cell) ?? new Set();
    const got = new Set(read.value.ids);
    if (want.size !== got.size || [...want].some((id) => !got.has(id)))
      devMismatch++;
  }
  results.dev_data = {
    cells: CELLS,
    cells_differing_from_checkpoint: devMismatch,
    imported: fleet.events('seeded').length,
    checkpoint_in_dev_store: copied !== null,
  };
  log(`dev data: ${JSON.stringify(results.dev_data)}`);

  // Effects off: refused.
  const refused = await callCell(devPort, 'counter:c7', 'ping', [
    `http://${SINK}/from-dev-refused`,
  ]);
  // Paused: past the alarms' time, the source fired them and the copy held them.
  await waitFor(
    'the source alarms fired',
    async () => {
      const fired = await callCell<{ name: string }[]>(
        ports[0] ?? 0,
        'counter:c0',
        'fired',
        [],
      );
      return fired.ok && fired.value.length > 0;
    },
    60_000,
  );
  await Bun.sleep(3000);
  const heldInDev = await Promise.all(
    ALARMED.map((cell) =>
      callCell<{ name: string }[]>(devPort, `counter:c${cell}`, 'fired', []),
    ),
  );
  const firedInSource = await Promise.all(
    ALARMED.map((cell) =>
      callCell<{ name: string }[]>(
        ports[0] ?? 0,
        `counter:c${cell}`,
        'fired',
        [],
      ),
    ),
  );
  // Allow one host: the same fetch leaves.
  await setEnvironment(dev.store, D, 'dev-copy', { effectsAllow: [SINK] });
  await Bun.sleep(1500);
  const allowed = await callCell<{ status: number }>(
    devPort,
    'counter:c7',
    'ping',
    [`http://${SINK}/from-dev-allowed`],
  );
  // Resume: the held alarms fire.
  const resumedAt = Date.now();
  await setEnvironment(dev.store, D, 'dev-copy', { paused: false });
  const resumeMs = await waitFor(
    'the copy fired its alarms',
    async () => {
      const fired = await Promise.all(
        ALARMED.map((cell) =>
          callCell<{ name: string }[]>(
            devPort,
            `counter:c${cell}`,
            'fired',
            [],
          ),
        ),
      );
      return fired.every((f) => f.ok && f.value.length > 0);
    },
    60_000,
  ).catch(() => -1);
  // A write in the copy stays there.
  const devOnly = 9_000_001;
  const devWrite = await callCell(devPort, 'counter:c0', 'hit', [devOnly]);
  const sourceRead = await callCell<{ ids: number[] }>(
    ports[1] ?? 0,
    'counter:c0',
    'read',
    [],
  );
  results.dev_switches = {
    effects_off_fetch: refused.ok
      ? 'LEFT'
      : { code: refused.code, message: refused.message },
    alarms_fired_in_source: firedInSource.filter(
      (f) => f.ok && f.value.length > 0,
    ).length,
    alarms_held_in_dev_while_paused: heldInDev.filter(
      (f) => f.ok && f.value.length === 0,
    ).length,
    of: ALARMED.length,
    effects_allow_fetch: allowed.ok ? allowed.value : { code: allowed.code },
    sink_saw: sinkHits.filter((p) => p.startsWith('/from-dev')),
    resumed_alarms_fired_ms: resumeMs,
    resume_requested_at: new Date(resumedAt).toISOString(),
    dev_write_ok: devWrite.ok,
    dev_write_in_source: sourceRead.ok
      ? sourceRead.value.ids.includes(devOnly)
      : null,
  };
  log(`dev switches: ${JSON.stringify(results.dev_switches)}`);
  running = false;
  await Promise.all(traffic);
  // 5. `cell restore --checkpoint`: a cell that kept taking writes after the
  // checkpoint goes back to its copy in it, in place, while it runs. (A
  // cell type without declared storage: the copy is in place before its
  // code runs again.)
  const restoreCell = 3;
  const beforeRestore = await callCell<{ ids: number[] }>(
    ports[0] ?? 0,
    `counter:c${restoreCell}`,
    'read',
    [],
  );
  const restored = await restoreCells({
    store: source.store,
    deployment: D,
    environment: 'pilot',
    nodes,
    requests: [{ scope: `counter:c${restoreCell}`, checkpoint: manifest.id }],
  });
  const afterRestore = await callCell<{ ids: number[] }>(
    ports[1] ?? 0,
    `counter:c${restoreCell}`,
    'read',
    [],
  );
  const copy = [...(copies.get(restoreCell) ?? new Set<number>())].sort(
    (a, b) => a - b,
  );
  results.restore_from_checkpoint = {
    restored: restored.restored,
    failed: restored.failed,
    ids_before: beforeRestore.ok ? beforeRestore.value.ids.length : null,
    ids_in_checkpoint: copy.length,
    ids_after: afterRestore.ok ? afterRestore.value.ids.length : null,
    as_the_checkpoint:
      afterRestore.ok &&
      JSON.stringify(afterRestore.value.ids) === JSON.stringify(copy),
    still_writable: (
      await callCell(
        ports[2] ?? 0,
        `counter:c${restoreCell}`,
        'hit',
        [9_000_002],
      )
    ).ok,
  };
  log(
    `restore from the checkpoint: ${JSON.stringify(results.restore_from_checkpoint)}`,
  );
  const checks = results as {
    export: { missing: number };
    checkpoint: { acked_missing_from_copy: number; missing_cells: string[] };
    dev_data: { cells_differing_from_checkpoint: number };
    restore_from_checkpoint: {
      as_the_checkpoint: boolean;
      ids_before: number | null;
      ids_in_checkpoint: number;
      still_writable: boolean;
    };
    dev_switches: {
      effects_off_fetch: unknown;
      alarms_held_in_dev_while_paused: number;
      alarms_fired_in_source: number;
      resumed_alarms_fired_ms: number;
      dev_write_in_source: boolean | null;
      sink_saw: string[];
    };
  };
  results.pass =
    checks.export.missing === 0 &&
    checks.checkpoint.acked_missing_from_copy === 0 &&
    checks.checkpoint.missing_cells.length === 0 &&
    checks.dev_data.cells_differing_from_checkpoint === 0 &&
    checks.restore_from_checkpoint.as_the_checkpoint &&
    (checks.restore_from_checkpoint.ids_before ?? 0) >
      checks.restore_from_checkpoint.ids_in_checkpoint &&
    checks.restore_from_checkpoint.still_writable &&
    checks.dev_switches.effects_off_fetch !== 'LEFT' &&
    checks.dev_switches.alarms_held_in_dev_while_paused === ALARMED.length &&
    checks.dev_switches.alarms_fired_in_source === ALARMED.length &&
    checks.dev_switches.resumed_alarms_fired_ms >= 0 &&
    checks.dev_switches.dev_write_in_source === false &&
    !checks.dev_switches.sink_saw.includes('/from-dev-refused') &&
    checks.dev_switches.sink_saw.includes('/from-dev-allowed');
} catch (error) {
  results.error =
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  log(`FAILED: ${results.error}`);
  results.pass = false;
} finally {
  mkdirSync(values.dir as string, { recursive: true });
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  log(results.pass === true ? 'PASS' : 'FAIL');
  sink.stop(true);
  fleet.stop();
  process.exit(results.pass === true ? 0 : 1);
}
