// `bunx cell`: the deployment tooling (spikes 11-12).
//
//   cell deploy --deployment D --env E (--bundle FILE | --entry resources.ts) [--storage storage.ts | --storage-bundle FILE] [--wait] --store URL
//   cell migrations test (--storage storage.ts | --storage-bundle FILE) [--deployment D --env E --store URL]
//   cell migrations status --deployment D --env E --store URL
//   cell migrations pause | resume --deployment D --env E --store URL
//   cell migrations run [--type T] [--concurrency N] [--keep-awake] --nodes A,B,C [--cells-store URL] [--cells-prefix P] ...
//   cell migrations retire VERSION --type T [--force] --nodes A,B,C ...
//   cell rollback --restore --nodes A,B,C ...      (the cells the rolled-back release migrated go back to before it)
//   cell restore SCOPE ... [--checkpoint ID | --version V] --nodes A,B,C ...   (from a checkpoint, or the cell's recovery point)
//   cell recovery list | prune [--older-than-days N] ...
//   cell env set --recovery-points on|off ...
//   cell deploy ... --app FILE              (the release's app: its built `Bun.serve()` entry)
//   cell deploy --worker FILE ...           (a Worker's bundle: the deployment's cells and its app)
//   cell deploy ... --assets DIR [--assets-html-handling H] [--assets-not-found-handling N] [--assets-run-worker-first true|ROUTE ...]
//                                           (static assets, as Wrangler's `assets`: the nodes serve the directory's files)
//   cell deploy ... [--cells-store URL] [--cells-prefix P] [--platform linux/amd64]   (on a --fleet, images go under fleets/<fleet>/ unless --cells-prefix says otherwise)
//                                           (a release with containers: its images are built or pulled here, and saved where the nodes read them)
//   cell fleet init --fleet F --routing-domain DOMAIN --key-out FILE --store URL
//   cell fleet init --fleet F --routing-domain DOMAIN --key-file FILE --store URL   (the operator's key; again: changes nothing)
//   cell capabilities set --file FILE [--secrets FILE] --fleet F --store URL   (what the fleet's nodes provide bindings, with credentials only they hold: AI, mail)
//   cell capabilities show --fleet F --store URL
//   cell secrets set NAME=VALUE|NAME ... --deployment D --fleet F --env E --store URL   (NAME alone: from this process's environment)
//   cell services bind DEPLOYMENT --to ENVIRONMENT | unbind DEPLOYMENT | list   --deployment D --fleet F --env E --store URL
//   cell secrets copy NAME ... --from ENV [--from-deployment D2] [--as NAME] --deployment D --fleet F --env E --store URL
//   cell secrets remove NAME ... | cell secrets list  --deployment D [--fleet F] --env E --store URL
//   cell env create NAME --deployment D --fleet F [--id ID] [--fork ENV@CHECKPOINT] [--protected] [--effects on] --store URL
//   cell env stop|start NAME --deployment D --fleet F --store URL
//   cell env delete NAME --deployment D --fleet F --yes [--force] --store URL
//   cell env restore ID --deployment D --fleet F --store URL
//   cell env purge ID --deployment D --fleet F --yes [--force] [--cells-store URL] --store URL
//   cell env list --fleet F --store URL
//   cell env domain add|remove NAME HOSTNAME --deployment D --fleet F --store URL
//   cell d1 execute DATABASE (--command SQL | --file FILE) --nodes A,B --deployment D [--fleet F] --env E --store URL
//   cell d1 migrations apply DATABASE --dir DIR [--table NAME] --nodes A,B ...   (the .sql files not yet applied, in name order)
//   cell d1 migrations list DATABASE [--table NAME] --nodes A,B ...
//   cell queue info|pause|resume|purge|peek|redrive QUEUE [--limit N] --nodes A,B --deployment D [--fleet F] --env E --store URL
//   cell workflow list NAME [--limit N] | status|pause|resume|restart|terminate NAME ID --nodes A,B ...
//   cell workflow trigger NAME [--id ID] [--params JSON] | send-event NAME ID --type TYPE [--payload JSON] --nodes A,B ...
//   cell kv list NAMESPACE [--prefix P] [--limit N] | get NAMESPACE KEY | put NAMESPACE KEY (VALUE | --file FILE) | delete NAMESPACE KEY --nodes A,B ...
//   cell cron list | trigger [EXPRESSION] --nodes A,B ...
//   cell inspect SCOPE --nodes A,B,C   (one cell as every node and the bucket see it: where it runs, what holds it up, what the store has)
//   cell stop SCOPE --reason WHY [--for 2h] [--nodes A,B,C] ...   (the cell does not run, on any node, until `cell start SCOPE`; callers get CELL_STOPPED and the reason)
//   cell copy SCOPE --to-env E [--start] --nodes A,B,C --fleet F ...   (the same class and key in another environment of the deployment; lands stopped unless --start)
//   cell move SCOPE --to-env E [--start] --nodes A,B,C --fleet F ...   (stops the source, copies it, retires the source)
//   cell retire SCOPE --reason WHY --yes --nodes A,B,C ...   (the cell drops its alarms and does not run again; callers get CELL_RETIRED; its data is kept)
//   cell unretire SCOPE ...   |   cell purge SCOPE --yes --nodes A,B,C [--cells-store URL] ...   (removes a retired cell's data; its id stays taken)   |   cell reuse SCOPE --yes ...   (a purged cell's id starts a new, empty cell)
//   cell evict SCOPE ... --nodes A,B,C --store URL   (puts a cell to sleep now, on the node that runs it; its next call wakes it; recorded in its environment's ledger)
//   --dry-run on stop, start, retire, unretire, purge, reuse, copy, move, evict and rebalance: checked and said, not done
//   cell rebalance pause --reason WHY | resume | status --fleet F --store URL   (no node of the fleet moves cells to even out load while it is paused; kept in the routing table, so it holds across restarts)
//   cell tail --nodes A,B [--since 1m] [--for SECONDS] [--grep TEXT] ...   (what the environment's code prints, as it prints it)
//   cell logs [--since 15m] [--grep TEXT] [--limit N] ...                  (what the nodes wrote to the store)
//   cell cells list --type TYPE | cell queue list | cell d1 list | cell kv namespaces   [--cells-store URL] [--cells-prefix P] ...
//                                           (which cells of a kind the environment has, from the fleet's bucket)
//   cell wrangler deploy --fleet F --env E --profile FILE [--profile-secrets FILE] [--dir DIR] [--platform P]
//       [--cells-store URL] [--cells-prefix P] --store URL
//                                           (a built Wrangler project, as `wrangler deploy` runs in its directory: its
//                                           script is a deployment and `--env` its environment; wrangler-project.ts)
//   cell bridge init --fleet-url URL --out DIR [--name WORKER] [--queue QUEUE] [--as SECRET_NAME] --deployment D --fleet F --env E --store URL
//                                           (the Cloudflare bridge for mail and queues: makes and seals its secret, writes what `wrangler deploy` needs)
//   cell bridge ses init --fleet-url URL --out DIR [--bucket B] [--as SECRET_NAME] --deployment D --fleet F --env E --store URL
//                                           (the AWS SES inbound bridge: seals its secret, bundles `cloudflare/bridge/ses.ts` to `ses-bridge.zip`)
//   cell bridge ses deploy --function NAME --fleet-url URL --bucket B [--region R] [--raw-prefix P] [--secret-file F] [--as SECRET_NAME] [--deployment D --fleet F --env E --store URL]
//                                           (bundles `cloudflare/bridge/ses.ts` and updates the AWS Lambda code + env directly)
//
// With `--fleet`, `--env` is an environment's name on that fleet
// (docs/environments.md); without it, the environment's records are under
// the name itself.
//   cell rollback --deployment D --env E [--from RELEASE] [--reason TEXT] [--wait] --store URL
//   cell dev push (--worker-entry FILE | --entry FILE | --worker FILE | --bundle FILE [--app FILE]) [--assets DIR ...] [--watch] [--nudge-url URL]
//       --deployment D --fleet F --env E --store URL
//                                           (a release of an unprotected environment, live in about a second: `dev.ts`;
//                                           --watch pushes again once the files it was built from are quiet for 300 ms)
//   cell dev debug --deployment D --fleet F --env E --store URL [--for 2h] [--port 6499]
//                                           (a debugging session: the environment's processes run with Bun's inspector,
//                                           each on a local port for VS Code or debug.bun.sh; Ctrl-C ends it)
//   cell status --deployment D --env E --store URL
//   cell log --deployment D --env E [--last N] --store URL                    the environment's ledger
//   cell export SCOPE --nodes HOST:PORT,... --out FILE
//   cell checkpoint create --deployment D --env E --nodes HOST:PORT,... [--cells-store URL] --store URL
//   cell checkpoint list --deployment D --store URL
//   cell backup --deployment D --checkpoint ID --to URL --store URL
//   cell import --deployment D --checkpoint ID --env DEV [--from URL] [--effects-allow HOST,...] --store URL
//   cell env set --deployment D --env E [--paused true|false] [--effects on|off] [--effects-allow HOST,...] --store URL
//   cell flags set NAME --deployment D --env E [--rollout N] [--target ID ...] [--kill | --unkill] --store URL
//   cell settings set NAME --deployment D --env E [--rollout N] key=value ... --store URL
//   cell namespace set NS --deployment D --env E limits.NAME=N ... --store URL
//   cell live rollback --deployment D --env E [--to N] --store URL
//
// `--store` is `file:///dir`, `gs://bucket` (Cloud Storage; spike 13) or `s3://bucket` (with `--endpoint` and the
// AWS_* credentials). A deploy takes its deploy-time variables from this
// process's environment: run it under `scripts/env-run.sh <env> --`, which
// renders the environment's `envs/` files (sops-decrypted).

