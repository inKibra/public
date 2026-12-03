// Cloudflare D1 on a local fleet of three nodes (docs/environments.md,
// "D1, KV and Queues"). A database is a cell of the `notes` deployment; its
// Worker uses `env.DB` as on Cloudflare, and the `reader` deployment binds
// the same database.
//
//   1. `cell d1 migrations apply` runs the files not yet applied, each
//      with its record; a second run applies nothing.
//   2. The Worker writes and reads on every node: prepare, bind, run, all,
//      first, raw, a blob, the result's meta.
//   3. A batch is all or nothing; a refusal reaches the Worker with its
//      family and its cause.
//   4. A Durable Object uses the same database.
//   5. Another deployment's Worker reads and writes the same database.
//   6. `cell d1 execute` answers rows to an operator.
//   7. The node that owns the database is killed: every acknowledged write
//      is there, through another node.
//
// usage: bun drills/d1.ts [--dir DIR] [--out FILE]

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { d1Applied, d1Execute, d1Migrate, d1Scope } from '../cli/d1';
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
    dir: { type: 'string', default: '/tmp/inkibra-cell/d1' },
    out: { type: 'string', default: '/tmp/inkibra-cell/d1.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21440;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 800)}`}`,
  );
  if (!ok) failures.push(what);
}
const fixtures = join(ROOT, 'celld-node/__tests__/fixtures/workers');
function build(entry: string): string {
  const file = join(fleet.dir, entry.replace('.ts', '.js'));
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(fixtures, entry),
    '--target',
    'bun',
    '--outfile',
    file,
  ]);
  if (built.exitCode !== 0)
    throw new Error(`bun build ${entry}: ${built.stderr}`);
  return file;
}

const bucket = await fleet.bucket('cell-d1', BASE);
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

async function environment(deployment: string, entry: string) {
  const made = await createEnvironment(
    bucket.store,
    FLEET,
    deployment,
    'main',
    { switches: { effects: 'on' } },
  );
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const bundle = build(entry);
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment,
    environment: made.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, deployment, made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  return made.route;
}
type Meta = {
  changes: number;
  last_row_id: number;
  rows_written: number;
  rows_read: number;
  changed_db: boolean;
  size_after: number;
  served_by_primary: boolean;
  duration: number;
};
type Note = {
  id: number;
  author: string;
  text: string;
  attachment: number[] | null;
};
let alive = [0, 1, 2];
async function web<T>(
  node: number,
  host: string,
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: T; ms: number }> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const port = ports[
      alive[(node + attempt) % alive.length] as number
    ] as number;
    const sent = performance.now();
    const response = await fetch(`http://127.0.0.1:${port + 100}${path}`, {
      ...init,
      headers: { ...(init?.headers ?? {}), host },
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    const text = response === undefined ? '' : await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {}
    // An environment that has just arrived on a node, or a cell that is moving, is asked again.
    if (
      (response !== undefined && response.status < 500) ||
      Date.now() - started > 60_000
    )
      return {
        status: response?.status ?? 0,
        body: body as T,
        ms: Math.round(performance.now() - sent),
      };
    await Bun.sleep(300);
  }
}
const post = (body: unknown): RequestInit => ({
  method: 'POST',
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
});

