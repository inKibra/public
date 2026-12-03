// Cloudflare Artifacts on a local fleet of four nodes (docs/artifacts.md):
// the conformance Worker (artifacts/conformance/worker.ts, unchanged from
// what runs on Cloudflare) deployed as a Cell deployment, its repositories
// cells with git containers on the node's Docker, its packs in MinIO.
//
//   1. The conformance suite (artifacts/__tests__/conformance.test.ts)
//      passes against the fleet, with real git clients, through every node.
//   2. A push is answered by a node that does not own the repository; a
//      clone through a third node has it.
//   3. The node that owns a repository is killed: every acknowledged push
//      is there, through another node, whose container is a new one.
//   4. A push whose container is killed before the commit is not visible;
//      the push after it lands.
//   5. Nothing of the drill's is left running.
//   6. A fork while its parent's node is lost: the fork is there whole, or
//      not there and its name free.
//   7. The owner's node is killed in the middle of a push: the push is
//      acknowledged and there, or failed and not visible (or, committed
//      before the node died, visible and whole); the push again lands.
//   8. A repository restored from a checkpoint, after a compaction and a
//      sweep, is as it was, clones, and takes a push.
//
// The nodes keep their state in a local MinIO; the repositories' packs go to
// an R2 bucket (a container reaches the Internet only).
//
// usage: bun drills/artifacts.ts [--dir DIR] [--out FILE] [--skip-suite] [--base PORT]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  initFleet,
  stopEnvironment,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey, setSecrets } from '../cli/secrets';
import { createCheckpoint } from '../cli/checkpoint';
import { restoreCells } from '../cli/migrations';
import { s3PackStore } from '../artifacts/packs';
// A cell's key from its object's name, as the Workers adapter makes it.
import { objectKey } from '../cloudflare/workers';
import { callCell, Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    /** Ports from here: runs of other drills on one machine keep apart. */
    base: { type: 'string', default: '21740' },
    dir: { type: 'string', default: '/tmp/inkibra-cell/artifacts' },
    out: { type: 'string', default: '/tmp/inkibra-cell/artifacts.json' },
    'skip-suite': { type: 'boolean', default: false },
    // attached: the node's pack cache (the default); presigned: URLs the cell signs.
    packs: { type: 'string', default: 'attached' },
    // Where packs live. A container reaches the Internet and nothing of the
    // node's (celld's fence), so a local MinIO is out of its reach: the
    // drill's packs go to an R2 bucket, as a fleet's go to S3.
    // One bucket a run: R2 removes a bucket asynchronously, so a name is not reused.
    'packs-bucket': {
      type: 'string',
      default: `cell-conf-artifacts-${Date.now().toString(36)}`,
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
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const D = 'repos';
const BASE = Number(values.base);
const NODES = 4;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 800)}`}`,
  );
  if (!ok) failures.push(what);
}
const docker = (args: string[]) =>
  Bun.spawnSync(['docker', ...args])
    .stdout.toString()
    .trim();
const running = () =>
  docker([
    'ps',
    '--filter',
    'label=celld.cell',
    '--format',
    '{{.ID}} {{.Label "celld.node"}} {{.Label "celld.cell"}}',
  ])
    .split('\n')
    .filter((line) => / n[0-3] artifacts-repo:/.test(line));

const bucket = await fleet.bucket('cell-artifacts', BASE);
// R2's S3 credentials for an API token: its id, and its value's SHA-256.
const cfToken = readFileSync(values['cf-token-file'] as string, 'utf8').trim();
const verified = (await (
  await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
    headers: { authorization: `Bearer ${cfToken}` },
  })
).json()) as { result: { id: string } };
const packs = {
  endpoint: `https://${values['cf-account']}.r2.cloudflarestorage.com`,
  bucket: values['packs-bucket'] as string,
  region: 'auto',
  key: verified.result.id,
  secret: new Bun.CryptoHasher('sha256').update(cfToken).digest('hex'),
};
// The bucket is the drill's (cell-conf-*): made now, emptied and removed at the end.
const r2Api = `https://api.cloudflare.com/client/v4/accounts/${values['cf-account']}/r2/buckets`;
const madeBucket = (await (
  await fetch(r2Api, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cfToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: packs.bucket }),
  })
).json()) as { success: boolean; errors: unknown };
if (!madeBucket.success)
  throw new Error(
    `create R2 bucket ${packs.bucket}: ${JSON.stringify(madeBucket.errors)}`,
  );
