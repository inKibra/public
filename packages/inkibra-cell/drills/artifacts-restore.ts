// Restore of an Artifacts repository from a checkpoint, in a loop, with
// faults on the pushes before the checkpoint (drills/artifacts.ts's step 8,
// alone, many times). Packs through the node's cache, in an R2 bucket.
//
// Each iteration, on a new repository:
//   1. three pushes; the second is faulted by iteration (none; its container
//      killed a moment into the push; killed later in the push, about when
//      the node adopts its pack); each push's outcome is recorded, and the
//      acknowledged head is what the repository must hold;
//   2. the cell exported (its SQLite, as the checkpoint will read it), then a
//      checkpoint of it;
//   3. three more pushes, a compaction, a sweep with no grace;
//   4. a restore from the checkpoint; then ls-remote and a clone must give
//      the acknowledged head of step 1, and a push must land.
// A failure keeps everything: the fleet's directory (nodes' logs, MinIO),
// the exports before the checkpoint and after the restore, the
// checkpoint's own copy, and a summary of each (refs, pack rows, events).
//
// usage: bun drills/artifacts-restore.ts [--iterations 20] [--dir DIR] [--out FILE]

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { s3PackStore } from '../artifacts/packs';
import { createCheckpoint, exportCell } from '../cli/checkpoint';
import {
  createEnvironment,
  initFleet,
  stopEnvironment,
  waitForGeneration,
} from '../cli/environments';
import { keys } from '../cli/store';
import { restoreCells } from '../cli/migrations';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey, setSecrets } from '../cli/secrets';
import { objectKey } from '../cloudflare/workers';
import { callCell, Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    iterations: { type: 'string', default: '20' },
    // Which faults the iterations cycle through (none,kill-early,kill-late).
    faults: { type: 'string', default: 'none,kill-early,kill-late' },
    dir: { type: 'string', default: '/tmp/inkibra-cell/artifacts-restore' },
    out: {
      type: 'string',
      default: '/tmp/inkibra-cell/artifacts-restore.json',
    },
    'cf-token-file': {
      type: 'string',
      default: `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cf.token`,
    },
    'cf-account': {
      type: 'string',
      default: '2ed07d2f77ecb2aa43ca99a9c970597c',
    },
  },
});
const ITERATIONS = Number(values.iterations);
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const D = 'repos';
const BASE = 23940;
const NODES = 2;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const internal = ports.map((port) => `127.0.0.1:${port + 1}`);
const appUrl = (node: number) =>
  `http://127.0.0.1:${(ports[node] as number) + 100}`;
const keep = join(fleet.dir, 'kept');
mkdirSync(keep, { recursive: true });
const docker = (args: string[]) =>
  Bun.spawnSync(['docker', ...args])
    .stdout.toString()
    .trim();
const repoContainers = (repo: string) => {
  const encoded = Buffer.from(`cell-conf:${repo}`).toString('base64url');
  return docker([
    'ps',
    '--filter',
    'label=celld.cell',
    '--format',
    '{{.ID}} {{.Label "celld.cell"}}',
  ])
    .split('\n')
    .filter(
      (line) => line.includes(`artifacts-repo:${D}$`) && line.includes(encoded),
    )
    .map((line) => line.split(' ')[0] as string);
};

// Packs in an R2 bucket of this run.
const cfToken = readFileSync(values['cf-token-file'] as string, 'utf8').trim();
const verified = (await (
  await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
    headers: { authorization: `Bearer ${cfToken}` },
  })
).json()) as { result: { id: string } };
const packs = {
  endpoint: `https://${values['cf-account']}.r2.cloudflarestorage.com`,
  bucket: `cell-conf-restore-${Date.now().toString(36)}`,
  region: 'auto',
  key: verified.result.id,
  secret: new Bun.CryptoHasher('sha256').update(cfToken).digest('hex'),
};
const r2Api = `https://api.cloudflare.com/client/v4/accounts/${values['cf-account']}/r2/buckets`;
const made = (await (
  await fetch(r2Api, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cfToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: packs.bucket }),
  })
).json()) as { success: boolean; errors: unknown };
if (!made.success)
  throw new Error(`create R2 bucket: ${JSON.stringify(made.errors)}`);
const packStore = s3PackStore({
  endpoint: packs.endpoint,
  bucket: packs.bucket,
  region: packs.region,
  accessKeyId: packs.key,
  secretAccessKey: packs.secret,
});

