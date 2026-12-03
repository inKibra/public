// GitSpace as Artifacts' consumer, unmodified (docs/artifacts.md, "GitSpace"):
// GitSpace's Artifacts code store (packages/runtime-workspace-do/src/artifacts.ts)
// in a probe Worker on a fleet of two nodes, and its machine's checkout
// (packages/runtime-machine/src/artifactfs.ts, `acquireCheckout`) run here
// against the same remotes.
//
//   1. ensureEmptyProject: create, revoke the creation token by plaintext,
//      push the first commit from the Worker, info.
//   2. importProject: Hello-World imported at GitSpace's copy depth.
//   3. forkWorkspace: a fork with defaultBranchOnly false.
//   4. The reads: resolveRef, readCommit, readTree, readBlob, readFile, log,
//      listSnapshotPaths.
//   5. setBranch and initialCheckpoint: short-lived write tokens, revoked by id.
//   6. credentials, then the machine: `git fetch --depth 1 --update-shallow`
//      of the commit by its id (acquireCheckout's git path), and ArtifactFS
//      (its ArtifactFS path, with `--require-commit`).
//   7. ensureMachineSeedTarget then discardEmptyProject (an empty
//      repository's advertisement), deleteRepository.
//
// GitSpace's machine checkout insists on an https remote: the drill puts a
// TLS front (a self-signed certificate) before the fleet's app port, and its
// git environment trusts it (GIT_SSL_NO_VERIFY), as a machine's credential
// helper environment carries its token.
//
// usage: bun drills/gitspace-artifacts.ts [--gitspace DIR] [--artifact-fs BIN] [--dir DIR] [--out FILE] [--base PORT]
//
// Against a deployed fleet (`--target`: its stack's outputs, as
// deployments/01-inkibra-cell-aws/gitspace.ts reads them; `--secrets`: the
// packs store's PACKS_KEY and PACKS_SECRET; `--dns`: the environment's
// record, CLOUDFLARE_API_TOKEN), the same checks run through the fleet's
// public hostname over its real TLS, with the packs in the fleet's packs
// bucket (`appBucketNames.packs`), and no local fleet or TLS front.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createEnvironment,
  deleteEnvironment,
  initFleet,
  stopEnvironment,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey, setSecrets } from '../cli/secrets';
import { s3PackStore } from '../artifacts/packs';
import { fleetCellsPrefix } from '../cli/containers';
import { bucketStore } from '../cli/store';
import { pointAtTunnel } from './fixtures/gitspace/harness';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    /** Ports from here: runs of other drills on one machine keep apart. */
    base: { type: 'string', default: '22140' },
    gitspace: { type: 'string', default: '/tmp/gitspace-build' },
    'artifact-fs': { type: 'string', default: '/tmp/afs/bin/artifact-fs' },
    dir: { type: 'string', default: '/tmp/inkibra-cell/gitspace-artifacts' },
    out: {
      type: 'string',
      default: '/tmp/inkibra-cell/gitspace-artifacts.json',
    },
    'cf-token-file': {
      type: 'string',
      default: `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cf.token`,
    },
    'cf-account': {
      type: 'string',
      default: '2ed07d2f77ecb2aa43ca99a9c970597c',
    },
    target: { type: 'string' },
    secrets: { type: 'string' },
    zone: { type: 'string', default: 'inkibra.dev' },
    dns: { type: 'boolean', default: false },
  },
});
/** A deployed fleet's outputs (`--target`): where its bucket is, with the releaser's key. */
type Target = {
  fleetName: string;
  bucket: string;
  endpoint: string;
  region: string;
  tunnelHostname: string;
  releaserCredentials: string;
  appBucketNames: { packs: string };
};
const target =
  values.target === undefined
    ? undefined
    : (JSON.parse(readFileSync(values.target, 'utf8')) as Target);
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const D = 'gsart';
const BASE = Number(values.base);
const NODES = 2;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1200)}`}`,
  );
  if (!ok) failures.push(what);
}
const docker = (args: string[]) =>
  Bun.spawnSync(['docker', ...args])
    .stdout.toString()
    .trim();
const ours = () =>
  docker([
    'ps',
    '--filter',
    'label=celld.cell',
    '--format',
    '{{.ID}} {{.Label "celld.cell"}}',
  ])
    .split('\n')
    .filter((line) => line.includes(`artifacts-repo:${D}$`));

