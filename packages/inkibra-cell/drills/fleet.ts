// Spike 12: a local celld fleet for the pilot's scenarios. A MinIO bucket,
// the deployment celld's node starts from, bundles of the release
// fixture, and nodes that follow an environment's release pointer.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { bucketStore, type Store } from '../cli/store';

export const ROOT = resolve(import.meta.dir, '..');
export const REPO = resolve(ROOT, '../..');

export type Bucket = {
  endpoint: string;
  bucket: string;
  key: string;
  secret: string;
  store: Store;
  aws: Record<string, string>;
};

export class Fleet {
  readonly children: Bun.Subprocess[] = [];
  readonly nodes: {
    child: Bun.Subprocess | null;
    port: number;
    run: string;
  }[] = [];

  constructor(
    readonly dir: string,
    readonly celld = join(ROOT, 'target/lab/celld'),
    readonly bun = process.execPath,
  ) {
    // A run's directory is emptied first and filled with its nodes, logs and results: never the source tree.
    const at = resolve(dir);
    if (at === REPO || at.startsWith(`${REPO}/`))
      throw new Error(
        `a drill's --dir must be outside the repository (${REPO}): ${at}`,
      );
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    process.on('exit', () => this.stop());
  }

  stop() {
    for (const child of this.children) child.kill(9);
  }

  /** A MinIO server with one bucket (MinIO answers 503 for a moment after it is live). */
  async bucket(
    name: string,
    port: number,
    minio = '/tmp/s9cell/bin/minio',
    /** `0.0.0.0` when containers read it too. */
    listen = '127.0.0.1',
  ): Promise<Bucket> {
    // (Made for this run: with `0.0.0.0` others on the network can ask.)
    const key = `drill${randomBytes(6).toString('hex')}`;
    const secret = randomBytes(24).toString('hex');
    const endpoint = `http://127.0.0.1:${port}`;
    this.children.push(
      Bun.spawn(
        [
          minio,
          'server',
          join(this.dir, `minio-${name}`),
          '--address',
          `${listen}:${port}`,
          '--console-address',
          `127.0.0.1:${port + 1}`,
        ],
        {
          env: {
            ...process.env,
            MINIO_ROOT_USER: key,
            MINIO_ROOT_PASSWORD: secret,
          },
          stdout: Bun.file(join(this.dir, `minio-${name}.log`)),
          stderr: 'inherit',
        },
      ),
    );
    for (let attempt = 0; ; attempt++) {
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
        `${key}:${secret}`,
        '-X',
        'PUT',
        `${endpoint}/${name}`,
      ]);
      if (made.stdout.toString() === '200') break;
      if (attempt > 100)
        throw new Error(`create bucket ${name}: ${made.stdout}`);
      await Bun.sleep(200);
    }
    const aws = {
      AWS_ACCESS_KEY_ID: key,
      AWS_SECRET_ACCESS_KEY: secret,
      AWS_REGION: 'us-east-1',
    };
    const store = bucketStore({
      endpoint,
      bucket: name,
      region: 'us-east-1',
      accessKeyId: key,
      secretAccessKey: secret,
    });
    const made: Bucket = { endpoint, bucket: name, key, secret, store, aws };
    this.placeholder(made);
    return made;
  }

  /**
   * celld's node starts from a deployment in its bucket (it names no cell
   * class: those are the releases'), at the bucket's root or, for nodes
   * kept under a prefix (`fleets/<fleet>/`), there: as the fleet stacks
   * deploy it once (deployments/01-inkibra-cell*).
   */
  placeholder(bucket: Bucket, prefix = ''): void {
    const esbuild = readdirSync(join(REPO, 'node_modules/.bun')).find((n) =>
      n.startsWith('@esbuild+linux-x64'),
    );
    const placed = Bun.spawnSync(
      [
        this.celld,
        'deploy',
        join(ROOT, 'celld-node/app'),
        '--bucket',
        `s3://${bucket.bucket}${prefix === '' ? '' : `/${prefix.replace(/\/$/, '')}`}`,
        '--endpoint',
        bucket.endpoint,
      ],
      {
        env: {
          ...process.env,
          ...bucket.aws,
          CELLD_ESBUILD: join(
            REPO,
            'node_modules/.bun',
            esbuild ?? '',
            'node_modules/@esbuild/linux-x64/bin/esbuild',
          ),
        },
      },
    );
    if (placed.exitCode !== 0)
      throw new Error(`celld deploy: ${placed.stderr}`);
  }

  /** The release fixture, built as release `release` (`broken`: its `hit` fails). */
  build(
    release: string,
    broken = false,
    entry = join(ROOT, 'celld-node/__tests__/fixtures/release-app.ts'),
  ): string {
    const out = join(
      this.dir,
      `bundle-${release}${broken ? '-broken' : ''}.js`,
    );
    const built = Bun.spawnSync([
      this.bun,
      'build',
      entry,
      '--target',
      'bun',
      '--outfile',
      out,
      '--define',
      `__RELEASE__=${JSON.stringify(release)}`,
      '--define',
      `__BROKEN__=${broken}`,
    ]);
    if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
    return out;
  }

  /** A node following `deployment`/`environment`'s head in `bucket`, or running every environment of `fleet`. */
  async start(
    options: {
      name: string;
      port: number;
      bucket: Bucket;
      env?: Record<string, string>;
      /**
       * Where the node keeps its cells in the bucket: a hosted fleet's
       * nodes run `--bucket <bucket>/fleets/<fleet>` (gcp/ and
       * aws/startup.sh); the drills' default is the bucket's root.
       */
      cellsPrefix?: string;
    } & (
      | { deployment: string; environment: string }
      | { fleet: string; appPort: number; keyFile?: string }
    ),
  ) {
    const run = join(this.dir, `${options.name}-run`);
    mkdirSync(join(this.dir, `${options.name}-data`), { recursive: true });
    mkdirSync(join(this.dir, 'unused-bundle-dir'), { recursive: true });
    rmSync(join(run, 'ready.json'), { force: true });
    const child = Bun.spawn(
      [
        'unshare',
        '--user',
        '--map-root-user',
        '--mount',
        this.celld,
        '--bucket',
        `s3://${options.bucket.bucket}${options.cellsPrefix === undefined ? '' : `/${options.cellsPrefix.replace(/\/$/, '')}`}`,
        '--endpoint',
        options.bucket.endpoint,
        '--listen',
        `127.0.0.1:${options.port}`,
        '--internal-listen',
        `127.0.0.1:${options.port + 1}`,
        '--advertise',
        `127.0.0.1:${options.port + 1}`,
      ],
      {
        env: {
          ...process.env,
          ...options.bucket.aws,
          CELLD_NODE: options.name,
          CELLD_WATCH: join(this.dir, `${options.name}-data`),
          CELLD_MAX_RSS_MB: '0',
          CELLD_TTL_MS: '10000',
          // Bucket proof unless the drill asks for the fleet's own (`CELLD_DURABILITY=fleet`: followers).
          CELLD_DURABILITY: process.env.CELLD_DURABILITY ?? 'bucket',
          INKIBRA_CELL_BUN: this.bun,
          INKIBRA_CELL_APP_DIR: ROOT,
          INKIBRA_CELL_BUNDLE_DIR: join(this.dir, 'unused-bundle-dir'),
          INKIBRA_CELL_RUN_DIR: run,
          INKIBRA_CELL_CELLS_PER_EXECUTOR: '20',
          // One environment's head, or every environment of a fleet (docs/environments.md).
          ...('fleet' in options
            ? {
                INKIBRA_CELL_FLEET: `s3://${options.bucket.bucket}`,
                INKIBRA_CELL_FLEET_ENDPOINT: options.bucket.endpoint,
                INKIBRA_CELL_FLEET_NAME: options.fleet,
                INKIBRA_CELL_ROUTES_POLL_MS: '1000',
                INKIBRA_CELL_APP_LISTEN: `127.0.0.1:${options.appPort}`,
                ...(options.keyFile === undefined
                  ? {}
                  : { INKIBRA_CELL_FLEET_KEY_FILE: options.keyFile }),
              }
            : {
                INKIBRA_CELL_RELEASES: `s3://${options.bucket.bucket}/deployments/${options.deployment}`,
                INKIBRA_CELL_RELEASES_ENDPOINT: options.bucket.endpoint,
                INKIBRA_CELL_ENVIRONMENT: options.environment,
              }),
          INKIBRA_CELL_STATE_POLL_MS: '500',
          // The Worker Loader's workerd, as the runtime ships it (cloudflare/package.json).
          CELLD_WORKERD: join(
            ROOT,
            'cloudflare/node_modules/@cloudflare/workerd-linux-64/bin/workerd',
          ),
          ...options.env,
        },
        stdout: Bun.file(join(this.dir, `${options.name}.log`)),
        stderr: Bun.file(join(this.dir, `${options.name}.err`)),
      },
    );
    this.children.push(child);
    const node = { child, port: options.port, run };
    this.nodes.push(node);
    for (let t = 0; t < 600; t++) {
      if (
        existsSync(join(run, 'ready.json')) &&
        (await fetch(`http://127.0.0.1:${options.port}/state`).catch(
          () => null,
        )) !== null
      )
        return node;
      if (child.exitCode !== null)
        throw new Error(
          `${options.name} exited (${child.exitCode}); see ${this.dir}/${options.name}.err`,
        );
      await Bun.sleep(100);
    }
    throw new Error(`${options.name} not ready`);
  }

  /** Events the nodes recorded (`events.jsonl`), of kind `name`. */
  events(name: string): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const [i, node] of this.nodes.entries()) {
      const file = join(node.run, 'events.jsonl');
      if (!existsSync(file)) continue;
      for (const line of readFileSync(file, 'utf8').split('\n'))
        if (line.includes(`"t":"${name}"`))
          out.push({ node: i, ...JSON.parse(line) });
    }
    return out;
  }
}

