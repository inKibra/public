// Browser Run on a local fleet of three nodes (docs/environments.md,
// "Browser"): the conformance probe (fixtures/browser/probe.ts) deployed as
// a Worker with a `browser` binding, its sessions' Chrome in containers on
// Linux Docker.
//
//   1. Conformance: every scenario of browser-conformance.ts, the same ones
//      real Cloudflare passes, against this fleet; and GitSpace's raw path
//      from inside a Durable Object's cell.
//   2. A session with no client stays on its node while the fleet balances;
//      Chrome killed mid-session: the client's socket ends, the session is
//      ChromiumCrashed, and a new session works.
//   3. The node holding a session is lost: the session ends as
//      ChromiumCrashed (its Chrome went with the node) once its cell runs
//      again elsewhere, and new sessions work on the nodes left.
//   4. Nothing of the drill's is left running.
//
// usage: bun drills/browser.ts [--dir DIR] [--out FILE] [--only conformance|faults] [--base PORT]
//
// Against a deployed fleet (`--target`: its stack's outputs, as
// deployments/01-inkibra-cell-aws/gitspace.ts reads them), the conformance
// part (1) runs through the fleet's public hostname for `browse/main`
// (its DNS record the fleet's own); the faults need the drill's own nodes.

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
import { fleetCellsPrefix } from '../cli/containers';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { bucketStore } from '../cli/store';
import { type Check, conformance, httpProbe } from './browser-conformance';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    /** Ports from here: runs of other drills on one machine keep apart. */
    base: { type: 'string', default: '21440' },
    dir: { type: 'string', default: '/tmp/inkibra-cell/browser' },
    out: { type: 'string', default: '/tmp/inkibra-cell/browser.json' },
    only: { type: 'string' },
    /** Keep the fleet up after the first launch, for a person to probe (Ctrl-C ends it). */
    keep: { type: 'boolean', default: false },
    target: { type: 'string' },
  },
});
/** A deployed fleet's outputs (`--target`). */
type Target = {
  fleetName: string;
  bucket: string;
  endpoint: string;
  region: string;
  releaserCredentials: string;
};
const target =
  values.target === undefined
    ? undefined
    : (JSON.parse(readFileSync(values.target, 'utf8')) as Target);
if (target !== undefined) values.only = 'conformance';
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = Number(values.base);
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1500)}`}`,
  );
  if (!ok) failures.push(what);
}
const docker = (args: string[]) =>
  Bun.spawnSync(['docker', ...args])
    .stdout.toString()
    .trim();
/** The drill's browser containers the engine runs now: node and cell scope. */
const browsers = () =>
  docker([
    'ps',
    '--filter',
    'label=celld.cell',
    '--format',
    '{{.ID}} {{.Label "celld.node"}} {{.Label "celld.cell"}}',
  ])
    .split('\n')
    .filter((line) => /^\S+ b[0-2] .*browser-session/.test(line))
    .map((line) => {
      const [id, node, cell] = line.split(' ') as [string, string, string];
      return { id, node, cell };
    });

const fixtures = join(ROOT, 'drills/fixtures/browser');
/** The fixture's bundle, with a warm pool of `warmPool` browsers. */
async function bundleWith(warmPool: number): Promise<string> {
  const built = await Bun.build({
    entrypoints: [join(fixtures, 'cell-worker.ts')],
    outdir: join(fleet.dir, `pool-${warmPool}`),
    target: 'bun',
    define: {
      __BROWSER_DOCKERFILE__: JSON.stringify(join(ROOT, 'browser/Dockerfile')),
      __WARM_POOL__: String(warmPool),
    },
    plugins: [
      {
        name: 'cloudflare-on-cell',
        setup: (build) =>
          void build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: join(ROOT, 'cloudflare/modules/workers.ts'),
          })),
      },
    ],
  });
  if (!built.success)
    throw new AggregateError(built.logs, 'bundling cell-worker.ts failed');
  return built.outputs[0]?.path as string;
}
const bundle = await bundleWith(0);
const warmBundle = await bundleWith(2);