// Packs in an R2 bucket of this run (a container reaches only the Internet),
// or, on a deployed fleet, in its packs bucket.
const cfToken = readFileSync(values['cf-token-file'] as string, 'utf8').trim();
const r2Api = `https://api.cloudflare.com/client/v4/accounts/${values['cf-account']}/r2/buckets`;
const targetSecrets =
  values.secrets === undefined
    ? {}
    : (JSON.parse(readFileSync(values.secrets, 'utf8')) as Record<
        string,
        string
      >);
const packs =
  target === undefined
    ? await (async () => {
        const verified = (await (
          await fetch(
            'https://api.cloudflare.com/client/v4/user/tokens/verify',
            {
              headers: { authorization: `Bearer ${cfToken}` },
            },
          )
        ).json()) as { result: { id: string } };
        const made = {
          endpoint: `https://${values['cf-account']}.r2.cloudflarestorage.com`,
          bucket: `cell-conf-gsart-${Date.now().toString(36)}`,
          region: 'auto',
          key: verified.result.id,
          secret: new Bun.CryptoHasher('sha256').update(cfToken).digest('hex'),
        };
        const madeBucket = (await (
          await fetch(r2Api, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${cfToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ name: made.bucket }),
          })
        ).json()) as { success: boolean; errors: unknown };
        if (!madeBucket.success)
          throw new Error(
            `create R2 bucket: ${JSON.stringify(madeBucket.errors)}`,
          );
        return made;
      })()
    : {
        endpoint: target.endpoint,
        bucket: target.appBucketNames.packs,
        region: target.region,
        key: String(targetSecrets.PACKS_KEY),
        secret: String(targetSecrets.PACKS_SECRET),
      };

// The fleet: two local nodes on MinIO, or the deployed one's bucket with its releaser's key.
const bucket =
  target === undefined
    ? await fleet.bucket('cell-gsart', BASE)
    : (() => {
        const credentials = JSON.parse(target.releaserCredentials) as {
          accessKeyId: string;
          secretAccessKey: string;
        };
        return {
          store: bucketStore({
            endpoint: target.endpoint,
            bucket: target.bucket,
            region: target.region,
            accessKeyId: credentials.accessKeyId,
            secretAccessKey: credentials.secretAccessKey,
          }),
        };
      })();
const FLEET_NAME = target?.fleetName ?? FLEET;
if (target === undefined) {
  await initFleet(bucket.store, FLEET, 'example.dev');
  const key = generateFleetKey();
  await putFleetKey(bucket.store, FLEET, key.publicKey);
  const keyFile = join(fleet.dir, 'fleet.key');
  writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
  for (const [i, port] of ports.entries())
    await fleet.start({
      name: `n${i}`,
      port,
      bucket: bucket as Awaited<ReturnType<typeof fleet.bucket>>,
      fleet: FLEET,
      appPort: port + 100,
      keyFile,
      env: { CELLD_CONTAINER_PUBLISH: '1' },
    });
}

// The TLS front: https://127.0.0.1:<port> -> node 0's app port, with the environment's hostname.
let host = '';
const certDir = join(fleet.dir, 'tls');
mkdirSync(certDir, { recursive: true });
Bun.spawnSync([
  'openssl',
  'req',
  '-x509',
  '-newkey',
  'rsa:2048',
  '-nodes',
  '-days',
  '1',
  '-keyout',
  join(certDir, 'key.pem'),
  '-out',
  join(certDir, 'cert.pem'),
  '-subj',
  '/CN=127.0.0.1',
  '-addext',
  'subjectAltName=IP:127.0.0.1',
]);
const front =
  target !== undefined
    ? undefined
    : Bun.serve({
        port: BASE + 50,
        hostname: '127.0.0.1',
        idleTimeout: 0,
        tls: {
          cert: Bun.file(join(certDir, 'cert.pem')),
          key: Bun.file(join(certDir, 'key.pem')),
        },
        async fetch(request) {
          const url = new URL(request.url);
          const headers = new Headers(request.headers);
          headers.set('host', host);
          const body =
            request.method === 'GET' || request.method === 'HEAD'
              ? undefined
              : await request.arrayBuffer();
          return fetch(
            `http://127.0.0.1:${(ports[0] as number) + 100}${url.pathname}${url.search}`,
            {
              method: request.method,
              headers,
              body,
              redirect: 'manual',
            },
          );
        },
      });
let ORIGIN = `https://127.0.0.1:${front?.port}`;

