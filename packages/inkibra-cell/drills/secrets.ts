// Sealed secrets per environment (docs/deployment-graph.md, "Secrets"), on
// three celld nodes over one bucket. A `vault` cell reaches an object store
// with credentials that are secrets:
//
//   1. An environment with its secrets set uses them.
//   2. Another environment on the same nodes has none: it cannot.
//   3. The first environment's sealed set, put into the second's state by
//      someone who can write the bucket, does not open there.
//   4. Its own secrets, set for it, work.
//   5. A rotation takes effect without a release or a restart.
//   6. No object in the bucket and no line of a node's events holds a value.
//   8. A secret a namespace or the app declares is a value in that code's
//      env, for its own environment only; a rotation reaches the app at
//      once and a cell when it next starts.
//   7. A copy (`secrets copy`) is a reference: it works, holds no value,
//      follows its source's rotation, and is overridden by an own value.
//
// usage: bun drills/secrets.ts [--dir DIR] [--out FILE]

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { append, current } from '../cli/ledger';
import { deploy, waitForNodes } from '../cli/release';
import {
  copySecrets,
  generateFleetKey,
  putFleetKey,
  setSecrets,
} from '../cli/secrets';
import { callCell, type CallResult, Fleet, log, ROOT, waitFor } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/secrets' },
    out: { type: 'string', default: '/tmp/inkibra-cell/secrets.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const FLEET = 'dev';
const D = 'web';
const BASE = 20140;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);

const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 600)}`}`,
  );
  if (!ok) failures.push(what);
}

const scope = (id: string, key: string) => `vault:${D}$${id}$${key}`;
async function call<T>(
  scopeName: string,
  method: string,
  args: unknown[],
  within = 30_000,
): Promise<CallResult<T>> {
  const started = Date.now();
  let last: CallResult<T> = { ok: false, code: 'NONE' };
  for (let attempt = 0; Date.now() - started < within; attempt++) {
    last = await callCell<T>(
      ports[attempt % ports.length] as number,
      scopeName,
      method,
      args,
    );
    if (last.ok) return last;
    await Bun.sleep(200);
  }
  return last;
}

const bucket = await fleet.bucket('cell-secrets', BASE);
// The object store the vaults keep files in: another bucket of the same server.
const FILES = 'vault-files';
{
  const made = Bun.spawnSync([
    'curl',
    '-s',
    '-o',
    '/dev/null',
    '-w',
    '%{http_code}',
    '--aws-sigv4',
    'aws:amz:us-east-1:s3',
    '--user',
    `${bucket.key}:${bucket.secret}`,
    '-X',
    'PUT',
    `${bucket.endpoint}/${FILES}`,
  ]);
  if (made.stdout.toString() !== '200')
    throw new Error(`create bucket ${FILES}: ${made.stdout}`);
}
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

const bundle = join(fleet.dir, 'secrets-app.js');
{
  const host = new URL(bucket.endpoint).host;
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(ROOT, 'celld-node/__tests__/fixtures/secrets-app.ts'),
    '--target',
    'bun',
    '--outfile',
    bundle,
    '--define',
    `__FILES_ENDPOINT__=${JSON.stringify(bucket.endpoint)}`,
    '--define',
    `__FILES_BUCKET__=${JSON.stringify(FILES)}`,
    '--define',
    `__FILES_HOST__=${JSON.stringify(host)}`,
  ]);
  if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
}

async function environment(name: string) {
  const made = await createEnvironment(bucket.store, FLEET, D, name, {
    switches: { effects: 'on' },
  });
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: D,
    environment: made.route.id,
    name,
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, D, made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  return made.route;
}

/** Until every node has applied the environment's ledger entry `seq`. */
async function applied(id: string, seq: number | null) {
  if (seq === null) throw new Error('nothing was written');
  const nodes = await waitForNodes(bucket.store, D, id, seq, {
    timeoutMs: 60_000,
    intervalMs: 200,
  });
  if (!nodes.applied)
    throw new Error(`entry ${seq} of ${id} did not reach every node`);
  return nodes.waitedMs;
}