const FLEET_NAME = target?.fleetName ?? FLEET;
const bucket =
  target === undefined
    ? await fleet.bucket('cell-browser', BASE)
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
const keyFile = join(fleet.dir, 'fleet.key');
if (target === undefined) {
  await initFleet(bucket.store, FLEET, 'example.dev');
  const key = generateFleetKey();
  await putFleetKey(bucket.store, FLEET, key.publicKey);
  mkdirSync(fleet.dir, { recursive: true });
  writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
}
// Docker Desktop's bridges are not this machine's: the nodes dial published
// ports (as drills/containers.ts does); on Linux's own Docker, the bridge.
const desktop = docker(['info', '--format', '{{.OperatingSystem}}']).includes(
  'Docker Desktop',
);
results.engine = desktop ? 'docker-desktop (published ports)' : 'bridge';
for (const [i, port] of target === undefined ? ports.entries() : [])
  await fleet.start({
    // (Named apart from other drills' n0..n2: a node collects the containers
    // labelled with its name that it does not know, on a shared engine.)
    name: `b${i}`,
    port,
    bucket: bucket as Awaited<ReturnType<typeof fleet.bucket>>,
    fleet: FLEET,
    appPort: port + 100,
    keyFile,
    env: desktop ? { CELLD_CONTAINER_PUBLISH: '1' } : {},
  });