try {
  const notes = await environment('notes', 'notes.cell.ts');
  const reader = await environment('reader', 'reader.cell.ts');
  const host = notes.hostnames[0] as string;
  const readerHost = reader.hostnames[0] as string;
  const nodes = () => alive.map((i) => `127.0.0.1:${(ports[i] as number) + 1}`);
  const target = () => ({
    nodes: nodes(),
    scope: d1Scope('notes', { deployment: 'notes', environmentId: notes.id }),
  });

  // ---- 1: migrations ------------------------------------------------------------
  const first = await d1Migrate(target(), join(fixtures, 'notes-migrations'));
  const second = await d1Migrate(target(), join(fixtures, 'notes-migrations'));
  check(
    '1 `d1 migrations apply` runs each file once, with its record; a second run applies nothing',
    JSON.stringify(first.applied.map((m) => [m.name, m.statements])) ===
      '[["0001_notes.sql",2],["0002_tags.sql",2]]' &&
      second.applied.length === 0 &&
      second.already.length === 2 &&
      (await d1Applied(target())).length === 2,
    { first, second },
  );

  // ---- 2: the Worker, on every node ------------------------------------------------
  const written = [];
  for (let n = 0; n < 6; n++)
    written.push(
      await web<{ id: number; meta: Meta }>(
        n,
        host,
        '/notes',
        post({
          author: n % 2 === 0 ? 'ann' : 'bob',
          text: `note ${n}`,
          ...(n === 0
            ? { attachment: [0, 1, 254, 255], tags: ['first', 'kept'] }
            : {}),
        }),
      ),
    );
  const all = await web<{ notes: Note[]; meta: Meta }>(1, host, '/notes');
  const anns = await web<{ notes: Note[] }>(2, host, '/notes?author=ann');
  const one = await web<{
    note: { author: string; text: string };
    text: string;
    tags: string[];
  }>(0, host, '/note?id=1');
  check(
    '2 the Worker writes with prepare().bind().run() and reads with all(), on every node',
    written.every(
      (w, n) =>
        w.status === 200 && w.body.id === n + 1 && w.body.meta.changes === 1,
    ) &&
      all.body.notes?.length === 6 &&
      anns.body.notes?.length === 3,
    {
      written: written.map((w) => [w.status, w.body.id]),
      all: all.body.notes?.length,
    },
  );
  check(
    '2 a blob comes back as the bytes written; first() and raw() answer as on Cloudflare',
    JSON.stringify(all.body.notes?.[0]?.attachment) === '[0,1,254,255]' &&
      all.body.notes?.[1]?.attachment === null &&
      one.body.note?.author === 'ann' &&
      one.body.text === 'note 0' &&
      JSON.stringify(one.body.tags) === '["first","kept"]',
    { first: all.body.notes?.[0], one: one.body },
  );
  const meta = written[0]?.body.meta;
  check(
    "2 a result's meta says what the statement did",
    meta?.rows_written === 1 &&
      meta.last_row_id === 1 &&
      meta.changed_db === true &&
      meta.served_by_primary === true &&
      meta.size_after > 0 &&
      all.body.meta?.changes === 0 &&
      all.body.meta.rows_read === 6,
    { write: meta, read: all.body.meta },
  );

  // ---- 3: all or nothing; refusals --------------------------------------------------
  const badBatch = await web<{ error: string; cause: string }>(
    0,
    host,
    '/bad-batch',
  );
  const badSql = await web<{ error: string; cause: string }>(
    1,
    host,
    '/bad-sql',
  );
  const ghosts = await web<{ notes: Note[] }>(2, host, '/notes?author=ghost');
  check(
    '3 a batch whose second statement fails keeps neither',
    badBatch.status === 400 &&
      badBatch.body.error?.startsWith('D1_ERROR: ') &&
      ghosts.body.notes?.length === 0,
    { badBatch: badBatch.body, ghosts: ghosts.body },
  );
  check(
    '3 a refusal reaches the Worker with its family and its cause',
    badSql.body.error === 'D1_ERROR: no such table: nowhere' &&
      badSql.body.cause === 'no such table: nowhere',
    badSql.body,
  );
  const removed = await web<{ meta: Meta }>(0, host, '/delete?id=1');
  const untagged = await d1Execute(
    target(),
    'SELECT count(*) AS tags FROM tags',
  );
  check(
    "3 a delete runs the migration's trigger: one row changed, three written",
    removed.body.meta?.changes === 1 &&
      removed.body.meta.rows_written === 3 &&
      untagged.results[0]?.[0]?.tags === 0,
    { removed: removed.body, untagged },
  );

  // ---- 4: a Durable Object ------------------------------------------------------------
  const audit = await web<{
    counts: { author: string; notes: number }[];
    audits: number;
  }>(1, host, '/audit');
  check(
    '4 a Durable Object reads the same database',
    JSON.stringify(audit.body.counts) ===
      '[{"author":"ann","notes":2},{"author":"bob","notes":3}]' &&
      audit.body.audits === 1,
    audit.body,
  );

  // ---- 5: another deployment ------------------------------------------------------------
  const fromReader = await web<{ notes: Note[] }>(
    0,
    readerHost,
    '/notes?author=bob',
  );
  const writtenByReader = await web<{ id: number }>(
    1,
    readerHost,
    '/notes',
    post({ author: 'cat', text: 'from the reader' }),
  );
  const seen = await web<{ notes: Note[] }>(2, host, '/notes?author=cat');
  check(
    "5 another deployment's Worker reads and writes the same database",
    fromReader.body.notes?.length === 3 &&
      writtenByReader.status === 200 &&
      seen.body.notes?.[0]?.text === 'from the reader',
    {
      fromReader: fromReader.body.notes?.length,
      writtenByReader: writtenByReader.body,
      seen: seen.body,
    },
  );

  // ---- 6: an operator -----------------------------------------------------------------------
  const executed = await d1Execute(
    target(),
    "SELECT author, count(*) AS notes FROM notes GROUP BY author ORDER BY author; UPDATE notes SET text = text || '!' WHERE author = 'cat'; SELECT text FROM notes WHERE author = 'cat';",
  );
  check(
    '6 `d1 execute` runs several statements and answers their rows',
    executed.count === 3 &&
      JSON.stringify(executed.results) ===
        '[[{"author":"ann","notes":2},{"author":"bob","notes":3},{"author":"cat","notes":1}],[{"text":"from the reader!"}]]',
    executed,
  );

  // ---- 7: the owner is killed ------------------------------------------------------------------
  const times: number[] = [];
  for (let n = 0; n < 30; n++)
    times.push((await web<unknown>(n, host, '/notes?author=ann')).ms);
  times.sort((a, b) => a - b);
  results.readMs = { p50: times[15], p95: times[28] };
  const acknowledged: number[] = [];
  for (let n = 0; n < 20; n++) {
    const kept = await web<{ id: number }>(
      n,
      host,
      '/notes',
      post({ author: 'dan', text: `kept ${n}` }),
    );
    if (kept.status === 200) acknowledged.push(kept.body.id);
  }
  // Which node runs the database's cell: the one whose events name its scope last.
  const scope = d1Scope('notes', {
    deployment: 'notes',
    environmentId: notes.id,
  });
  const owners = fleet
    .events('started')
    .filter((event) => event.scope === scope);
  const owner = Number(String(owners.at(-1)?.session ?? 'n0').slice(1, 2));
  const killedAt = Date.now();
  fleet.nodes[owner]?.child?.kill(9);
  alive = alive.filter((i) => i !== owner);
  // Another node takes the database once the owner's lease has run out: asked until it answers.
  let after = await web<{ notes: Note[] }>(0, host, '/notes?author=dan');
  while (after.status !== 200 && Date.now() - killedAt < 60_000) {
    await Bun.sleep(500);
    after = await web<{ notes: Note[] }>(0, host, '/notes?author=dan');
  }
  results.takeoverMs = Date.now() - killedAt;
  const ids = new Set(after.body.notes?.map((note) => note.id));
  check(
    '7 the node that owns the database is killed: every acknowledged write is there, through another node',
    acknowledged.length === 20 && acknowledged.every((id) => ids.has(id)),
    {
      owner,
      acknowledged: acknowledged.length,
      found: ids.size,
      status: after.status,
      takeoverMs: results.takeoverMs,
    },
  );
  const more = await web<{ id: number }>(
    1,
    host,
    '/notes',
    post({ author: 'dan', text: 'after the takeover' }),
  );
  check(
    '7 and the database takes writes again',
    more.status === 200 && more.body.id > Math.max(...acknowledged),
    more.body,
  );
  log(
    `timings: ${JSON.stringify({ readMs: results.readMs, takeoverMs: results.takeoverMs })}`,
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
    ? 'd1: all checks passed'
    : `d1: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