try {
  const main = await environment('main');
  const pr = await environment('pr-1');

  // ---- 1 ----------------------------------------------------------------------
  const set = await setSecrets(bucket.store, FLEET, D, main.id, {
    FILES_KEY: bucket.key,
    FILES_SECRET: bucket.secret,
  });
  const setMs = await applied(main.id, set.seq);
  const stored = await call(scope(main.id, 'k1'), 'put', [
    'main/a.txt',
    'hello from main',
  ]);
  const read = await call<string | null>(scope(main.id, 'k1'), 'get', [
    'main/a.txt',
  ]);
  check(
    '1 an environment uses the secrets set for it',
    stored.ok && read.ok && read.value === 'hello from main',
    { stored, read },
  );

  // ---- 2 ----------------------------------------------------------------------
  const without = await call(
    scope(pr.id, 'k1'),
    'put',
    ['pr/a.txt', 'x'],
    4000,
  );
  check(
    "2 an environment without secrets has none of its neighbour's",
    !without.ok,
    without,
  );

  // ---- 3 ----------------------------------------------------------------------
  const mainSet = (await current(bucket.store, D, main.id)).state.secrets;
  if (mainSet === undefined) throw new Error('main has no secret set');
  const moved = await append(bucket.store, D, pr.id, (now) => ({
    transition: {
      kind: 'secrets',
      set: mainSet.set,
      changed: mainSet.names,
      removed: [],
    },
    state: { ...now.state, secrets: mainSet },
  }));
  await applied(pr.id, moved?.n ?? null);
  const withMoved = await call(
    scope(pr.id, 'k2'),
    'put',
    ['pr/b.txt', 'x'],
    4000,
  );
  const refused = fleet
    .events('secrets')
    .filter((e) => e.environment === `${D}/pr-1` && e.set === mainSet.set);
  const refusedNames = (refused[0]?.refused as { name: string }[] | undefined)
    ?.map((r) => r.name)
    .sort();
  check(
    "3 another environment's sealed values do not open here",
    !withMoved.ok &&
      refused.length === NODES &&
      JSON.stringify(refusedNames) ===
        JSON.stringify(['FILES_KEY', 'FILES_SECRET']) &&
      refused.every((e) => (e.names as string[]).length === 0),
    { withMoved, refused: refused[0] },
  );

  // ---- 4 ----------------------------------------------------------------------
  const own = await setSecrets(bucket.store, FLEET, D, pr.id, {
    FILES_KEY: bucket.key,
    FILES_SECRET: bucket.secret,
  });
  await applied(pr.id, own.seq);
  const prStored = await call(scope(pr.id, 'k3'), 'put', [
    'pr/c.txt',
    'hello from pr-1',
  ]);
  const prRead = await call<string | null>(scope(pr.id, 'k3'), 'get', [
    'pr/c.txt',
  ]);
  check(
    '4 its own secrets, set for it, work',
    prStored.ok && prRead.ok && prRead.value === 'hello from pr-1',
    { prStored, prRead },
  );

  // ---- 5 ----------------------------------------------------------------------
  const wrong = await setSecrets(bucket.store, FLEET, D, main.id, {
    FILES_SECRET: 'not-the-secret',
  });
  const wrongMs = await applied(main.id, wrong.seq);
  const afterWrong = await call(
    scope(main.id, 'k4'),
    'get',
    ['main/a.txt'],
    4000,
  );
  const right = await setSecrets(bucket.store, FLEET, D, main.id, {
    FILES_SECRET: bucket.secret,
  });
  await applied(main.id, right.seq);
  const afterRight = await call<string | null>(scope(main.id, 'k5'), 'get', [
    'main/a.txt',
  ]);
  check(
    '5 a rotation takes effect without a release: a wrong value is refused by the store, the right one works again',
    !afterWrong.ok && afterRight.ok && afterRight.value === 'hello from main',
    { afterWrong, afterRight },
  );
  const heads = [
    await current(bucket.store, D, main.id),
    await current(bucket.store, D, pr.id),
  ].map((state) => state.state.head);
  results.rotation = {
    setMs,
    wrongMs,
    sets: fleet.events('secrets').length,
    heads,
  };

  // ---- 7: a copy is a reference ------------------------------------------------
  const pr2 = await environment('pr-2');
  const opens = (name: string) =>
    fleet.events('secrets').filter((e) => e.environment === `${D}/${name}`)
      .length;
  /** Until every node has opened pr-2's secrets again (a reference followed its source). */
  const reopened = async (before: number) =>
    waitFor(
      'pr-2 opened its secrets again on every node',
      () => opens('pr-2') >= before + NODES,
      30_000,
    );
  const copied = await copySecrets(
    bucket.store,
    D,
    pr2.id,
    { environment: main.id },
    ['FILES_KEY', 'FILES_SECRET'],
  );
  await applied(pr2.id, copied.seq);
  const viaCopy = await call(scope(pr2.id, 'c1'), 'put', [
    'pr2/a.txt',
    'hello from pr-2',
  ]);
  const copySet = JSON.stringify(
    await bucket.store
      .get(`deployments/${D}/secrets/${copied.set}.json`)
      .then((bytes) =>
        bytes === null ? null : JSON.parse(Buffer.from(bytes).toString()),
      ),
  );
  check(
    '7 a copied secret works, and the copy holds a reference, not a value',
    viaCopy.ok &&
      copySet.includes(`"environment":"${main.id}"`) &&
      copySet.includes('"values":{}'),
    { viaCopy, copySet },
  );
  // The source rotates: the copy follows, with no entry in pr-2's own ledger.
  let before = opens('pr-2');
  await applied(
    main.id,
    (
      await setSecrets(bucket.store, FLEET, D, main.id, {
        FILES_SECRET: 'rotated-wrong',
      })
    ).seq,
  );
  const followMs = await reopened(before);
  const followedWrong = await call(
    scope(pr2.id, 'c2'),
    'get',
    ['pr2/a.txt'],
    4000,
  );
  before = opens('pr-2');
  await applied(
    main.id,
    (
      await setSecrets(bucket.store, FLEET, D, main.id, {
        FILES_SECRET: bucket.secret,
      })
    ).seq,
  );
  await reopened(before);
  const followedRight = await call<string | null>(scope(pr2.id, 'c3'), 'get', [
    'pr2/a.txt',
  ]);
  check(
    '7 the copy follows its source when it rotates',
    !followedWrong.ok &&
      followedRight.ok &&
      followedRight.value === 'hello from pr-2',
    { followedWrong, followedRight, followMs },
  );
  // An own value overrides the reference; copying again puts the reference back.
  await applied(
    pr2.id,
    (
      await setSecrets(bucket.store, FLEET, D, pr2.id, {
        FILES_SECRET: 'pr-2-own-wrong',
      })
    ).seq,
  );
  const overridden = await call(
    scope(pr2.id, 'c4'),
    'get',
    ['pr2/a.txt'],
    4000,
  );
  await applied(
    pr2.id,
    (
      await copySecrets(bucket.store, D, pr2.id, { environment: main.id }, [
        'FILES_SECRET',
      ])
    ).seq,
  );
  const referencedAgain = await call<string | null>(
    scope(pr2.id, 'c5'),
    'get',
    ['pr2/a.txt'],
  );
  check(
    '7 an own value overrides a copy, and a copy an own value',
    !overridden.ok &&
      referencedAgain.ok &&
      referencedAgain.value === 'hello from pr-2',
    { overridden, referencedAgain },
  );
  results.copy = { followMs };

  // ---- 8: a secret as a value, in a cell's env and in the app's ------------------
  type Given = { has: boolean; tail: string | null; names?: string[] };
  const asApp = async (route: { hostnames: string[] }, port: number) =>
    (await (
      await fetch(`http://127.0.0.1:${port + 100}/`, {
        headers: { host: route.hostnames[0] as string },
        signal: AbortSignal.timeout(20_000),
      })
    ).json()) as Given;
  const sleep = async (scopeName: string) => {
    for (let attempt = 0; attempt < 20; attempt++) {
      for (const port of ports) {
        const response = await fetch(
          `http://127.0.0.1:${port + 1}/evict/${scopeName}`,
          { method: 'POST', signal: AbortSignal.timeout(30_000) },
        ).catch(() => null);
        const ok = response?.ok === true;
        await response?.body?.cancel();
        if (ok) return;
      }
      await Bun.sleep(250);
    }
  };
  const before8 = {
    cell: await call<Given>(scope(main.id, 'e1'), 'token', []),
    app: await asApp(main, ports[0] as number),
  };
  await applied(
    main.id,
    (
      await setSecrets(bucket.store, FLEET, D, main.id, {
        API_TOKEN: 'token-value-A',
      })
    ).seq,
  );
  const appA = await Promise.all(ports.map((port) => asApp(main, port)));
  const cellA = await call<Given>(scope(main.id, 'e2'), 'token', []);
  const otherA = {
    cell: await call<Given>(scope(pr.id, 'e2'), 'token', []),
    app: await asApp(pr, ports[0] as number),
  };
  check(
    "8 a declared secret is in a cell's env and in the app's, for its own environment only",
    before8.cell.ok &&
      !before8.cell.value.has &&
      !before8.app.has &&
      appA.every((a) => a.has && a.tail === 'A') &&
      cellA.ok &&
      cellA.value.has &&
      cellA.value.tail === 'A' &&
      otherA.cell.ok &&
      !otherA.cell.value.has &&
      !otherA.app.has,
    { before8, appA, cellA, otherA },
  );
  check(
    '8 a cell is given only the secrets its namespace declares',
    cellA.ok && JSON.stringify(cellA.value.names) === '["API_TOKEN"]',
    cellA,
  );
  await applied(
    main.id,
    (
      await setSecrets(bucket.store, FLEET, D, main.id, {
        API_TOKEN: 'token-value-B',
      })
    ).seq,
  );
  const appB = await Promise.all(ports.map((port) => asApp(main, port)));
  const running = await call<Given>(scope(main.id, 'e2'), 'token', []);
  await sleep(scope(main.id, 'e2'));
  const restarted = await call<Given>(scope(main.id, 'e2'), 'token', []);
  check(
    '8 after a rotation the app has the new value at once; a cell when it next starts',
    appB.every((a) => a.tail === 'B') &&
      running.ok &&
      running.value.tail === 'A' &&
      restarted.ok &&
      restarted.value.tail === 'B',
    { appB, running, restarted },
  );

  // ---- 6 ----------------------------------------------------------------------
  const leaked: string[] = [];
  for (const prefix of ['deployments/', 'routing/']) {
    for (const object of await bucket.store.list(prefix)) {
      const bytes = await bucket.store.get(object);
      if (
        bytes !== null &&
        [
          bucket.secret,
          'not-the-secret',
          'rotated-wrong',
          'pr-2-own-wrong',
          'token-value-A',
          'token-value-B',
        ].some((value) => Buffer.from(bytes).includes(value))
      )
        leaked.push(object);
    }
  }
  for (const node of fleet.nodes)
    if (
      readFileSync(join(node.run, 'events.jsonl'), 'utf8').includes(
        bucket.secret,
      )
    )
      leaked.push(`${node.run}/events.jsonl`);
  check(
    '6 no object of the deployment or the fleet, and no event, holds a value',
    leaked.length === 0,
    leaked,
  );
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'secrets: all checks passed'
    : `secrets: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