export type CallResult<T> =
  { ok: true; value: T } | { ok: false; code: string; message?: string };

/** One call through a node's internal port (`/do/<scope>`), as the fault harnesses make. */
export async function callCell<T>(
  port: number,
  scope: string,
  method: string,
  args: unknown[],
): Promise<CallResult<T>> {
  try {
    const response = await fetch(`http://127.0.0.1:${port + 1}/do/${scope}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, args }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    let reply: {
      ok: boolean;
      invoked?: { value: T };
      error?: { code: string; message?: string };
    };
    try {
      reply = JSON.parse(text);
    } catch {
      return { ok: false, code: `HTTP_${response.status}` };
    }
    if (reply.ok && reply.invoked !== undefined)
      return { ok: true, value: reply.invoked.value };
    return {
      ok: false,
      code: reply.error?.code ?? 'UNKNOWN',
      ...(reply.error?.message === undefined
        ? {}
        : { message: reply.error.message }),
    };
  } catch {
    return { ok: false, code: 'CLIENT' };
  }
}

export async function waitFor(
  what: string,
  check: () => boolean | Promise<boolean>,
  ms = 30_000,
): Promise<number> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > ms) throw new Error(`timed out: ${what}`);
    await Bun.sleep(250);
  }
  return Date.now() - started;
}

export const log = (line: string) =>
  console.log(`${new Date().toISOString().slice(11, 23)} ${line}`);