import type { AssetOptions } from './assets';
import { initBridge } from './bridge';
import { deploySesBridge, initSesBridge } from './ses-bridge';
import { copyCell, moveCell } from './copy';
import { evict, inspect } from './inspect';
import { duration, shown, storedLogs, tail } from './logs';
import { d1Applied, d1Execute, d1Migrate, d1Scope } from './d1';
import {
  cellKeys,
  cronList,
  cronTrigger,
  kvDelete,
  kvGet,
  kvList,
  kvPut,
  type Target,
  WORKFLOW_OPERATIONS,
  type WorkflowOperation,
  workflowList,
  workflowOperate,
  workflowSendEvent,
  workflowTrigger,
} from './operate';
import {
  QUEUE_OPERATIONS,
  type QueueOperation,
  queueOperate,
  queueScope,
} from './queues';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setCapabilities, showCapabilities } from './capabilities';
import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  backupCheckpoint,
  createCheckpoint,
  exportCell,
  importCheckpoint,
  listCheckpoints,
} from './checkpoint';
import {
  rollbackLive,
  setEnvironment,
  reuseCell,
  startCell,
  stopCell,
  unretireCell,
  setFlag,
  setNamespaceLimits,
  setSetting,
} from './live';
import { purge, retire, settled } from './retire';
import {
  addDomain,
  bindService,
  unbindService,
  createEnvironment,
  deleteEnvironment,
  purgeEnvironment,
  rebalanceStatus,
  removeDomain,
  ensureFleet,
  initFleet,
  readRoutes,
  resolveEnvironment,
  setRebalance,
  restoreEnvironment,
  startEnvironment,
  stopEnvironment,
  waitForGeneration,
} from './environments';
import { append, current, entries } from './ledger';
import type { CheckpointManifest } from './checkpoint';
import { keys, readJson } from './store';
import {
  listRecoveryPoints,
  pauseMigrations,
  pointsOfRollback,
  pruneRecoveryPoints,
  restoreCells,
  resumeMigrations,
  retireVersion,
  runMigrations,
} from './migrations';
import {
  copySecrets,
  fleetPublicKey,
  generateFleetKey,
  readFleetKey,
  listSecrets,
  putFleetKey,
  removeSecrets,
  setSecrets,
} from './secrets';
import {
  deploy,
  rollback,
  status,
  storageStatus,
  waitForNodes,
} from './release';
import { devDebug, devPush, type DevPushOptions } from './dev';
import { inspectIsolated } from './storage';
import { fleetCellsPrefix } from './containers';
import { deployWranglerProject } from './wrangler-project';
import { gcsStore } from './gcs';
import { bucketStore, directoryStore, type Store } from './store';

function storeFrom(
  url: string | undefined,
  endpoint: string | undefined,
): Store {
  if (url === undefined)
    throw new Error('--store is required (file:///dir or s3://bucket)');
  if (url.startsWith('file://'))
    return directoryStore(url.slice('file://'.length));
  if (url.startsWith('gs://')) return gcsStore(url.slice('gs://'.length));
  if (url.startsWith('s3://')) {
    if (endpoint === undefined)
      throw new Error('--endpoint is required for s3://');
    return bucketStore({
      endpoint,
      bucket: url.slice('s3://'.length),
      region: process.env.AWS_REGION ?? 'us-east-1',
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
    });
  }
  throw new Error(`--store ${url}: file:// or s3://`);
}

/** `key=value` tokens; a value that reads as JSON (a number, true, a list) is that value. */
function assignments(tokens: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const token of tokens) {
    const at = token.indexOf('=');
    if (at <= 0) throw new Error(`${token}: expected key=value`);
    out[token.slice(0, at)] = token.slice(at + 1);
  }
  return out;
}
function typedFields(raw: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, text] of Object.entries(raw)) {
    // The setting's validator checks the result against the code's schema.
    try {
      out[key] = JSON.parse(text);
    } catch {
      out[key] = text;
    }
  }
  return out;
}

/** `bun build` of one entry, for Bun, into a temporary file. */
/** `--assets` and its flags, as the deploy takes them. */
function assetOptions(flags: {
  directory: string;
  html: string | undefined;
  notFound: string | undefined;
  workerFirst: string[] | undefined;
}): AssetOptions {
  const HTML = [
    'auto-trailing-slash',
    'force-trailing-slash',
    'drop-trailing-slash',
    'none',
  ] as const;
  const NOT_FOUND = ['none', 'single-page-application', '404-page'] as const;
  const html = HTML.find((mode) => mode === flags.html);
  const notFound = NOT_FOUND.find((mode) => mode === flags.notFound);
  if (flags.html !== undefined && html === undefined)
    throw new Error(`--assets-html-handling is one of ${HTML.join(', ')}`);
  if (flags.notFound !== undefined && notFound === undefined)
    throw new Error(
      `--assets-not-found-handling is one of ${NOT_FOUND.join(', ')}`,
    );
  const first = flags.workerFirst ?? [];
  const always =
    first.length === 1 && (first[0] === 'true' || first[0] === 'false');
  return {
    directory: flags.directory,
    ...(html === undefined ? {} : { htmlHandling: html }),
    ...(notFound === undefined ? {} : { notFoundHandling: notFound }),
    ...(first.length === 0
      ? {}
      : { runWorkerFirst: always ? first[0] === 'true' : first }),
  };
}