const packStore = s3PackStore({
  endpoint: packs.endpoint,
  bucket: packs.bucket,
  region: packs.region,
  accessKeyId: packs.key,
  secretAccessKey: packs.secret,
});
await initFleet(bucket.store, FLEET, 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
let alive = [0, 1, 2, 3];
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

// The repository's cell key as the container's label shows it (encoded).
const DRILL_REPO = Buffer.from('cell-conf:drill-repo').toString('base64url');
const appUrl = (node: number) =>
  `http://127.0.0.1:${(ports[node] as number) + 100}`;

try {
  const made = await createEnvironment(bucket.store, FLEET, D, 'main', {
    switches: { effects: 'on' },
  });
  await waitForGeneration(bucket.store, FLEET, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const host = made.route.hostnames[0] as string;
  const packsUrl = new URL(packs.endpoint);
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
    ...define('__PACKS_MODE__', values.packs as string),
    ...define('__PACKS_HOST__', packsUrl.host),
    ...define('__PACKS_CONTAINER_ENDPOINT__', packs.endpoint),
    ...define('__AGENT_DOCKERFILE__', join(ROOT, 'artifacts/agent/Dockerfile')),
  ]);
  if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
  const secret = crypto.randomUUID();
  const set = await setSecrets(bucket.store, FLEET, D, made.route.id, {
    PACKS_KEY: packs.key,
    PACKS_SECRET: packs.secret,
    CONFORMANCE_SECRET: secret,
  });
  void set;
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: D,
    environment: made.route.id,
    name: 'main',
    vars: {},
    images: { store: bucket.store },
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, D, made.route.id, deployed.seq, {
      timeoutMs: 120_000,
    });
  const secretFile = join(fleet.dir, 'conformance.secret');
  writeFileSync(secretFile, secret, { mode: 0o600 });

  /** The conformance Worker's `/call`, through node `node`. */
  const call = async (
    op: string,
    args: unknown[],
    node = 0,
  ): Promise<{ value?: unknown; error?: { code: string } }> => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(
        `${appUrl(alive[(node + attempt) % alive.length] as number)}/call`,
        {
          method: 'POST',
          headers: {
            host,
            'content-type': 'application/json',
            'x-conformance-secret': secret,
          },
          body: JSON.stringify({ op, args }),
        },
      ).catch(() => undefined);
      if (response?.ok) return (await response.json()) as never;
      if (attempt > 100)
        throw new Error(`${op}: ${response?.status} ${await response?.text()}`);
      await Bun.sleep(300);
    }
  };
  const git = async (args: string[], cwd: string, node = 0) => {
    if (!existsSync(cwd)) return { code: 128, stdout: '', stderr: `no ${cwd}` };
    const child = Bun.spawn(
      ['git', '-c', `http.extraHeader=Host: ${host}`, ...args],
      {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    void node;
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  };
  // A remote through node `node` (the origin names node 0's port).
  const via = (remote: string, node: number) =>
    remote.replace(appUrl(0), appUrl(node));

  // ---- 1: the conformance suite --------------------------------------------------------
  // The first repository waits for its container's image to load.
  const warm = await call('create', ['warm-up']);
  results.warm = warm;
  if (!values['skip-suite']) {
    const started = Date.now();
    const suite = Bun.spawn(
      [
        fleet.bun,
        'test',
        '__tests__/conformance.test.ts',
        '--timeout',
        '120000',
      ],
      {
        cwd: join(ROOT, 'artifacts'),
        env: {
          ...process.env,
          ARTIFACTS_TARGET: appUrl(0),
          ARTIFACTS_HOST: host,
          ARTIFACTS_SECRET_FILE: secretFile,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [out, err] = await Promise.all([
      new Response(suite.stdout).text(),
      new Response(suite.stderr).text(),
    ]);
    const code = await suite.exited;
    const summary = (out + err)
      .split('\n')
      .filter(
        (line) =>
          /^\((pass|fail)\)| pass$| fail$/.test(line.trim()) ||
          line.includes('error:'),
      );
    writeFileSync(join(fleet.dir, 'suite.log'), out + err);
    results.suite = { code, ms: Date.now() - started, summary };
    check(
      '1 the conformance suite passes against the fleet',
      code === 0,
      summary.filter((l) => !l.startsWith('(pass)')),
    );
  }

  // ---- 2: a push and a clone through other nodes ------------------------------------------
  const work = join(fleet.dir, 'work');
  mkdirSync(work, { recursive: true });
  const repo = (await call('create', ['drill-repo'])).value as {
    remote: string;
    token: string;
  };
  const auth = ['-c', `http.extraHeader=Authorization: Bearer ${repo.token}`];
  await git(['init', '-q', '-b', 'main', 'src'], work);
  const src = join(work, 'src');
  const commit = async (n: number) => {
    writeFileSync(join(src, 'n.txt'), `${n}\n`);
    await git(['add', 'n.txt'], src);
    await git(
      ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', `c${n}`],
      src,
    );
    return (await git(['rev-parse', 'HEAD'], src)).stdout.trim();
  };
  const acknowledged: string[] = [];
  for (let n = 0; n < 3; n++) {
    const oid = await commit(n);
    const pushed = await git(
      [...auth, 'push', via(repo.remote, n % NODES), 'main'],
      src,
    );
    if (pushed.code === 0) acknowledged.push(oid);
    else log(`push ${n}: ${pushed.stderr}`);
  }
  const cloned = await git(
    [...auth, 'clone', '-q', via(repo.remote, 2), 'c2'],
    work,
  );
  const head =
    cloned.code === 0
      ? (await git(['rev-parse', 'HEAD'], join(work, 'c2'))).stdout.trim()
      : '';
  check(
    '2 pushes through every node land; a clone through a third has them',
    acknowledged.length === 3 &&
      cloned.code === 0 &&
      head === acknowledged.at(-1),
    { acknowledged, head, cloned: cloned.stderr },
  );

  // ---- 3: the owner is killed ------------------------------------------------------------
  const owners = running().filter((line) => line.includes(DRILL_REPO));
  const owner = Number(/ n(\d) /.exec(owners[0] ?? '')?.[1] ?? -1);
  results.owner = { owners };
  if (owner >= 0) {
    fleet.nodes[owner]?.child?.kill(9);
    alive = alive.filter((n) => n !== owner);
    const survivor = alive[0] as number;
    const started = Date.now();
    let lsRemote = { code: 1, stdout: '', stderr: '' };
    while (Date.now() - started < 90_000) {
      lsRemote = await git(
        [...auth, 'ls-remote', via(repo.remote, survivor)],
        work,
      );
      if (
        lsRemote.code === 0 &&
        lsRemote.stdout.includes(acknowledged.at(-1) as string)
      )
        break;
      await Bun.sleep(1000);
    }
    results.failoverMs = Date.now() - started;
    const clone = await git(
      [...auth, 'clone', '-q', via(repo.remote, survivor), 'after-kill'],
      work,
    );
    const log3 = (
      await git(['log', '--format=%H'], join(work, 'after-kill'))
    ).stdout
      .trim()
      .split('\n');
    check(
      '3 the owner killed: every acknowledged push is there through another node',
      clone.code === 0 && acknowledged.every((oid) => log3.includes(oid)),
      { lsRemote: lsRemote.stderr, clone: clone.stderr, log3 },
    );
    const oid = await commit(3);
    const pushed = await git(
      [...auth, 'push', via(repo.remote, survivor), 'main'],
      src,
    );
    check(
      '3 a push after the failover lands',
      pushed.code === 0,
      pushed.stderr,
    );
    if (pushed.code === 0) acknowledged.push(oid);
  } else check('3 the repository has a container on some node', false, owners);

  // ---- 4: the container killed in the middle of a push ----------------------------------
  {
    const survivor = alive[0] as number;
    const before = (
      await git(
        [...auth, 'ls-remote', via(repo.remote, survivor), 'refs/heads/main'],
        work,
      )
    ).stdout.split('\t')[0];
    // A large push takes long enough to kill its container while git is still receiving it.
    const big = join(src, 'big.bin');
    writeFileSync(big, randomBytes(24 * 1024 * 1024));
    await git(['add', 'big.bin'], src);
    await git(
      ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'big'],
      src,
    );
    const pending = git(
      [...auth, 'push', via(repo.remote, survivor), 'main'],
      src,
    );
    await Bun.sleep(300);
    const container = running()
      .find((line) => line.includes(DRILL_REPO))
      ?.split(' ')[0];
    if (container !== undefined) docker(['kill', container]);
    const killed = await pending;
    results.midPush = { container: container ?? null, pushExit: killed.code };
    const after = (
      await git(
        [...auth, 'ls-remote', via(repo.remote, survivor), 'refs/heads/main'],
        work,
      )
    ).stdout.split('\t')[0];
    const local = (await git(['rev-parse', 'HEAD'], src)).stdout.trim();
    // Either the push failed and nothing moved, or it was acknowledged and is there.
    check(
      '4 a push whose container is killed is either acknowledged and there, or failed and not visible',
      (killed.code !== 0 && after === before) ||
        (killed.code === 0 && after === local),
      {
        killed: killed.code,
        stderr: killed.stderr.slice(-400),
        before,
        after,
        local,
        container,
      },
    );
    const again = await git(
      [...auth, 'push', via(repo.remote, survivor), 'main'],
      src,
    );
    const now = (
      await git(
        [...auth, 'ls-remote', via(repo.remote, survivor), 'refs/heads/main'],
        work,
      )
    ).stdout.split('\t')[0];
    check(
      '4 the push again lands, on a new container',
      again.code === 0 && now === local,
      again.stderr.slice(-400),
    );
  }

  // ---- 6: a fork while the parent's node is lost ------------------------------------------
  // (Before 5: it needs a second node to lose.)
  const ownerOf = (repo: string) => {
    const encoded = Buffer.from(`cell-conf:${repo}`).toString('base64url');
    const line = running().find((each) => each.includes(encoded));
    return Number(/ n(\d) /.exec(line ?? '')?.[1] ?? -1);
  };
  {
    const parent = ownerOf('drill-repo');
    const survivor = alive.find((n) => n !== parent) as number;
    const forking = call(
      'repo.fork',
      ['drill-repo', 'drill-fork', { defaultBranchOnly: false }],
      survivor,
    );
    if (parent >= 0 && alive.length > 1) {
      fleet.nodes[parent]?.child?.kill(9);
      alive = alive.filter((n) => n !== parent);
    }
    const forked = await forking.catch((error: unknown) => ({
      error: { code: String(error) },
    }));
    results.forkDuringLoss = { parent, forked: forked.error ?? 'created' };
    // Either the fork exists whole, or it does not and its name is free.
    let got = await call('get', ['drill-fork']);
    for (
      let i = 0;
      i < 60 && got.error !== undefined && got.error.code !== 'NOT_FOUND';
      i++
    ) {
      await Bun.sleep(1000);
      got = await call('get', ['drill-fork']);
    }
    if (got.error === undefined) {
      const token = (
        (await call('repo.createToken', ['drill-fork', 'read', 600])).value as {
          plaintext: string;
        }
      ).plaintext;
      const remote = via(
        repo.remote.replace('drill-repo.git', 'drill-fork.git'),
        alive[0] as number,
      );
      const cloned = await git(
        [
          '-c',
          `http.extraHeader=Authorization: Bearer ${token}`,
          'clone',
          '-q',
          remote,
          'fork-clone',
        ],
        work,
      );
      const forkHead =
        cloned.code === 0
          ? (
              await git(['rev-parse', 'HEAD'], join(work, 'fork-clone'))
            ).stdout.trim()
          : '';
      const parentHead = (
        await git(
          [
            ...auth,
            'ls-remote',
            via(repo.remote, alive[0] as number),
            'refs/heads/main',
          ],
          work,
        )
      ).stdout.split('\t')[0];
      check(
        "6 a fork during the loss of its parent's node: there whole",
        cloned.code === 0 && forkHead === parentHead,
        { cloned: cloned.stderr, forkHead, parentHead },
      );
    } else {
      // The parent answers again once its cell has a new owner (its old owner's
      // lease); until then the binding reports the runtime's failure as INTERNAL_ERROR.
      let again = await call('repo.fork', [
        'drill-repo',
        'drill-fork',
        { defaultBranchOnly: false },
      ]);
      for (let i = 0; i < 60 && again.error?.code === 'INTERNAL_ERROR'; i++) {
        await Bun.sleep(1000);
        again = await call('repo.fork', [
          'drill-repo',
          'drill-fork',
          { defaultBranchOnly: false },
        ]);
      }
      check(
        "6 a fork during the loss of its parent's node: not there, and its name is free",
        again.error === undefined,
        { got, again },
      );
    }
  }

  // ---- 7: the owner's node is killed in the middle of a push ----------------------------
  {
    const owner = ownerOf('drill-repo');
    const survivor = alive.find((n) => n !== owner) as number;
    let before = '';
    for (let i = 0; i < 60 && before === ''; i++) {
      const listed = await git(
        [...auth, 'ls-remote', via(repo.remote, survivor), 'refs/heads/main'],
        work,
      );
      before = listed.code === 0 ? (listed.stdout.split('\t')[0] ?? '') : '';
      if (before === '') await Bun.sleep(1000);
    }
    writeFileSync(join(src, 'big2.bin'), randomBytes(24 * 1024 * 1024));
    await git(['add', 'big2.bin'], src);
    await git(
      ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'big2'],
      src,
    );
    const local = (await git(['rev-parse', 'HEAD'], src)).stdout.trim();
    const pending = git(
      [...auth, 'push', via(repo.remote, survivor), 'main'],
      src,
    );
    await Bun.sleep(400);
    if (owner >= 0 && owner !== survivor) {
      fleet.nodes[owner]?.child?.kill(9);
      alive = alive.filter((n) => n !== owner);
    }
    const pushed = await pending;
    let after = '';
    for (let i = 0; i < 60; i++) {
      const listed = await git(
        [
          ...auth,
          'ls-remote',
          via(repo.remote, alive[0] as number),
          'refs/heads/main',
        ],
        work,
      );
      if (listed.code === 0) {
        after = listed.stdout.split('\t')[0] ?? '';
        break;
      }
      await Bun.sleep(1000);
    }
    results.ownerKilledMidPush = {
      owner,
      pushExit: pushed.code,
      before,
      after,
      local,
    };
    check(
      '7 the owner killed mid-push: acknowledged and there, or failed and not visible',
      (pushed.code === 0 && after === local) ||
        (pushed.code !== 0 && (after === before || after === local)),
      results.ownerKilledMidPush,
    );
    // A failed push that is visible was committed before the owner died: git's unknown outcome, never half a push.
    if (after === local) {
      const clone = await git(
        [
          ...auth,
          'clone',
          '-q',
          via(repo.remote, alive[0] as number),
          'after-owner-kill',
        ],
        work,
      );
      check(
        '7 what is visible is whole: it clones',
        clone.code === 0,
        clone.stderr.slice(-400),
      );
    }
    const again = await git(
      [...auth, 'push', via(repo.remote, alive[0] as number), 'main'],
      src,
    );
    check('7 the push again lands', again.code === 0, again.stderr.slice(-400));
  }

  // ---- 8: restore from a checkpoint, after a compaction and a sweep ----------------------
  {
    const node = alive[0] as number;
    const scopeOf = (cellId: string, key: string) =>
      `${cellId}:${D}$${made.route.id}$${objectKey(key)}`;
    const repoScope = scopeOf('artifacts-repo', 'cell-conf:restore-repo');
    const indexScope = scopeOf('artifacts-index', 'cell-conf');
    const restoring = (await call('create', ['restore-repo'], node)).value as {
      remote: string;
      token: string;
    };
    const rauth = [
      '-c',
      `http.extraHeader=Authorization: Bearer ${restoring.token}`,
    ];
    const rsrc = join(work, 'restore-src');
    await git(['init', '-q', '-b', 'main', rsrc], work);
    const step = async (n: number) => {
      writeFileSync(join(rsrc, `r${n}.txt`), `${n}\n`);
      await git(['add', '.'], rsrc);
      await git(
        ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', `r${n}`],
        rsrc,
      );
      return git([...rauth, 'push', via(restoring.remote, node), 'main'], rsrc);
    };
    const stepFailures: string[] = [];
    const pushStep = async (n: number) => {
      const pushed = await step(n);
      if (pushed.code !== 0)
        stepFailures.push(`r${n}: ${pushed.stderr.slice(-300)}`);
    };
    for (let n = 0; n < 3; n++) await pushStep(n);
    const atCheckpoint = (await git(['rev-parse', 'HEAD'], rsrc)).stdout.trim();
    const internal = alive.map((n) => `127.0.0.1:${(ports[n] as number) + 1}`);
    const checkpoint = await createCheckpoint({
      store: bucket.store,
      cells: bucket.store,
      deployment: D,
      environment: made.route.id,
      nodes: internal,
      only: [repoScope],
      keyPrefix: `${D}$${made.route.id}$`,
    });
    for (let n = 3; n < 6; n++) await pushStep(n);
    results.restorePushFailures = stepFailures;
    check(
      '8 the pushes before and after the checkpoint land',
      stepFailures.length === 0,
      stepFailures,
    );
    const compacted = await callCell<unknown>(
      ports[node] as number,
      repoScope,
      'compact',
      [],
    );
    const swept = await callCell<unknown>(
      ports[node] as number,
      indexScope,
      'sweep',
      ['cell-conf', 0, null],
    );
    const restored = await restoreCells({
      store: bucket.store,
      deployment: D,
      environment: made.route.id,
      nodes: internal,
      requests: [{ scope: repoScope, checkpoint: checkpoint.id }],
    });
    const after = (
      await git(
        [...rauth, 'ls-remote', via(restoring.remote, node), 'refs/heads/main'],
        work,
      )
    ).stdout.split('\t')[0];
    const clone = await git(
      [...rauth, 'clone', '-q', via(restoring.remote, node), 'restored-clone'],
      work,
    );
    const head =
      clone.code === 0
        ? (
            await git(['rev-parse', 'HEAD'], join(work, 'restored-clone'))
          ).stdout.trim()
        : '';
    results.restore = {
      checkpoint: checkpoint.id,
      compacted,
      swept,
      restored: restored.restored,
      failed: restored.failed,
    };
    check(
      '8 a repository restored from a checkpoint, after a compaction and a sweep, is as it was and clones',
      restored.restored.length === 1 &&
        after === atCheckpoint &&
        head === atCheckpoint,
      {
        after,
        head,
        atCheckpoint,
        clone: clone.stderr.slice(-300),
        restored,
        compacted,
        swept,
      },
    );
    const again = await step(6);
    check(
      '8 the restored repository takes a push',
      again.code === 0,
      again.stderr.slice(-300),
    );
  }
} catch (error) {
  failures.push(
    `drill aborted: ${error instanceof Error ? error.stack : String(error)}`,
  );
  log(`aborted: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  // What the containers said, for a failed run.
  for (const line of running()) {
    const [id, node, scope] = line.split(' ');
    writeFileSync(
      join(
        fleet.dir,
        `container-${node}-${(scope ?? '').replace(/[^A-Za-z0-9.-]/g, '_')}.log`,
      ),
      Bun.spawnSync(['docker', 'logs', id as string]).stdout.toString() +
        Bun.spawnSync(['docker', 'logs', id as string]).stderr.toString(),
    );
  }
  // A killed node leaves its containers until it starts again (celld's
  // behaviour, docs/environments.md): those are removed here, not counted.
  const dead = [0, 1, 2, 3].filter((n) => !alive.includes(n));
  const ours = () =>
    running().filter((line) => !dead.some((n) => line.includes(` n${n} `)));
  for (const line of running())
    if (!ours().includes(line))
      docker(['rm', '-f', line.split(' ')[0] as string]);
  // A stopped environment takes its containers with it; the nodes are then killed.
  try {
    const stopped = await stopEnvironment(bucket.store, FLEET, D, 'main');
    await waitForGeneration(bucket.store, FLEET, stopped.generation, {
      timeoutMs: 30_000,
      intervalMs: 200,
    });
    for (let i = 0; i < 60 && ours().length > 0; i++) await Bun.sleep(1000);
  } catch (error) {
    log(`stopping the environment: ${String(error)}`);
  }
  fleet.stop();
  const left = await (async () => {
    for (let i = 0; i < 60; i++) {
      if (ours().length === 0) return [];
      await Bun.sleep(1000);
    }
    return ours();
  })();
  for (const line of left) docker(['rm', '-f', line.split(' ')[0] as string]);
  check('5 nothing of the drill is left running', left.length === 0, left);
  results.failures = failures;
  results.finished = new Date().toISOString();
  const leftovers: string[] = [];
  for await (const object of packStore.list('')) leftovers.push(object.key);
  for (const object of leftovers) await packStore.delete(object);
  await fetch(`${r2Api}/${packs.bucket}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${cfToken}` },
  });
  results.packObjectsRemoved = leftovers.length;
  writeFileSync(values.out as string, JSON.stringify(results, null, 2));
  log(
    failures.length === 0
      ? 'artifacts drill: all checks passed'
      : `artifacts drill: ${failures.length} failed`,
  );
  process.exit(failures.length === 0 ? 0 : 1);
}