try {
  // On a deployed fleet, an earlier run's environment (stopped) goes first.
  if (target !== undefined)
    await deleteEnvironment(bucket.store, FLEET_NAME, D, 'main', {
      yes: true,
    }).catch(() => undefined);
  const made = await createEnvironment(bucket.store, FLEET_NAME, D, 'main', {
    switches: { effects: 'on' },
  });
  await waitForGeneration(bucket.store, FLEET_NAME, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  host = made.route.hostnames[0] as string;
  if (target !== undefined) {
    // The fleet's public hostname, over its real TLS.
    ORIGIN = `https://${host}`;
    if (values.dns) {
      const token = process.env.CLOUDFLARE_API_TOKEN;
      if (token === undefined)
        throw new Error('--dns needs CLOUDFLARE_API_TOKEN');
      await pointAtTunnel(
        token,
        values.zone as string,
        host,
        target.tunnelHostname,
      );
    }
  }
  const bundle = join(fleet.dir, 'probe.js');
  const define = (name: string, value: string) => ({
    [name]: JSON.stringify(value),
  });
  const built = await Bun.build({
    entrypoints: [
      join(ROOT, 'drills/fixtures/gitspace/artifacts-probe.cell.ts'),
    ],
    target: 'bun',
    define: {
      ...define('__ARTIFACTS_ORIGIN__', ORIGIN),
      ...define('__PACKS_ENDPOINT__', packs.endpoint),
      ...define('__PACKS_BUCKET__', packs.bucket),
      ...define('__PACKS_HOST__', new URL(packs.endpoint).host),
      ...define('__PACKS_REGION__', packs.region),
      ...define(
        '__AGENT_DOCKERFILE__',
        join(ROOT, 'artifacts/agent/Dockerfile'),
      ),
    },
    plugins: [
      {
        name: 'gitspace-artifacts',
        setup: (build) =>
          void build.onResolve({ filter: /^gitspace-artifacts$/ }, () => ({
            path: join(
              values.gitspace as string,
              'packages/runtime-workspace-do/src/artifacts.ts',
            ),
          })),
      },
    ],
  });
  if (!built.success)
    throw new AggregateError(built.logs, 'bundling the probe failed');
  await Bun.write(bundle, built.outputs[0] as Blob);
  await setSecrets(bucket.store, FLEET_NAME, D, made.route.id, {
    PACKS_KEY: packs.key,
    PACKS_SECRET: packs.secret,
  });
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: D,
    environment: made.route.id,
    name: 'main',
    vars: {},
    images:
      target === undefined
        ? { store: bucket.store }
        : {
            store: bucket.store,
            prefix: fleetCellsPrefix(FLEET_NAME),
            platform: 'linux/amd64',
          },
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, D, made.route.id, deployed.seq, {
      timeoutMs: 120_000,
    });

  type Result = {
    ok?: unknown;
    error?: { name: string; message: string; code?: string } | string;
  };
  const probe = async (...calls: unknown[][]): Promise<Result[]> => {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(
        target === undefined
          ? `http://127.0.0.1:${(ports[attempt % NODES] as number) + 100}/`
          : `https://${host}/`,
        {
          method: 'POST',
          headers: {
            ...(target === undefined ? { host } : {}),
            'content-type': 'application/json',
          },
          body: JSON.stringify({ calls }),
          signal: AbortSignal.timeout(300_000),
        },
      ).catch(() => undefined);
      if (response?.ok) return (await response.json()) as Result[];
      if (attempt > 60)
        throw new Error(`probe: ${response?.status} ${await response?.text()}`);
      await Bun.sleep(500);
    }
  };
  const ok = (result: Result | undefined) =>
    result !== undefined && result.error === undefined;

  // ---- 1-3 ---------------------------------------------------------------------------------
  const [empty] = await probe(['ensureEmptyProject', 'p1', 'main']);
  results.ensureEmptyProject = empty;
  check(
    '1 ensureEmptyProject: created, its creation token revoked, its first commit pushed from the Worker',
    ok(empty) &&
      (empty?.ok as { remote?: string })?.remote?.startsWith(ORIGIN) === true,
    empty,
  );
  const [p1Head] = await probe(['resolveRef', 'project-p1', 'refs/heads/main']);
  check(
    '1 the empty project has its initial commit',
    typeof p1Head?.ok === 'string',
    p1Head,
  );

  const [imported] = await probe([
    'importProject',
    'p2',
    { url: 'https://github.com/octocat/Hello-World', branch: 'master' },
    null,
  ]);
  results.importProject = imported;
  check(
    '2 importProject: Hello-World at the copy depth',
    ok(imported) &&
      (imported?.ok as { source?: string })?.source ===
        'git:https://github.com/octocat/Hello-World',
    imported,
  );
  const [importedState] = await probe(['projectImported', 'p2', 'master']);
  check(
    '2 GitSpace sees the project imported',
    importedState?.ok === true,
    importedState,
  );

  const [forked] = await probe(['forkWorkspace', 'p2', 'w1']);
  results.forkWorkspace = forked;
  check(
    '3 forkWorkspace: a fork of the project (defaultBranchOnly false)',
    ok(forked) &&
      (forked?.ok as { source?: string })?.source ===
        'artifacts:gitspace/project-p2',
    forked,
  );

  // ---- 4: the reads -----------------------------------------------------------------------
  const HELLO = '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d';
  const [head, commit, log5] = await probe(
    ['resolveRef', 'workspace-w1', 'refs/heads/master'],
    ['readCommit', 'workspace-w1', HELLO],
    ['log', 'workspace-w1', HELLO, 5],
  );
  const tree =
    (commit?.ok as { treeHash?: string } | undefined)?.treeHash ?? '';
  const [entries, paths, file] = await probe(
    ['readTree', 'workspace-w1', tree],
    ['listSnapshotPaths', 'workspace-w1', tree],
    ['readFile', 'workspace-w1', HELLO, 'README'],
  );
  const readme = (
    (entries?.ok as { name: string; hash: string }[] | undefined) ?? []
  ).find((entry) => entry.name === 'README');
  const [blob] = await probe(['readBlob', 'workspace-w1', readme?.hash ?? '']);
  results.reads = { head, commit, log5, entries, paths, file, blob };
  check(
    '4 the reads: resolveRef, readCommit, readTree, readBlob, readFile, log, listSnapshotPaths',
    head?.ok === HELLO &&
      (commit?.ok as { message?: string })?.message?.startsWith(
        'Merge pull request #6',
      ) === true &&
      Array.isArray(log5?.ok) &&
      (paths?.ok as string[] | undefined)?.includes('README') === true &&
      (file?.ok as { text?: string })?.text === 'Hello World!\n' &&
      (blob?.ok as { text?: string })?.text === 'Hello World!\n',
    results.reads,
  );

  // ---- 5: short-lived write tokens --------------------------------------------------------
  const [branch, branchHead, checkpoint] = await probe(
    ['setBranch', 'workspace-w1', 'feature', HELLO],
    ['resolveRef', 'workspace-w1', 'refs/heads/feature'],
    ['initialCheckpoint', 'workspace-w1', 'w1', 'master'],
  );
  results.writes = { branch, branchHead, checkpoint };
  check(
    '5 setBranch and initialCheckpoint push refs with short-lived write tokens, revoked by id',
    ok(branch) &&
      branchHead?.ok === HELLO &&
      (checkpoint?.ok as { headCommit?: string })?.headCommit === HELLO,
    results.writes,
  );

  // ---- 6: the machine -------------------------------------------------------------------------
  const [credentials] = await probe([
    'credentials',
    'workspace-w1',
    'read',
    900,
  ]);
  const { remote, plaintext } = (credentials?.ok ?? {}) as {
    remote?: string;
    plaintext?: string;
  };
  check(
    '6 credentials: a read token and the https remote',
    typeof plaintext === 'string' && remote?.startsWith(ORIGIN) === true,
    credentials,
  );
  const { acquireCheckout } = (await import(
    join(
      values.gitspace as string,
      'packages/runtime-machine/src/artifactfs.ts',
    )
  )) as {
    acquireCheckout: (
      input: unknown,
    ) => Promise<{ mode: string; directory: string; commit: string }>;
  };
  const machine = join(fleet.dir, 'machine');
  const gitEnvironment = async () => ({
    // ArtifactFS's own state, as a machine's supervisor gives it.
    ARTIFACT_FS_ROOT: join(machine, '.artifact-fs'),
    GIT_SSL_NO_VERIFY: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${plaintext}`,
  });
  mkdirSync(join(machine, '.artifact-fs'), { recursive: true });
  const daemons: ReturnType<typeof Bun.spawn>[] = [];
  const checkout = (name: string, binary: string | undefined) =>
    acquireCheckout({
      name,
      directory: join(machine, name),
      source: { remote, ref: 'refs/heads/master', commit: HELLO },
      fixed: binary !== undefined,
      requiresFiltersOrSubmodules: false,
      host: {
        ...(binary === undefined ? {} : { binary }),
        root: machine,
        ensureDaemon: async (input: {
          binary: string;
          args: string[];
          env: Record<string, string>;
        }) => {
          daemons.push(
            Bun.spawn([input.binary, ...input.args], {
              env: { ...process.env, ...input.env },
              stdout: 'ignore',
              stderr: Bun.file(join(fleet.dir, 'artifact-fs.log')),
            }),
          );
        },
        gitEnvironment,
      },
      signal: AbortSignal.timeout(120_000),
      hydrateLfs: async () => undefined,
      submoduleEnvironment: gitEnvironment,
    }).then(
      (value) => ({ value }),
      (error: unknown) => ({
        error: String(error instanceof Error ? error.message : error),
      }),
    );
  const viaGit = await checkout('w1-git', undefined);
  results.checkoutGit = viaGit;
  check(
    "6 the machine's checkout by git: a depth-1 fetch of the commit by its id",
    'value' in viaGit &&
      viaGit.value.mode === 'git' &&
      viaGit.value.commit === HELLO,
    viaGit,
  );
  const viaFs = await checkout('w1-afs', values['artifact-fs'] as string);
  results.checkoutArtifactFs = viaFs;
  const readmeOnMount =
    'value' in viaFs
      ? await Bun.file(join(viaFs.value.directory, 'README'))
          .text()
          .catch((error) => String(error))
      : null;
  check(
    "6 the machine's checkout through ArtifactFS: mounted at the commit, files hydrate",
    'value' in viaFs &&
      viaFs.value.mode === 'artifactfs' &&
      viaFs.value.commit === HELLO &&
      readmeOnMount === 'Hello World!\n',
    { viaFs, readmeOnMount },
  );
  for (const daemon of daemons) daemon.kill();
  Bun.spawnSync(['fusermount3', '-u', join(machine, 'w1-afs')]);

  // ---- 7: an empty repository, discarded; deletion ---------------------------------------------
  const [seed, discarded, deleted, gone] = await probe(
    ['ensureMachineSeedTarget', 'p3', 'main'],
    ['discardEmptyProject', 'p3'],
    ['deleteRepository', 'workspace-w1'],
    ['deleteRepository', 'workspace-w1'],
  );
  results.discard = { seed, discarded, deleted, gone };
  check(
    '7 an empty project is discarded (its advertisement holds no ref); a repository deleted, then already gone',
    ok(seed) &&
      discarded?.ok === true &&
      deleted?.ok === true &&
      gone?.ok === false,
    results.discard,
  );
} catch (error) {
  failures.push(
    `drill aborted: ${error instanceof Error ? error.stack : String(error)}`,
  );
  log(`aborted: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  try {
    const route = await stopEnvironment(bucket.store, FLEET_NAME, D, 'main');
    await waitForGeneration(bucket.store, FLEET_NAME, route.generation, {
      timeoutMs: 30_000,
      intervalMs: 200,
    });
    if (target === undefined)
      for (let i = 0; i < 60 && ours().length > 0; i++) await Bun.sleep(1000);
  } catch (error) {
    log(`stopping the environment: ${String(error)}`);
  }
  fleet.stop();
  front?.stop(true);
  if (target === undefined)
    for (const line of ours())
      docker(['rm', '-f', line.split(' ')[0] as string]);
  const store = s3PackStore({
    endpoint: packs.endpoint,
    bucket: packs.bucket,
    region: packs.region,
    accessKeyId: packs.key,
    secretAccessKey: packs.secret,
  });
  // The run's packs: its own bucket's all, or, in a deployed fleet's packs
  // bucket, only its namespace's (`gitspace/`, the probe's).
  const leftovers: string[] = [];
  for await (const object of store.list(
    target === undefined ? '' : 'gitspace/',
  ))
    leftovers.push(object.key);
  for (const object of leftovers) await store.delete(object);
  if (target === undefined)
    await fetch(`${r2Api}/${packs.bucket}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${cfToken}` },
    });
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, JSON.stringify(results, null, 2));
  log(
    failures.length === 0
      ? 'gitspace artifacts drill: all checks passed'
      : `gitspace artifacts drill: ${failures.length} failed`,
  );
  process.exit(failures.length === 0 ? 0 : 1);
}