let environmentId: string | undefined;
try {
  // On a deployed fleet, an earlier run's environment goes first.
  if (target !== undefined)
    await deleteEnvironment(bucket.store, FLEET_NAME, 'browse', 'main', {
      yes: true,
    }).catch(() => undefined);
  const made = await createEnvironment(
    bucket.store,
    FLEET_NAME,
    'browse',
    'main',
    {
      switches: { effects: 'on' },
    },
  );
  environmentId = made.route.id;
  await waitForGeneration(bucket.store, FLEET_NAME, made.generation, {
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const deployStarted = Date.now();
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: 'browse',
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
    await waitForNodes(bucket.store, 'browse', made.route.id, deployed.seq, {
      timeoutMs: 120_000,
    });
  results.deployMs = Date.now() - deployStarted;
  const host = made.route.hostnames[0] as string;
  const probeAt = (node: number) =>
    target === undefined
      ? httpProbe(`http://127.0.0.1:${(ports[node] as number) + 100}`, host)
      : httpProbe(`https://${host}`);
  const probe = probeAt(0);
  // The app answers once the environment has reached the node.
  for (let attempt = 0; ; attempt++) {
    const answer = await probe('limits').catch(() => undefined);
    if (answer?.status === 200) break;
    if (attempt > 120)
      throw new Error(`the app never answered: ${JSON.stringify(answer)}`);
    await Bun.sleep(500);
  }
  const first = Date.now();
  const warm = await probe('pptrLaunch');
  results.firstLaunch = { ms: Date.now() - first, ...warm.body };
  log(`first launch (cold image): ${Date.now() - first} ms`);
  if (values.keep) {
    log(
      `keeping the fleet: curl -H 'host: ${host}' http://127.0.0.1:${(ports[0] as number) + 100}/limits`,
    );
    await new Promise(() => {});
  }

  // ---- 1: conformance ----------------------------------------------------------------
  if (values.only !== 'faults') {
    const checks: Check[] = await conformance(
      probe,
      (each) => check(`1 ${each.scenario}`, each.ok, each.detail),
      { holder: true },
    );
    results.conformance = checks;
  }

  // ---- 2: Chrome killed mid-session --------------------------------------------------------
  if (values.only !== 'conformance') {
    // First: a session nobody is connected to stays put while the fleet
    // balances (a cell running a container is not handed to a peer).
    const resting = (
      (await probe('acquire', { q: 'keep_alive=120000' })).body as {
        body: { sessionId: string };
      }
    ).body.sessionId;
    const placed = browsers().find((each) => each.cell.endsWith(resting));
    await Bun.sleep(40_000);
    const stayed = browsers().find((each) => each.cell.endsWith(resting));
    const rested = await probe('upgrade', {
      path: `/v1/devtools/browser/${resting}`,
    });
    check(
      '2 a session with no client for 40 s keeps its Chrome on its node while the fleet balances',
      placed !== undefined &&
        stayed?.id === placed.id &&
        rested.body.accepted === true,
      { placed, stayed, rested: rested.body },
    );
    await probe('rpc', {
      method: 'closeSession',
      args: JSON.stringify([resting]),
    });

    const acquired = (await probe('acquire', { q: 'keep_alive=60000' }))
      .body as {
      body: { sessionId: string };
    };
    const victim = acquired.body.sessionId;
    const container = browsers().find((each) => each.cell.endsWith(victim));
    check(
      '2 the session runs its Chrome in a container of its own',
      container !== undefined,
      browsers(),
    );
    const watching = probe('idle', { id: victim, ms: '30000' });
    await Bun.sleep(1500);
    if (container !== undefined) docker(['kill', container.id]);
    const seen = (await watching).body as {
      closed?: { code: number };
      afterMs?: number;
    };
    let entry: { closeReason?: number; closeReasonText?: string } | undefined;
    for (
      let attempt = 0;
      attempt < 20 && entry?.closeReason === undefined;
      attempt++
    ) {
      const history = (
        (await probe('history')).body.body as {
          history: {
            sessionId: string;
            closeReason?: number;
            closeReasonText?: string;
          }[];
        }
      ).history;
      entry = history.find((each) => each.sessionId === victim);
      if (entry?.closeReason === undefined) await Bun.sleep(500);
    }
    check(
      "2 Chrome killed: the client's socket ends 1005 and the session is ChromiumCrashed (4)",
      seen.closed?.code === 1005 && entry?.closeReason === 4,
      { seen, entry },
    );
    const after = await probe('upgrade', {
      path: `/v1/devtools/browser/${victim}`,
    });
    check(
      '2 the crashed session refuses new clients: 410',
      (after.body.refused as { status?: number })?.status === 410,
      after.body,
    );
    const again = await probe('pptrLaunch');
    check(
      '2 a new session works',
      again.body.title === 'cell-conf',
      again.body,
    );

    // ---- 3: the node holding a session is lost -------------------------------------------
    const held = (await probe('acquire', { q: 'keep_alive=10000' })).body as {
      body: { sessionId: string };
    };
    const orphan = held.body.sessionId;
    const where = browsers().find((each) => each.cell.endsWith(orphan));
    check('3 the session runs on a node', where !== undefined, browsers());
    const index = Number(where?.node.slice(1) ?? '0');
    const survivor = (index + 1) % NODES;
    const lostAt = Date.now();
    fleet.nodes[index]?.child?.kill(9);
    log(`killed b${index}, which held ${orphan}`);
    // The client comes back for its browser (GitSpace reconnects): the
    // session's cell runs again on a node left, finds its Chrome gone with
    // the lost node and ends the session. (Unasked, the fleet's waker fires
    // its alarm, within its tick of 60 s once the lease lapses.)
    const survivorProbe = probeAt(survivor);
    let refused: { status?: number; body?: string } | undefined;
    for (let attempt = 0; attempt < 90; attempt++) {
      const answer = await survivorProbe('upgrade', {
        path: `/v1/devtools/browser/${orphan}`,
      }).catch(() => undefined);
      refused = answer?.body.refused as typeof refused;
      if (refused?.status === 410) break;
      await Bun.sleep(1000);
    }
    results.nodeLossRefusedMs = Date.now() - lostAt;
    let lost: { closeReason?: number; endTime?: number } | undefined;
    for (
      let attempt = 0;
      attempt < 30 && lost?.closeReason === undefined;
      attempt++
    ) {
      const answer = await survivorProbe('history').catch(() => undefined);
      const history = (
        answer?.body.body as {
          history?: {
            sessionId: string;
            closeReason?: number;
            endTime?: number;
          }[];
        }
      )?.history;
      lost = history?.find((each) => each.sessionId === orphan);
      if (lost?.closeReason === undefined) await Bun.sleep(1000);
    }
    check(
      '3 the lost node took the session: its client is refused 410 "Browser session is already closed", history ChromiumCrashed (4)',
      refused?.body === 'Browser session is already closed' &&
        lost?.closeReason === 4,
      { refused, lost, ms: results.nodeLossRefusedMs },
    );
    const elsewhere = await survivorProbe('pptrLaunch');
    check(
      '3 a new session works on the nodes left',
      elsewhere.body.title === 'cell-conf',
      elsewhere.body,
    );
    // The lost node's containers are its engine's to collect; this drill removes them.
    for (const each of browsers())
      if (each.node === `b${index}`) docker(['rm', '-f', each.id]);
  }

  // ---- 5: a warm pool ------------------------------------------------------------------------
  if (values.only !== 'conformance' && values.only !== 'faults') {
    const warmEnv = await createEnvironment(
      bucket.store,
      FLEET,
      'browse',
      'warm',
      {
        switches: { effects: 'on' },
      },
    );
    await waitForGeneration(bucket.store, FLEET, warmEnv.generation, {
      timeoutMs: 30_000,
      intervalMs: 100,
    });
    const warmDeployed = await deploy({
      store: bucket.store,
      bundle: warmBundle,
      app: warmBundle,
      deployment: 'browse',
      environment: warmEnv.route.id,
      name: 'warm',
      vars: {},
      images: { store: bucket.store },
    });
    if (warmDeployed.seq !== null)
      await waitForNodes(
        bucket.store,
        'browse',
        warmEnv.route.id,
        warmDeployed.seq,
        {
          timeoutMs: 120_000,
        },
      );
    const warm = httpProbe(
      `http://127.0.0.1:${(ports[1] as number) + 100}`,
      warmEnv.route.hostnames[0] as string,
    );
    for (let attempt = 0; ; attempt++) {
      const answer = await warm('limits').catch(() => undefined);
      if (answer?.status === 200) break;
      if (attempt > 120) throw new Error('the warm environment never answered');
      await Bun.sleep(500);
    }
    // The first acquisition starts its own browser, and the pool's two beside it.
    const coldAt = Date.now();
    const cold = await warm('pptrLaunch');
    const coldMs = Date.now() - coldAt;
    await Bun.sleep(8000);
    const pooled = browsers().filter((each) =>
      each.cell.includes('$warm-'),
    ).length;
    const warmAt = Date.now();
    const taken = await warm('acquire', { q: 'keep_alive=60000' });
    const warmMs = Date.now() - warmAt;
    const takenId = (taken.body.body as { sessionId?: string }).sessionId;
    const listed = (
      (await warm('sessions')).body.body as {
        sessions: { sessionId: string }[];
      }
    ).sessions.map((each) => each.sessionId);
    const connected = await warm('upgrade', {
      path: `/v1/devtools/browser/${takenId}`,
    });
    results.warmPool = { coldMs, warmMs, pooled };
    check(
      '5 a warm pool of 2: an acquisition takes a started browser (under 1.5 s; a cold start is ~3 s here), only claimed sessions are listed, and it works',
      cold.body.title === 'cell-conf' &&
        pooled === 2 &&
        warmMs < 1500 &&
        listed.length === 1 &&
        listed[0] === takenId &&
        connected.body.accepted === true,
      { coldMs, warmMs, pooled, listed, takenId, connected: connected.body },
    );
    await stopEnvironment(bucket.store, FLEET, 'browse', 'warm');
  }

  // ---- 4: nothing left running ------------------------------------------------------------------
  await stopEnvironment(bucket.store, FLEET_NAME, 'browse', 'main');
  let left = browsers();
  for (let attempt = 0; attempt < 60 && left.length > 0; attempt++) {
    await Bun.sleep(1000);
    left = browsers();
  }
  // (A deployed fleet's containers are on its nodes, not this engine.)
  if (target === undefined)
    check(
      "4 the environment stopped: none of the drill's browsers is left",
      left.length === 0,
      left,
    );
} catch (error) {
  failures.push(
    `drill: ${error instanceof Error ? error.stack : String(error)}`,
  );
  log(`FAIL ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  for (const each of browsers()) docker(['rm', '-f', each.id]);
  fleet.stop();
  results.failures = failures;
  results.environment = environmentId;
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  log(
    failures.length === 0
      ? 'browser drill: all checks pass'
      : `browser drill: ${failures.length} failed`,
  );
  process.exit(failures.length === 0 ? 0 : 1);
}