const bucket = await fleet.bucket('cell-restore', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
const fleetKey = generateFleetKey();
await putFleetKey(bucket.store, FLEET, fleetKey.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, fleetKey.privateKey, { mode: 0o600 });
for (const [i, port] of ports.entries())
  await fleet.start({
    name: `n${i}`,
    port,
    bucket,
    fleet: FLEET,
    appPort: port + 100,
    keyFile,
    env: { CELLD_CONTAINER_PUBLISH: '1' },
  });

type Summary = {
  refs: Record<string, string>;
  packs: {
    seq: number;
    key: string;
    superseded_by: number | null;
    idx_sha256: string | null;
  }[];
  generation: number | null;
  events: { seq: number; kind: string; detail: string }[];
};
/** What a repository cell's database holds. */
function summarize(bytes: Uint8Array): Summary {
  const db = Database.deserialize(bytes);
  const has = (table: string) =>
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) !== null;
  const summary: Summary = {
    refs: has('refs')
      ? Object.fromEntries(
          (
            db.query('SELECT name, oid FROM refs').all() as {
              name: string;
              oid: string;
            }[]
          ).map((r) => [r.name, r.oid]),
        )
      : {},
    packs: has('packs')
      ? (db
          .query(
            'SELECT seq, key, superseded_by, idx_sha256 FROM packs ORDER BY seq',
          )
          .all() as Summary['packs'])
      : [],
    generation: has('repo')
      ? ((
          db.query('SELECT generation FROM repo').get() as {
            generation: number;
          } | null
        )?.generation ?? null)
      : null,
    events: has('events')
      ? (db
          .query('SELECT seq, kind, detail FROM events ORDER BY seq')
          .all() as Summary['events'])
      : [],
  };
  db.close();
  return summary;
}

const results: Record<string, unknown> = {
  started: new Date().toISOString(),
  iterations: [] as unknown[],
};
const failures: string[] = [];
let route: Awaited<ReturnType<typeof createEnvironment>>['route'] | undefined;