function build(entry: string, name: string): string {
  const out = join(mkdtempSync(join(tmpdir(), 'cell-deploy-')), name);
  const built = Bun.spawnSync([
    'bun',
    'build',
    entry,
    '--target',
    'bun',
    '--outfile',
    out,
  ]);
  if (built.exitCode !== 0)
    throw new Error(`bun build ${entry}: ${built.stderr.toString()}`);
  return out;
}

export async function main(argv: string[]): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      deployment: { type: 'string' },
      env: { type: 'string' },
      store: { type: 'string' },
      endpoint: { type: 'string' },
      bundle: { type: 'string' },
      entry: { type: 'string' },
      rollout: { type: 'string' },
      target: { type: 'string', multiple: true },
      kill: { type: 'boolean' },
      unkill: { type: 'boolean' },
      to: { type: 'string' },
      'to-env': { type: 'string' },
      start: { type: 'boolean' },
      reason: { type: 'string' },
      wait: { type: 'boolean' },
      storage: { type: 'string' },
      fleet: { type: 'string' },
      app: { type: 'string' },
      worker: { type: 'string' },
      assets: { type: 'string' },
      'assets-html-handling': { type: 'string' },
      'assets-not-found-handling': { type: 'string' },
      'assets-run-worker-first': { type: 'string', multiple: true },
      'routing-domain': { type: 'string' },
      'key-out': { type: 'string' },
      'key-file': { type: 'string' },
      'from-deployment': { type: 'string' },
      as: { type: 'string' },
      id: { type: 'string' },
      fork: { type: 'string' },
      protected: { type: 'boolean' },
      yes: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      force: { type: 'boolean' },
      'storage-bundle': { type: 'string' },
      last: { type: 'string' },
      nodes: { type: 'string' },
      out: { type: 'string' },
      checkpoint: { type: 'string' },
      'cells-store': { type: 'string' },
      from: { type: 'string' },
      paused: { type: 'string' },
      effects: { type: 'string' },
      'effects-allow': { type: 'string' },
      'cells-prefix': { type: 'string' },
      'recovery-points': { type: 'string' },
      type: { type: 'string' },
      concurrency: { type: 'string' },
      'keep-awake': { type: 'boolean' },
      restore: { type: 'boolean' },
      version: { type: 'string' },
      'older-than-days': { type: 'string' },
      'fleet-url': { type: 'string' },
      platform: { type: 'string' },
      profile: { type: 'string' },
      'profile-secrets': { type: 'string' },
      secrets: { type: 'string' },
      command: { type: 'string' },
      file: { type: 'string' },
      dir: { type: 'string' },
      table: { type: 'string' },
      limit: { type: 'string' },
      prefix: { type: 'string' },
      since: { type: 'string' },
      for: { type: 'string' },
      grep: { type: 'string' },
      params: { type: 'string' },
      payload: { type: 'string' },
      name: { type: 'string' },
      queue: { type: 'string' },
      'worker-entry': { type: 'string' },
      watch: { type: 'boolean' },
      'nudge-url': { type: 'string' },
      port: { type: 'string' },
      function: { type: 'string' },
      bucket: { type: 'string' },
      region: { type: 'string' },
      'raw-prefix': { type: 'string' },
      'secret-file': { type: 'string' },
      'forward-from': { type: 'string' },
    },
  });
  const [command, sub, name, ...rest] = positionals;
  const nodes = values.nodes?.split(',').filter((n) => n !== '') ?? [];
  // `--dry-run` (the per-cell commands and `rebalance`): checked, said, not done.
  const dry = values['dry-run'] === true ? { dryRun: true } : {};
  if (command === 'inspect') {
    if (sub === undefined || nodes.length === 0)
      throw new Error('inspect SCOPE --nodes A,B,C');
    return inspect(nodes, sub);
  }
  if (command === 'export' && sub !== undefined) {
    if (values.out === undefined || nodes.length === 0)
      throw new Error('export: --nodes and --out');
    const exported = await exportCell(nodes, sub);
    if (exported === null) throw new Error(`no node knows ${sub}`);
    writeFileSync(values.out, exported.bytes);
    return {
      scope: sub,
      out: values.out,
      bytes: exported.bytes.length,
      source: exported.source,
      epoch: exported.epoch,
      node: exported.node,
    };
  }
  const d = values.deployment;
  // The storage module: a source file to build, or a built one.
  const storageArtifact =
    values['storage-bundle'] ??
    (values.storage === undefined
      ? undefined
      : build(values.storage, 'storage.js'));
  if (
    command === 'migrations' &&
    sub === 'test' &&
    (d === undefined || values.env === undefined || values.store === undefined)
  ) {
    // Without an environment: the module against itself.
    if (storageArtifact === undefined)
      throw new Error('migrations test: --storage or --storage-bundle');
    return inspectIsolated(storageArtifact);
  }
  if (command === 'bridge' && sub === 'ses' && name === 'deploy') {
    if (
      values.function === undefined ||
      values['fleet-url'] === undefined ||
      values.bucket === undefined
    )
      throw new Error(
        'bridge ses deploy: --function, --fleet-url and --bucket are required',
      );
    const bridgeSecret =
      values['secret-file'] !== undefined
        ? readFileSync(values['secret-file'], 'utf8').trim()
        : process.env.BRIDGE_SECRET;
    // With an environment, the secret is sealed into it too.
    let seal: Parameters<typeof deploySesBridge>[0]['seal'];
    if (values.env !== undefined) {
      if (d === undefined || values.fleet === undefined)
        throw new Error(
          'bridge ses deploy: --env (to seal the secret into) needs --deployment, --fleet and --store',
        );
      const store = storeFrom(values.store, values.endpoint);
      seal = {
        store,
        fleet: values.fleet,
        deployment: d,
        environment: (
          await resolveEnvironment(store, values.fleet, d, values.env)
        ).id,
        ...(values.as === undefined ? {} : { secretName: values.as }),
      };
    }
    return deploySesBridge({
      functionName: values.function,
      region: values.region ?? process.env.AWS_REGION ?? 'us-west-2',
      fleetUrl: values['fleet-url'],
      bucket: values.bucket,
      ...(values['raw-prefix'] === undefined
        ? {}
        : { rawPrefix: values['raw-prefix'] }),
      ...(bridgeSecret ? { bridgeSecret } : {}),
      ...(values['forward-from'] === undefined
        ? {}
        : { forwardFrom: values['forward-from'] }),
      ...(seal === undefined ? {} : { seal }),
    });
  }
  const store = storeFrom(values.store, values.endpoint);
  const allow = values['effects-allow']?.split(',').filter((h) => h !== '');
  if (d !== undefined && command === 'checkpoint' && sub === 'list')
    return listCheckpoints(store, d);
  if (d !== undefined && command === 'backup') {
    if (values.checkpoint === undefined || values.to === undefined)
      throw new Error('backup: --checkpoint and --to');
    return backupCheckpoint(
      store,
      storeFrom(values.to, values.endpoint),
      d,
      values.checkpoint,
    );
  }
  const fleet = values.fleet;
  if (command === 'wrangler') {
    if (sub !== 'deploy')
      throw new Error(
        `wrangler ${sub ?? ''}: Cell runs \`wrangler deploy\` only`,
      );
    if (
      fleet === undefined ||
      values.env === undefined ||
      values.profile === undefined
    )
      throw new Error(
        "wrangler deploy: --fleet, --env and --profile (the fleet's upload profile)",
      );
    const deployed = await deployWranglerProject({
      dir: values.dir ?? process.cwd(),
      store,
      fleet,
      env: values.env,
      profile: JSON.parse(readFileSync(values.profile, 'utf8')),
      ...(values['profile-secrets'] === undefined
        ? {}
        : {
            profileSecrets: JSON.parse(
              readFileSync(values['profile-secrets'], 'utf8'),
            ),
          }),
      // Where the fleet's nodes read images, as `deploy` takes it (`--cells-prefix ''`: nodes at the bucket's root).
      images: {
        store:
          values['cells-store'] === undefined
            ? store
            : storeFrom(values['cells-store'], values.endpoint),
        prefix: values['cells-prefix'] ?? fleetCellsPrefix(fleet),
        platform: values.platform ?? 'linux/amd64',
      },
      log: (line) => console.error(line),
    });
    return deployed;
  }
  if (
    command === 'fleet' &&
    sub === 'init' &&
    fleet !== undefined &&
    values['routing-domain'] !== undefined &&
    values['key-file'] !== undefined
  ) {
    const publicKey = fleetPublicKey(readFileSync(values['key-file'], 'utf8'));
    const done = await ensureFleet(
      store,
      fleet,
      values['routing-domain'],
      publicKey,
      await readFleetKey(store, fleet),
    );
    if (done.key === 'put') await putFleetKey(store, fleet, publicKey);
    return {
      fleet,
      routingDomain: values['routing-domain'],
      publicKey,
      ...done,
    };
  }
  if (command === 'capabilities' && fleet !== undefined) {
    if (sub === 'show') return showCapabilities(store, fleet);
    if (sub === 'set' && values.file !== undefined)
      return setCapabilities(
        store,
        fleet,
        JSON.parse(readFileSync(values.file, 'utf8')),
        values.secrets === undefined
          ? {}
          : JSON.parse(readFileSync(values.secrets, 'utf8')),
      );
  }
  if (command === 'capabilities')
    throw new Error(
      'capabilities set --file FILE [--secrets FILE] | capabilities show   --fleet F --store URL',
    );
  if (command === 'fleet' && sub === 'init') {
    if (
      fleet === undefined ||
      values['routing-domain'] === undefined ||
      values['key-out'] === undefined
    )
      throw new Error(
        'fleet init: --fleet, --routing-domain and --key-out FILE (or --key-file FILE)',
      );
    // The fleet's key pair: the public key in the bucket, the private key in
    // a file for the operator to give the nodes (INKIBRA_CELL_FLEET_KEY_FILE).
    // The file first (never over an existing one): a fleet whose private
    // key was not kept could never open a secret.
    const key = generateFleetKey();
    writeFileSync(values['key-out'], `${key.privateKey}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    try {
      const routes = await initFleet(store, fleet, values['routing-domain']);
      await putFleetKey(store, fleet, key.publicKey);
      return {
        ...routes,
        publicKey: key.publicKey,
        privateKeyFile: values['key-out'],
      };
    } catch (error) {
      rmSync(values['key-out'], { force: true });
      throw error;
    }
  }
  if (command === 'env' && sub !== 'set') {
    if (fleet === undefined) throw new Error(`env ${sub ?? ''}: --fleet`);
    if (sub === 'list') return (await readRoutes(store, fleet))?.routes ?? null;
    if (d === undefined || name === undefined)
      throw new Error(`env ${sub ?? ''}: a name and --deployment`);
    // Every node holds the change before the command answers.
    const settled = async (change: { route: unknown; generation: number }) => ({
      ...change,
      nodes: await waitForGeneration(store, fleet, change.generation),
    });
    if (sub === 'domain') {
      const [environment, hostname] = rest;
      if (
        (name !== 'add' && name !== 'remove') ||
        environment === undefined ||
        hostname === undefined
      )
        throw new Error('env domain add|remove NAME HOSTNAME');
      return settled(
        await (name === 'add' ? addDomain : removeDomain)(
          store,
          fleet,
          d,
          environment,
          hostname,
        ),
      );
    }
    if (sub === 'create') {
      const [forkName, checkpoint] = values.fork?.split('@') ?? [];
      const fork =
        forkName === undefined || checkpoint === undefined
          ? undefined
          : {
              environment: (await resolveEnvironment(store, fleet, d, forkName))
                .id,
              checkpoint,
            };
      if (values.fork !== undefined && fork === undefined)
        throw new Error('--fork ENVIRONMENT@CHECKPOINT');
      return settled(
        await createEnvironment(store, fleet, d, name, {
          ...(values.id === undefined ? {} : { id: values.id }),
          ...(fork === undefined ? {} : { fork }),
          ...(values.protected === true ? { protected: true } : {}),
          ...(values.effects === 'on'
            ? { switches: { effects: 'on' as const } }
            : {}),
        }),
      );
    }
    if (sub === 'stop')
      return settled(await stopEnvironment(store, fleet, d, name));
    if (sub === 'start')
      return settled(await startEnvironment(store, fleet, d, name));
    if (sub === 'delete')
      return settled(
        await deleteEnvironment(store, fleet, d, name, {
          ...(values.yes === true ? { yes: true } : {}),
          ...(values.force === true ? { force: true } : {}),
        }),
      );
    if (sub === 'restore')
      return settled(await restoreEnvironment(store, fleet, d, name));
    if (sub === 'purge') {
      if (values.yes !== true)
        throw new Error(`purging ${name} removes its data for good: --yes`);
      return purgeEnvironment(
        store,
        values['cells-store'] === undefined
          ? store
          : storeFrom(values['cells-store'], values.endpoint),
        fleet,
        d,
        name,
        values.force === true ? { force: true } : {},
      );
    }
    throw new Error(`unknown command: ${positionals.join(' ')}`);
  }
  if (command === 'rebalance') {
    // The fleet's balancing switch, in its routing table (`setRebalance`).
    if (
      (sub !== 'pause' && sub !== 'resume' && sub !== 'status') ||
      fleet === undefined
    )
      throw new Error(
        'rebalance pause --reason WHY | resume | status --fleet F --store URL',
      );
    if (sub === 'status') return rebalanceStatus(store, fleet);
    return setRebalance(
      store,
      fleet,
      {
        paused: sub === 'pause',
        ...(values.reason === undefined ? {} : { reason: values.reason }),
      },
      dry,
    );
  }
  if (command === 'evict') {
    const scopes = [sub, name, ...rest].filter(
      (item): item is string => item !== undefined,
    );
    if (scopes.length === 0 || nodes.length === 0)
      throw new Error('evict SCOPE ... --nodes A,B,C --store URL');
    const evicted = [];
    for (const scope of scopes) {
      const outcome = await evict(nodes, scope, dry);
      // What was asked of a node is one entry in the cell's environment's
      // ledger (the scope names it: `class:deployment$environment$key`;
      // off a fleet, `--deployment` and `--env`). Nothing of the
      // environment's state changes.
      const named = /^[^:]+:([^$]+)\$([^$]+)\$/.exec(scope);
      const of = {
        d: named?.[1] ?? values.deployment,
        env: named?.[2] ?? values.env,
      };
      let recorded = false;
      if (
        dry.dryRun !== true &&
        outcome.outcome !== 'not running' &&
        of.d !== undefined &&
        of.env !== undefined
      )
        recorded =
          (await append(store, of.d, of.env, (now) =>
            now.seq === 0
              ? null
              : {
                  transition: {
                    kind: 'operator',
                    action: 'evict',
                    scope,
                    outcome: outcome.outcome,
                    ...(outcome.ran === undefined
                      ? {}
                      : { node: outcome.ran.node }),
                    ...(outcome.reason === undefined
                      ? {}
                      : { reason: outcome.reason }),
                  },
                  state: now.state,
                },
          )) !== null;
      evicted.push({
        ...outcome,
        ...(dry.dryRun === true ? {} : { recorded }),
      });
    }
    return evicted;
  }
  if (command === 'dev' && sub === 'debug') {
    if (d === undefined || values.env === undefined || fleet === undefined)
      throw new Error('dev debug: --deployment, --fleet and --env');
    const length = /^(\d+)(s|m|h)$/.exec(values.for ?? '2h');
    if (length === null) throw new Error('dev debug: --for is like 90m or 2h');
    const unit =
      length[2] === 'h' ? 3_600_000 : length[2] === 'm' ? 60_000 : 1_000;
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    return devDebug({
      store,
      fleet,
      deployment: d,
      environment: values.env,
      forMs: Number(length[1]) * unit,
      ...(values.port === undefined ? {} : { port: Number(values.port) }),
      ...(values['nudge-url'] === undefined
        ? {}
        : { baseUrl: values['nudge-url'] }),
      signal: stop.signal,
      report: (targets) => {
        console.log(
          targets.length === 0
            ? 'waiting for the processes to start with the inspector (send the environment a request)'
            : targets
                .map((t) => `  ${t.kind.padEnd(7)} (${t.node})  ${t.url}`)
                .join('\n'),
        );
      },
    });
  }
  if (command === 'dev' && sub === 'push') {
    if (d === undefined || values.env === undefined || fleet === undefined)
      throw new Error('dev push: --deployment, --fleet and --env');
    const entry = values['worker-entry'] ?? values.entry;
    const bundle = values.worker ?? values.bundle;
    const app = values.app ?? values.worker;
    const source: DevPushOptions['source'] | null =
      entry !== undefined && bundle === undefined
        ? { kind: 'entry', entry, worker: values['worker-entry'] !== undefined }
        : bundle !== undefined && entry === undefined
          ? { kind: 'built', bundle, ...(app === undefined ? {} : { app }) }
          : null;
    if (source === null)
      throw new Error(
        'dev push: one of --worker-entry, --entry, --worker or --bundle',
      );
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    return devPush({
      store,
      fleet,
      deployment: d,
      environment: values.env,
      source,
      vars: process.env,
      ...(values['nudge-url'] === undefined
        ? {}
        : { nudgeUrl: values['nudge-url'] }),
      ...(values.assets === undefined
        ? {}
        : {
            assets: assetOptions({
              directory: values.assets,
              html: values['assets-html-handling'],
              notFound: values['assets-not-found-handling'],
              workerFirst: values['assets-run-worker-first'],
            }),
          }),
      ...(values.watch === true
        ? {
            watch: true,
            signal: stop.signal,
            report: (push) => console.log(JSON.stringify(push)),
          }
        : {}),
    });
  }
  if (d === undefined || values.env === undefined)
    throw new Error('--deployment and --env are required');
  // On a fleet, `--env` names an environment; its records are under its id.
  const env =
    fleet === undefined
      ? values.env
      : (await resolveEnvironment(store, fleet, d, values.env)).id;
  if (command === 'checkpoint' && sub === 'create')
    return createCheckpoint({
      store,
      cells:
        values['cells-store'] === undefined
          ? store
          : storeFrom(values['cells-store'], values.endpoint),
      deployment: d,
      environment: env,
      nodes,
      ...(fleet === undefined ? {} : { keyPrefix: `${d}$${env}$` }),
    });
  if (command === 'import') {
    if (values.checkpoint === undefined)
      throw new Error('import: --checkpoint');
    return importCheckpoint({
      from:
        values.from === undefined
          ? store
          : storeFrom(values.from, values.endpoint),
      to: store,
      deployment: d,
      checkpoint: values.checkpoint,
      environment: env,
      ...(allow === undefined ? {} : { effectsAllow: allow }),
    });
  }
  if (command === 'copy' || command === 'move') {
    // One cell to another environment of this deployment (`cli/copy.ts`).
    if (
      sub === undefined ||
      values['to-env'] === undefined ||
      nodes.length === 0 ||
      fleet === undefined
    )
      throw new Error(
        `${command} SCOPE --to-env ENVIRONMENT [--start] --nodes A,B,C --fleet F`,
      );
    const options = {
      store,
      deployment: d,
      from: env,
      to: (await resolveEnvironment(store, fleet, d, values['to-env'])).id,
      toName: values['to-env'],
      nodes,
      scope: sub,
      start: values.start === true,
      ...dry,
    };
    return command === 'copy' ? copyCell(options) : moveCell(options);
  }
  if (
    command === 'retire' ||
    command === 'unretire' ||
    command === 'purge' ||
    command === 'reuse'
  ) {
    // One cell that is not expected back (`cli/retire.ts`).
    if (sub === undefined)
      throw new Error(
        `${command} SCOPE${command === 'retire' ? ' --reason WHY' : ''}${command === 'unretire' ? '' : ' --yes'} [--nodes A,B,C]`,
      );
    if (command === 'unretire') {
      const config = await unretireCell(store, d, env, sub, dry);
      if (dry.dryRun === true)
        return {
          scope: sub,
          dryRun: true,
          would:
            'remove the retirement: the cell runs again at its next call, without the alarms it dropped',
        };
      return {
        scope: sub,
        unretired: true,
        configVersion: config.version,
        ...(nodes.length === 0
          ? {}
          : {
              confirmedOnNodes: await settled(
                nodes,
                sub,
                (view) => view.retired === null,
              ),
            }),
      };
    }
    if (values.yes !== true && dry.dryRun !== true)
      throw new Error(
        command === 'retire'
          ? `retiring ${sub} stops it for good and drops its alarms: --yes`
          : command === 'purge'
            ? `purging ${sub} removes its data for good: --yes`
            : `reusing ${sub} gives its id to a new, empty cell: --yes`,
      );
    if (command === 'reuse') {
      const config = await reuseCell(store, d, env, sub, dry);
      if (dry.dryRun === true)
        return {
          scope: sub,
          dryRun: true,
          would:
            'remove the purged retirement: the next call to the id starts a new, empty cell',
        };
      return {
        scope: sub,
        reusable: true,
        configVersion: config.version,
        ...(nodes.length === 0
          ? {}
          : {
              confirmedOnNodes: await settled(
                nodes,
                sub,
                (view) => view.retired === null,
              ),
            }),
      };
    }
    if (nodes.length === 0)
      throw new Error(
        `${command}: --nodes A,B,C (every node of the fleet: each must hold the retirement)`,
      );
    if (command === 'retire')
      return retire(store, d, env, nodes, sub, values.reason ?? '', dry);
    return purge(
      store,
      values['cells-store'] === undefined
        ? store
        : storeFrom(values['cells-store'], values.endpoint),
      d,
      env,
      nodes,
      sub,
      {
        ...dry,
        ...(values['cells-prefix'] === undefined
          ? {}
          : { cellsPrefix: values['cells-prefix'] }),
      },
    );
  }
  if (command === 'stop' || command === 'start') {
    // `stop SCOPE --reason R [--for 2h]`, `start SCOPE`: one cell, in the
    // environment's config. With `--nodes`, waits until no node runs it
    // (stop), or until the nodes have the change (start).
    if (sub === undefined)
      throw new Error(
        command === 'stop'
          ? 'stop SCOPE --reason WHY [--for 2h] [--nodes A,B,C]'
          : 'start SCOPE [--nodes A,B,C]',
      );
    const config =
      command === 'stop'
        ? await stopCell(
            store,
            d,
            env,
            sub,
            {
              reason: values.reason ?? '',
              ...(values.for === undefined
                ? {}
                : { forMs: duration(values.for) }),
            },
            dry,
          )
        : await startCell(store, d, env, sub, dry);
    if (dry.dryRun === true) {
      const seen = nodes.length === 0 ? null : await inspect(nodes, sub);
      const runs = seen?.nodes.find((view) => view.running !== null);
      return {
        scope: sub,
        dryRun: true,
        would:
          command === 'start'
            ? 'remove the stop: the cell wakes at its next call, and an overdue alarm fires'
            : [
                'record the stop: every node refuses it with CELL_STOPPED',
                ...(runs === undefined
                  ? []
                  : [
                      `put it to sleep on ${runs.node} (${runs.running?.process?.callsInFlight ?? 0} calls in flight, ${runs.running?.webSockets ?? 0} WebSockets, which close)`,
                    ]),
              ],
        ...(command === 'stop' ? { stop: config.stopped?.[sub] } : {}),
        ...(seen === null ? {} : { now: seen.summary }),
      };
    }
    let confirmed: boolean | undefined;
    if (nodes.length > 0) {
      confirmed = false;
      for (let attempt = 0; attempt < 120 && !confirmed; attempt++) {
        const seen = await inspect(nodes, sub);
        confirmed =
          command === 'stop'
            ? seen.state !== 'running' &&
              seen.nodes.length > 0 &&
              seen.nodes.every((view) => view.stopped !== null)
            : seen.nodes.length > 0 &&
              seen.nodes.every((view) => view.stopped === null);
        if (!confirmed) await Bun.sleep(500);
      }
    }
    return {
      scope: sub,
      [command === 'stop' ? 'stopped' : 'started']: true,
      configVersion: config.version,
      ...(command === 'stop' ? { stop: config.stopped?.[sub] } : {}),
      ...(confirmed === undefined ? {} : { confirmedOnNodes: confirmed }),
    };
  }
  if (command === 'env' && sub === 'set')
    return setEnvironment(store, d, env, {
      ...(values.paused === undefined
        ? {}
        : { paused: values.paused === 'true' }),
      ...(values.effects === undefined
        ? {}
        : { effects: values.effects === 'off' ? 'off' : 'on' }),
      ...(allow === undefined ? {} : { effectsAllow: allow }),
      ...(values['recovery-points'] === undefined
        ? {}
        : {
            recoveryPoints:
              values['recovery-points'] === 'off'
                ? ('off' as const)
                : ('on' as const),
          }),
    });
  // Where the fleet's cells are, for the commands that go through every cell.
  const everyCell = () => ({
    store,
    cells:
      values['cells-store'] === undefined
        ? store
        : storeFrom(values['cells-store'], values.endpoint),
    ...(values['cells-prefix'] === undefined
      ? {}
      : { cellsPrefix: values['cells-prefix'] }),
    ...(fleet === undefined ? {} : { keyPrefix: `${d}$${env}$` }),
    deployment: d,
    environment: env,
    nodes,
    ...(values.concurrency === undefined
      ? {}
      : { concurrency: Number(values.concurrency) }),
    ...(values['keep-awake'] === true ? { keepAwake: true } : {}),
  });
  if (command === 'migrations' && sub === 'pause')
    return pauseMigrations(store, d, env);
  if (command === 'migrations' && sub === 'resume')
    return resumeMigrations(store, d, env);
  if (command === 'migrations' && (sub === 'run' || sub === 'retire')) {
    if (nodes.length === 0)
      throw new Error(
        `migrations ${sub}: --nodes (the nodes' internal listeners)`,
      );
    if (sub === 'run')
      return runMigrations({
        ...everyCell(),
        ...(values.type === undefined ? {} : { types: [values.type] }),
      });
    if (name === undefined || values.type === undefined)
      throw new Error('migrations retire VERSION --type CELL_TYPE');
    return retireVersion({
      ...everyCell(),
      type: values.type,
      version: name,
      ...(values.force === true ? { force: true } : {}),
    });
  }
  if (command === 'recovery' && sub === 'list')
    return listRecoveryPoints(store, d, env);
  if (command === 'recovery' && sub === 'prune')
    return pruneRecoveryPoints(
      store,
      d,
      env,
      values['older-than-days'] === undefined
        ? {}
        : { olderThanMs: Number(values['older-than-days']) * 86_400_000 },
    );
  if (command === 'restore') {
    // `restore SCOPE ...`: from `--checkpoint ID`, or from each cell's newest
    // recovery point (or the one at `--version`).
    const scopes = [sub, name, ...rest].filter(
      (item): item is string => item !== undefined,
    );
    if (scopes.length === 0 || nodes.length === 0)
      throw new Error(
        'restore SCOPE ... --nodes A,B [--checkpoint ID | --version V]   (writes since the copy are lost)',
      );
    const checkpoint = values.checkpoint;
    if (checkpoint !== undefined) {
      const manifest = await readJson<CheckpointManifest>(
        store,
        `${keys.checkpoint(d, checkpoint)}/manifest.json`,
      );
      if (manifest === null)
        throw new Error(`checkpoint ${checkpoint} does not exist`);
      const missing = scopes.filter(
        (scope) => manifest.cells[scope] === undefined,
      );
      if (missing.length > 0)
        throw new Error(
          `checkpoint ${checkpoint} does not hold ${missing.join(', ')}`,
        );
      return restoreCells({
        store,
        deployment: d,
        environment: env,
        nodes,
        requests: scopes.map((scope) => ({ scope, checkpoint })),
      });
    }
    const all = await listRecoveryPoints(store, d, env);
    const requests = scopes.map((scope) => {
      const point = all
        .filter(
          (p) =>
            p.scope === scope &&
            (values.version === undefined || p.version === values.version),
        )
        .at(-1);
      if (point === undefined)
        throw new Error(
          `${scope} has no recovery point${values.version === undefined ? '' : ` at ${values.version}`}`,
        );
      return { scope, version: point.version };
    });
    return restoreCells({
      store,
      deployment: d,
      environment: env,
      nodes,
      requests,
    });
  }
  if (command === 'deploy') {
    // `--worker FILE`: a Worker's bundle is the deployment's cells and its app.
    let bundle = values.bundle ?? values.worker;
    if (values.worker !== undefined && values.app === undefined)
      values.app = values.worker;
    if (bundle === undefined) {
      if (values.entry === undefined)
        throw new Error('deploy: --bundle or --entry');
      bundle = build(values.entry, 'bundle.js');
    }
    const deployed = await deploy({
      store,
      bundle,
      deployment: d,
      environment: env,
      vars: process.env,
      ...(fleet === undefined ? {} : { name: values.env }),
      ...(values.app === undefined ? {} : { app: values.app }),
      ...(storageArtifact === undefined ? {} : { storage: storageArtifact }),
      ...(values.assets === undefined
        ? {}
        : {
            assets: assetOptions({
              directory: values.assets,
              html: values['assets-html-handling'],
              notFound: values['assets-not-found-handling'],
              workerFirst: values['assets-run-worker-first'],
            }),
          }),
      // A release with containers saves their images where the nodes read them.
      images: {
        store:
          values['cells-store'] === undefined
            ? store
            : storeFrom(values['cells-store'], values.endpoint),
        // On a fleet, where its nodes read them unless told otherwise
        // (`--cells-prefix ''` for nodes that keep cells at the bucket's root).
        ...(values['cells-prefix'] !== undefined
          ? { prefix: values['cells-prefix'] }
          : fleet === undefined
            ? {}
            : { prefix: fleetCellsPrefix(fleet) }),
        ...(values.platform === undefined ? {} : { platform: values.platform }),
      },
    });
    // `--wait`: until every serving node has applied the entry and moved its cells.
    return values.wait === true && deployed.seq !== null
      ? {
          ...deployed,
          nodes: await waitForNodes(store, d, env, deployed.seq, {
            switched: deployed.release,
          }),
        }
      : deployed;
  }
  if (command === 'rollback') {
    if (values.restore === true && nodes.length === 0)
      throw new Error(
        "rollback --restore: --nodes (the nodes' internal listeners)",
      );
    const entry = await rollback(store, d, env, {
      ...(values.reason === undefined ? {} : { reason: values.reason }),
      ...(values.from === undefined ? {} : { from: values.from }),
    });
    // `--restore`: the cells the rolled-back release migrated go back to how
    // they were before it. What they wrote under it is lost.
    if (values.restore === true) {
      const applied =
        entry.state.head === null
          ? null
          : await waitForNodes(store, d, env, entry.n);
      return {
        ...entry,
        nodes: applied,
        restore: await restoreCells({
          store,
          deployment: d,
          environment: env,
          nodes,
          requests: (await pointsOfRollback(store, d, env)).map((point) => ({
            scope: point.scope,
            version: point.version,
          })),
        }),
      };
    }
    return values.wait === true && entry.state.head !== null
      ? {
          ...entry,
          nodes: await waitForNodes(store, d, env, entry.n, {
            switched: entry.state.head,
          }),
        }
      : entry;
  }
  if (command === 'services') {
    if (sub === 'list')
      return (await current(store, d, env)).state.services ?? {};
    if (name === undefined)
      throw new Error(
        'services bind DEPLOYMENT --to ENVIRONMENT | services unbind DEPLOYMENT | services list',
      );
    if (sub === 'unbind') return unbindService(store, d, env, name);
    if (sub === 'bind') {
      if (fleet === undefined || values.to === undefined)
        throw new Error('services bind DEPLOYMENT --to ENVIRONMENT --fleet F');
      return bindService(store, fleet, d, env, {
        deployment: name,
        name: values.to,
      });
    }
    throw new Error(`unknown command: ${positionals.join(' ')}`);
  }
  // The platform's cells, as an operator reaches them (operate.ts).
  const operated: Target = {
    nodes,
    ...(fleet === undefined
      ? {}
      : { fleet: { deployment: d, environmentId: env } }),
  };
  const cellsStore = () =>
    values['cells-store'] === undefined
      ? store
      : storeFrom(values['cells-store'], values.endpoint);
  const listed = (cell: string) =>
    cellKeys(cellsStore(), cell, operated.fleet, values['cells-prefix']);
  const json = (text: string | undefined, what: string): unknown => {
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${what} is not JSON`);
    }
  };
  if (command === 'logs')
    return (
      await storedLogs(store, d, env, {
        ...(values.since === undefined
          ? {}
          : { sinceMs: duration(values.since) }),
        ...(values.grep === undefined ? {} : { grep: values.grep }),
        ...(values.limit === undefined ? {} : { limit: Number(values.limit) }),
      })
    ).map(shown);
  if (command === 'tail') {
    if (nodes.length === 0) throw new Error('tail: --nodes');
    // Until interrupted (or `--for`): each line as the nodes give it.
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    const lines = await tail(
      { nodes, deployment: d, environment: env },
      (line) => console.log(shown(line)),
      {
        signal: stop.signal,
        ...(values.since === undefined
          ? {}
          : { sinceMs: duration(values.since) }),
        ...(values.for === undefined
          ? {}
          : { forMs: Number(values.for) * 1000 }),
        ...(values.grep === undefined ? {} : { grep: values.grep }),
      },
    );
    return { lines };
  }
  if (command === 'cells' && sub === 'list') {
    if (values.type === undefined) throw new Error('cells list: --type TYPE');
    return listed(values.type);
  }
  if (command === 'queue' && sub === 'list') return listed('queue');
  if (command === 'd1' && sub === 'list') return listed('d1');
  // (A namespace's one cell is `<namespace>.0`.)
  if (command === 'kv' && sub === 'namespaces')
    return (await listed('kv')).map((key) => key.replace(/\.\d+$/, ''));
  if (command === 'workflow') {
    if (name === undefined) throw new Error('workflow: a workflow name');
    if (sub === 'list')
      return workflowList(operated, cellsStore(), name, {
        ...(values.limit === undefined ? {} : { limit: Number(values.limit) }),
        ...(values['cells-prefix'] === undefined
          ? {}
          : { prefix: values['cells-prefix'] }),
      });
    if (nodes.length === 0) throw new Error('workflow: --nodes');
    if (sub === 'trigger')
      return workflowTrigger(operated, name, {
        ...(values.id === undefined ? {} : { id: values.id }),
        ...(values.params === undefined
          ? {}
          : { params: json(values.params, '--params') }),
      });
    const id = rest[0];
    if (id === undefined) throw new Error(`workflow ${sub}: an instance id`);
    if (sub === 'send-event') {
      if (values.type === undefined)
        throw new Error('workflow send-event: --type TYPE');
      return workflowSendEvent(operated, name, id, {
        type: values.type,
        ...(values.payload === undefined
          ? {}
          : { payload: json(values.payload, '--payload') }),
      });
    }
    if (WORKFLOW_OPERATIONS.includes(sub as WorkflowOperation))
      return workflowOperate(operated, name, id, sub as WorkflowOperation);
    throw new Error(`unknown command: ${positionals.join(' ')}`);
  }
  if (command === 'kv') {
    if (name === undefined || nodes.length === 0)
      throw new Error('kv: a namespace and --nodes');
    if (sub === 'list')
      return kvList(operated, name, {
        ...(values.prefix === undefined ? {} : { prefix: values.prefix }),
        ...(values.limit === undefined ? {} : { limit: Number(values.limit) }),
      });
    const key = rest[0];
    if (key === undefined) throw new Error(`kv ${sub}: a key`);
    if (sub === 'get') return kvGet(operated, name, key);
    if (sub === 'delete') return kvDelete(operated, name, key);
    if (sub === 'put') {
      const value =
        values.file === undefined
          ? rest[1]
          : new Uint8Array(readFileSync(values.file));
      if (value === undefined)
        throw new Error('kv put: a value or --file FILE');
      return kvPut(operated, name, key, value);
    }
    throw new Error(`unknown command: ${positionals.join(' ')}`);
  }
  if (command === 'cron') {
    if (nodes.length === 0) throw new Error('cron: --nodes');
    if (sub === 'list') return cronList(operated);
    if (sub === 'trigger') return cronTrigger(operated, name);
    throw new Error(`unknown command: ${positionals.join(' ')}`);
  }
  if (command === 'd1') {
    const database = sub === 'migrations' ? rest[0] : name;
    if (database === undefined || nodes.length === 0)
      throw new Error('d1: a database name and --nodes');
    const target = {
      nodes,
      scope: d1Scope(
        database,
        fleet === undefined ? undefined : { deployment: d, environmentId: env },
      ),
    };
    if (sub === 'execute') {
      const sql =
        values.command ??
        (values.file === undefined
          ? undefined
          : readFileSync(values.file, 'utf8'));
      if (sql === undefined)
        throw new Error('d1 execute: --command SQL or --file FILE');
      return d1Execute(target, sql);
    }
    if (sub === 'migrations' && name === 'apply') {
      if (values.dir === undefined)
        throw new Error('d1 migrations apply: --dir DIR');
      return d1Migrate(target, values.dir, values.table);
    }
    if (sub === 'migrations' && name === 'list')
      return d1Applied(target, values.table);
    throw new Error(`unknown command: ${positionals.join(' ')}`);
  }
  if (command === 'queue') {
    if (
      !QUEUE_OPERATIONS.includes(sub as QueueOperation) ||
      name === undefined ||
      nodes.length === 0
    )
      throw new Error(
        `queue: one of ${QUEUE_OPERATIONS.join(', ')}, a queue name and --nodes`,
      );
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    return queueOperate(
      {
        nodes,
        scope: queueScope(
          name,
          fleet === undefined
            ? undefined
            : { deployment: d, environmentId: env },
        ),
      },
      sub as QueueOperation,
      limit,
    );
  }
  if (command === 'bridge' && sub === 'init') {
    if (
      fleet === undefined ||
      values['fleet-url'] === undefined ||
      values.out === undefined
    )
      throw new Error(
        'bridge init: --fleet (its key seals the secret), --fleet-url and --out',
      );
    return initBridge({
      store,
      fleet,
      deployment: d,
      environment: env,
      fleetUrl: values['fleet-url'],
      out: values.out,
      ...(values.name === undefined ? {} : { name: values.name }),
      ...(values.queue === undefined ? {} : { queue: values.queue }),
      ...(values.as === undefined ? {} : { secretName: values.as }),
    });
  }
  if (command === 'bridge' && sub === 'ses' && name === 'init') {
    if (
      fleet === undefined ||
      values['fleet-url'] === undefined ||
      values.out === undefined
    )
      throw new Error(
        'bridge ses init: --fleet (its key seals the secret), --fleet-url and --out',
      );
    return initSesBridge({
      store,
      fleet,
      deployment: d,
      environment: env,
      fleetUrl: values['fleet-url'],
      out: values.out,
      ...(values.bucket === undefined ? {} : { bucket: values.bucket }),
      ...(values.as === undefined ? {} : { secretName: values.as }),
    });
  }
  if (command === 'secrets') {
    if (sub === 'list') return listSecrets(store, d, env);
    const names = [name, ...rest].filter(
      (item): item is string => item !== undefined,
    );
    if (names.length === 0)
      throw new Error(
        'secrets set NAME=VALUE|NAME ... ; secrets remove NAME ...',
      );
    if (sub === 'remove') return removeSecrets(store, d, env, names);
    if (sub === 'copy') {
      // `--from ENV` (a name on the fleet, or an id without one), of this deployment unless `--from-deployment`.
      if (values.from === undefined)
        throw new Error(
          'secrets copy NAME ... --from ENVIRONMENT [--from-deployment D] [--as NAME]',
        );
      const fromDeployment = values['from-deployment'] ?? d;
      const fromEnvironment =
        fleet === undefined
          ? values.from
          : (
              await resolveEnvironment(
                store,
                fleet,
                fromDeployment,
                values.from,
              )
            ).id;
      return copySecrets(
        store,
        d,
        env,
        { deployment: fromDeployment, environment: fromEnvironment },
        names,
        values.as === undefined ? {} : { as: values.as },
      );
    }
    if (sub === 'set') {
      if (fleet === undefined)
        throw new Error('secrets set: --fleet (its key seals the values)');
      // `NAME=VALUE`, or `NAME` alone to take the value from this process's environment.
      const pairs: Record<string, string> = {};
      for (const item of names) {
        const at = item.indexOf('=');
        const key = at < 0 ? item : item.slice(0, at);
        const value = at < 0 ? process.env[key] : item.slice(at + 1);
        if (value === undefined)
          throw new Error(`secrets set: ${key} is not in the environment`);
        pairs[key] = value;
      }
      return setSecrets(store, fleet, d, env, pairs);
    }
    throw new Error(`unknown command: ${positionals.join(' ')}`);
  }
  if (command === 'status') return status(store, d, env);
  if (command === 'migrations' && sub === 'status')
    return storageStatus(store, d, env);
  if (command === 'migrations' && sub === 'test') {
    if (storageArtifact === undefined)
      throw new Error('migrations test: --storage or --storage-bundle');
    // With an environment: also against the artifacts its cells may still need.
    const retained: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'cell-storage-'));
    for (const cell of Object.values(
      (await current(store, d, env)).state.storage ?? {},
    ))
      for (const version of Object.values(cell.versions)) {
        const bytes =
          version.artifact === ''
            ? null
            : await store.get(
                `deployments/${d}/storage/${version.artifact}.js`,
              );
        if (bytes === null) continue;
        const file = join(dir, `${version.artifact}.js`);
        writeFileSync(file, bytes);
        retained.push(file);
      }
    return inspectIsolated(storageArtifact, retained);
  }
  if (command === 'log')
    return entries(
      store,
      d,
      env,
      values.last === undefined ? 50 : Number(values.last),
    );
  if (command === 'flags' && sub === 'set' && name !== undefined)
    return setFlag(store, d, env, name, {
      ...(values.rollout === undefined
        ? {}
        : { rollout: Number(values.rollout) }),
      ...(values.target === undefined ? {} : { targets: values.target }),
      ...(values.kill === true
        ? { killed: true }
        : values.unkill === true
          ? { killed: false }
          : {}),
    });
  if (command === 'settings' && sub === 'set' && name !== undefined)
    return setSetting(
      store,
      d,
      env,
      name,
      typedFields(assignments(rest)),
      values.rollout === undefined ? {} : { rollout: Number(values.rollout) },
    );
  if (command === 'namespace' && sub === 'set' && name !== undefined)
    return setNamespaceLimits(store, d, env, name, assignments(rest));
  if (command === 'live' && sub === 'rollback')
    return rollbackLive(
      store,
      d,
      env,
      values.to === undefined ? undefined : Number(values.to),
    );
  throw new Error(`unknown command: ${positionals.join(' ')}`);
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main(Bun.argv.slice(2)), null, 2));
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