try {
  const created = await createEnvironment(bucket.store, FLEET, D, 'main', {
    switches: { effects: 'on' },
  });
  await waitForGeneration(bucket.store, FLEET, created.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  route = created.route;
  const host = route.hostnames[0] as string;
  const bundle = join(fleet.dir, 'artifacts-app.js');
  const define = (name: string, value: string) => [
    '--define',
    `${name}=${JSON.stringify(value)}`,
  ];
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(ROOT, 'cloudflare/__tests__/fixtures/artifacts/conformance.cell.ts'),
    '--target',
    'bun',
    '--outfile',
    bundle,
    ...define('__ARTIFACTS_ORIGIN__', appUrl(0)),
    ...define('__PACKS_ENDPOINT__', packs.endpoint),
    ...define('__PACKS_BUCKET__', packs.bucket),
    ...define('__PACKS_REGION__', packs.region),
    ...define('__PACKS_MODE__', 'attached'),
    ...define('__PACKS_HOST__', new URL(packs.endpoint).host),
    ...define('__PACKS_CONTAINER_ENDPOINT__', packs.endpoint),
    ...define('__AGENT_DOCKERFILE__', join(ROOT, 'artifacts/agent/Dockerfile')),
  ]);
  if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
  const secret = crypto.randomUUID();
  await setSecrets(bucket.store, FLEET, D, route.id, {
    PACKS_KEY: packs.key,
    PACKS_SECRET: packs.secret,
    CONFORMANCE_SECRET: secret,
  });
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: D,
    environment: route.id,
    name: 'main',
    vars: {},
    images: { store: bucket.store },
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, D, route.id, deployed.seq, {
      timeoutMs: 120_000,
    });

  const call = async (
    op: string,
    args: unknown[],
  ): Promise<{ value?: unknown; error?: { code: string } }> => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${appUrl(attempt % NODES)}/call`, {
        method: 'POST',
        headers: {
          host,
          'content-type': 'application/json',
          'x-conformance-secret': secret,
        },
        body: JSON.stringify({ op, args }),
      }).catch(() => undefined);
      if (response?.ok) return (await response.json()) as never;
      if (attempt > 60) throw new Error(`${op}: ${response?.status}`);
      await Bun.sleep(300);
    }
  };
  const git = async (
    args: string[],
    cwd: string,
    extraEnv: Record<string, string> = {},
  ) => {
    if (!existsSync(cwd)) return { code: 128, stdout: '', stderr: `no ${cwd}` };
    const child = Bun.spawn(
      ['git', '-c', `http.extraHeader=Host: ${host}`, ...args],
      {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  };
  const work = join(fleet.dir, 'work');
  mkdirSync(work, { recursive: true });

  for (let iteration = 0; iteration < ITERATIONS; iteration++) {
    const repo = `restore-${iteration}`;
    const faults = (values.faults as string).split(',') as (
      'none' | 'kill-early' | 'kill-late'
    )[];
    const fault = faults[iteration % faults.length] as (typeof faults)[number];
    const record: Record<string, unknown> = { iteration, repo, fault };
    (results.iterations as unknown[]).push(record);
    const scope = `artifacts-repo:${D}$${route.id}$${objectKey(`cell-conf:${repo}`)}`;
    // The namespace's index, keyed as the adapter keys it ('cell-conf' is
    // its own key). A base64 key here named an empty cell: the sweep found
    // no repository naming any pack, and took every pack whose commit
    // marker had not landed yet.
    const indexScope = `artifacts-index:${D}$${route.id}$${objectKey('cell-conf')}`;
    const repoInfo = (await call('create', [repo])).value as {
      remote: string;
      token: string;
    };
    const auth = [
      '-c',
      `http.extraHeader=Authorization: Bearer ${repoInfo.token}`,
    ];
    const src = join(work, repo);
    await git(['init', '-q', '-b', 'main', src], work);
    const pushes: {
      n: number;
      code: number;
      head: string;
      stderr: string;
      killed?: string | null;
    }[] = [];
    let acknowledged = '';
    const push = async (n: number, kill?: number) => {
      // A few MiB, so a push lasts long enough to fault.
      writeFileSync(
        join(src, `r${n}.bin`),
        crypto.getRandomValues(new Uint8Array(65536)).subarray(0, 65536),
      );
      for (let k = 0; k < 40; k++)
        writeFileSync(
          join(src, `r${n}-${k}.bin`),
          Buffer.from(crypto.getRandomValues(new Uint8Array(65536))),
        );
      await git(['add', '.'], src);
      await git(
        ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', `r${n}`],
        src,
      );
      const head = (await git(['rev-parse', 'HEAD'], src)).stdout.trim();
      // A faulted push is traced (curl's view), and gives up after five minutes.
      const pending = git(
        [
          ...auth,
          ...(kill === undefined
            ? []
            : ['-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=300']),
          'push',
          repoInfo.remote,
          'main',
        ],
        src,
        kill === undefined
          ? {}
          : { GIT_TRACE_CURL: '1', GIT_TRACE_CURL_NO_DATA: '1' },
      );
      let killed: string | null | undefined;
      if (kill !== undefined) {
        await Bun.sleep(kill);
        killed = repoContainers(repo)[0] ?? null;
        if (killed !== null) docker(['kill', killed]);
      }
      const pushed = await pending;
      if (kill !== undefined)
        writeFileSync(join(keep, `${repo}-push${n}.trace`), pushed.stderr);
      pushes.push({
        n,
        code: pushed.code,
        head,
        stderr: pushed.stderr.slice(-400),
        ...(kill === undefined ? {} : { killed }),
      });
      if (pushed.code === 0) acknowledged = head;
      return pushed.code === 0;
    };
    await push(0);
    await push(
      1,
      fault === 'none' ? undefined : fault === 'kill-early' ? 150 : 700,
    );
    await push(2);
    record.pushes = pushes;
    const acknowledgedAtCheckpoint = acknowledged;
    record.acknowledgedAtCheckpoint = acknowledgedAtCheckpoint;
    // What the checkpoint will read, read just before it.
    const before = await exportCell(internal, scope);
    const beforeSummary = before === null ? null : summarize(before.bytes);
    record.before =
      before === null
        ? null
        : {
            source: before.source,
            epoch: before.epoch,
            node: before.node,
            refs: beforeSummary?.refs,
          };
    const checkpoint = await createCheckpoint({
      store: bucket.store,
      cells: bucket.store,
      deployment: D,
      environment: route.id,
      nodes: internal,
      only: [scope],
      keyPrefix: `${D}$${route.id}$`,
    });
    record.checkpoint = { id: checkpoint.id, cell: checkpoint.cells[scope] };
    const copy = await bucket.store.get(
      `${keys.checkpoint(D, checkpoint.id)}/cells/${scope}.sqlite`,
    );
    const copySummary = copy === null ? null : summarize(copy);
    record.checkpointRefs = copySummary?.refs ?? null;
    for (let n = 3; n < 6; n++) await push(n);
    record.compacted = await callCell(ports[0] as number, scope, 'compact', []);
    // The sweep asks the repositories its index lists: this one must be listed.
    const indexed = await callCell<
      { ok: true; value: { repos: { name: string }[] } } | { error: unknown }
    >(ports[0] as number, indexScope, 'page', [{ limit: 100 }]);
    record.indexed =
      indexed.ok &&
      'value' in indexed.value &&
      indexed.value.value.repos.some((listed) => listed.name === repo);
    record.swept = await callCell(ports[0] as number, indexScope, 'sweep', [
      'cell-conf',
      0,
      null,
    ]);
    const restored = await restoreCells({
      store: bucket.store,
      deployment: D,
      environment: route.id,
      nodes: internal,
      requests: [{ scope, checkpoint: checkpoint.id }],
    });
    record.restored = { restored: restored.restored, failed: restored.failed };
    const listed = await git(
      [...auth, 'ls-remote', repoInfo.remote, 'refs/heads/main'],
      work,
    );
    const after = listed.stdout.split('\t')[0] ?? '';
    const cloned = await git(
      [...auth, 'clone', '-q', repoInfo.remote, join(work, `${repo}-clone`)],
      work,
    );
    const clonedHead =
      cloned.code === 0
        ? (
            await git(['rev-parse', 'HEAD'], join(work, `${repo}-clone`))
          ).stdout.trim()
        : '';
    const afterExport = await exportCell(internal, scope);
    const afterSummary =
      afterExport === null ? null : summarize(afterExport.bytes);
    record.after = {
      lsRemote: after,
      lsRemoteStderr: listed.stderr.slice(-300),
      cloned: cloned.code,
      clonedHead,
      refs: afterSummary?.refs,
    };
    const again = await push(6);
    const ok =
      record.indexed === true &&
      restored.restored.length === 1 &&
      after === acknowledgedAtCheckpoint &&
      (acknowledgedAtCheckpoint === ''
        ? cloned.code === 0
        : clonedHead === acknowledgedAtCheckpoint) &&
      again;
    record.ok = ok;
    log(
      `${ok ? 'ok  ' : 'FAIL'} iteration ${iteration} (${fault}): acknowledged ${acknowledgedAtCheckpoint.slice(0, 8) || '-'} checkpoint refs ${JSON.stringify(copySummary?.refs ?? null)} after ${after.slice(0, 8) || '-'} pushes ${pushes.map((p) => p.code).join(',')}`,
    );
    if (!ok) {
      failures.push(`iteration ${iteration}`);
      const dir = join(keep, repo);
      mkdirSync(dir, { recursive: true });
      if (before !== null)
        writeFileSync(join(dir, 'before-checkpoint.sqlite'), before.bytes);
      if (copy !== null) writeFileSync(join(dir, 'checkpoint.sqlite'), copy);
      if (afterExport !== null)
        writeFileSync(join(dir, 'after-restore.sqlite'), afterExport.bytes);
      writeFileSync(
        join(dir, 'summary.json'),
        JSON.stringify(
          {
            record,
            before: beforeSummary,
            checkpoint: copySummary,
            after: afterSummary,
          },
          null,
          2,
        ),
      );
    }
  }
} catch (error) {
  failures.push(
    `drill aborted: ${error instanceof Error ? error.stack : String(error)}`,
  );
  log(`aborted: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  try {
    if (route !== undefined) {
      const stopped = await stopEnvironment(bucket.store, FLEET, D, 'main');
      await waitForGeneration(bucket.store, FLEET, stopped.generation, {
        timeoutMs: 30_000,
        intervalMs: 200,
      });
    }
  } catch (error) {
    log(`stopping the environment: ${String(error)}`);
  }
  fleet.stop();
  for (const line of docker([
    'ps',
    '--filter',
    'label=celld.cell',
    '--format',
    '{{.ID}} {{.Label "celld.cell"}}',
  ]).split('\n'))
    if (line.includes(`artifacts-repo:${D}$`) && line.includes('$b.')) {
      const id = line.split(' ')[0] as string;
      if (
        (route !== undefined && line.includes(route.id)) ||
        route === undefined
      )
        docker(['rm', '-f', id]);
    }
  // The packs bucket goes unless a failure needs it looked at.
  if (failures.length === 0) {
    const objects: string[] = [];
    for await (const object of packStore.list('')) objects.push(object.key);
    for (const object of objects) await packStore.delete(object);
    await fetch(`${r2Api}/${packs.bucket}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${cfToken}` },
    });
  } else results.keptPacksBucket = packs.bucket;
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, JSON.stringify(results, null, 2));
  log(
    failures.length === 0
      ? `restore drill: ${ITERATIONS} of ${ITERATIONS} passed`
      : `restore drill: ${failures.length} failed; kept in ${keep}`,
  );
  process.exit(failures.length === 0 ? 0 : 1);
}
