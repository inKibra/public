// Static assets on a local fleet of three nodes (docs/environments.md,
// "Static assets"): a release's directory of files, served by the nodes
// with Cloudflare's rules (celld's resolver), and the Worker for the rest.
//
//   1. Every node serves the files: `/`, a page without its extension, a
//      directory's index; the extension and the bare directory redirect.
//   2. `_headers` rules apply; a body is revalidated (304) and read in part
//      (206).
//   3. `_redirects` rules apply.
//   4. The Worker answers what is not a file to read: a path the release
//      gives the Worker first, a POST, a path with no asset.
//   5. A browser's navigation to a path with no asset gets the 404 page.
//   6. The Worker reads an asset through `env.ASSETS`.
//   7. A new release serves its own files, with its own not-found handling
//      (a single-page application's index); a rollback serves the first
//      release's again.
//   8. A deployment without assets is not touched: its Worker answers `/`.
//
// usage: bun drills/assets.ts [--dir DIR] [--out FILE]

import { cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { AssetOptions } from '../cli/assets';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, rollback, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/assets' },
    out: { type: 'string', default: '/tmp/inkibra-cell/assets.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21700;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 1400)}`}`,
  );
  if (!ok) failures.push(what);
}

const bucket = await fleet.bucket('cell-assets', BASE);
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

const FIXTURES = join(ROOT, 'celld-node/__tests__/fixtures/workers');
function build(entry: string, name: string): string {
  const bundle = join(fleet.dir, `${name}.js`);
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(FIXTURES, entry),
    '--target',
    'bun',
    '--outfile',
    bundle,
  ]);
  if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
  return bundle;
}
// The site's files, with one large enough to read in parts.
const BIG = Array.from(
  { length: 30_000 },
  (_, n) => `line ${String(n).padStart(6, '0')}\n`,
).join('');
// And one near the per-file limit (25 MiB), to read as it streams.
const HUGE = new Uint8Array(20 << 20).map((_, n) => (n * 31 + 7) & 255);
const HUGE_SUM = HUGE.reduce((sum, byte) => (sum + byte) % 4_294_967_296, 0);
function site(name: string, change: (dir: string) => void = () => {}): string {
  const dir = join(fleet.dir, name);
  cpSync(join(FIXTURES, 'site'), dir, { recursive: true });
  writeFileSync(join(dir, 'big.txt'), BIG);
  writeFileSync(join(dir, 'huge.bin'), HUGE);
  change(dir);
  return dir;
}
async function environment(deployment: string) {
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
  return made.route;
}
async function release(
  deployment: string,
  environmentId: string,
  bundle: string,
  assets?: AssetOptions,
) {
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment,
    environment: environmentId,
    name: 'main',
    vars: {},
    ...(assets === undefined ? {} : { assets }),
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, deployment, environmentId, deployed.seq, {
      timeoutMs: 60_000,
    });
  return deployed;
}

type Got = {
  status: number;
  headers: Record<string, string>;
  body: string;
  ms: number;
};
async function get(
  node: number,
  host: string,
  path: string,
  init: { method?: string; headers?: Record<string, string> } = {},
): Promise<Got> {
  const started = Date.now();
  for (;;) {
    const sent = performance.now();
    const response = await fetch(
      `http://127.0.0.1:${(ports[node % NODES] as number) + 100}${path}`,
      {
        method: init.method ?? 'GET',
        headers: { host, ...(init.headers ?? {}) },
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      },
    ).catch(() => undefined);
    // An environment that has just arrived on a node is asked again.
    if (
      response !== undefined &&
      (response.status < 500 || Date.now() - started > 30_000)
    )
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
        ms: Math.round((performance.now() - sent) * 10) / 10,
      };
    if (Date.now() - started > 30_000)
      return { status: 0, headers: {}, body: '', ms: 0 };
    await Bun.sleep(300);
  }
}
const every = (path: string, host: string, init?: Parameters<typeof get>[3]) =>
  Promise.all([0, 1, 2].map((node) => get(node, host, path, init)));
const brief = (got: Got) => ({
  status: got.status,
  location: got.headers.location,
  type: got.headers['content-type'],
  from: got.headers['x-from'],
  body: got.body.slice(0, 80),
});
const NAVIGATE = { 'sec-fetch-mode': 'navigate', accept: 'text/html' };

try {
  const main = await environment('site');
  const host = main.hostnames[0] as string;
  const worker = build('site.cell.ts', 'site');
  const first = await release('site', main.id, worker, {
    directory: site('v1'),
    notFoundHandling: '404-page',
    runWorkerFirst: ['/api/*'],
  });

  // ---- 1: the files ------------------------------------------------------------------
  const home = await every('/', host);
  const about = await every('/about', host);
  const blog = await every('/blog/', host);
  check(
    '1 every node serves the home page, a page without its extension, and a directory by its index',
    [...home, ...about, ...blog].every(
      (got) =>
        got.status === 200 &&
        got.headers['content-type'] === 'text/html; charset=utf-8',
    ) &&
      home.every((got) => got.body.includes('<h1>home</h1>')) &&
      about.every((got) => got.body.includes('<h1>about</h1>')) &&
      blog.every((got) => got.body.includes('<h1>blog</h1>')),
    [...home, ...about, ...blog].map(brief),
  );
  results.firstMs = home.map((got) => got.ms);
  const extension = await get(0, host, '/about.html');
  const bare = await get(1, host, '/blog');
  const index = await get(2, host, '/blog/index.html');
  check(
    '1 the extension, the bare directory and a named index redirect to the one address of each page',
    extension.status === 307 &&
      extension.headers.location === '/about' &&
      bare.status === 307 &&
      bare.headers.location === '/blog/' &&
      index.status === 307 &&
      index.headers.location === '/blog/',
    [extension, bare, index].map(brief),
  );
  const warm: number[] = [];
  for (let n = 0; n < 60; n++)
    warm.push((await get(n, host, '/app/assets/main.3f9a.css')).ms);
  warm.sort((a, b) => a - b);
  results.warmMs = { p50: warm[30], p95: warm[57] };

  // ---- 2: headers, revalidation, ranges ---------------------------------------------------
  const css = await get(0, host, '/app/assets/main.3f9a.css');
  check(
    "2 `_headers` rules apply: a hashed file is immutable, every file has the site header, and the type is the file's",
    css.status === 200 &&
      css.headers['cache-control'] === 'public, max-age=31536000, immutable' &&
      css.headers['x-site'] === 'cell' &&
      css.headers['content-type'] === 'text/css; charset=utf-8' &&
      home.every(
        (got) =>
          got.headers['x-site'] === 'cell' &&
          got.headers['cache-control'] !== css.headers['cache-control'],
      ),
    { css: css.headers, home: home[0]?.headers },
  );
  const etag = css.headers.etag ?? '';
  const same = await get(1, host, '/app/assets/main.3f9a.css', {
    headers: { 'if-none-match': etag },
  });
  const part = await get(2, host, '/big.txt', {
    headers: { range: 'bytes=120000-120011' },
  });
  const head = await get(0, host, '/big.txt', { method: 'HEAD' });
  check(
    '2 a file the browser has is not sent again (304), a range is read in part (206), and HEAD gives the length without the body',
    etag !== '' &&
      same.status === 304 &&
      same.body === '' &&
      part.status === 206 &&
      part.body === BIG.slice(120_000, 120_012) &&
      part.headers['content-range'] === `bytes 120000-120011/${BIG.length}` &&
      head.status === 200 &&
      head.body === '' &&
      head.headers['content-length'] === String(BIG.length),
    {
      etag,
      same: brief(same),
      part: { ...brief(part), range: part.headers['content-range'] },
      head: head.headers,
    },
  );

  // ---- 3: redirects ---------------------------------------------------------------------------
  const moved = await get(0, host, '/old-about');
  const splat = await get(1, host, '/docs/2026/launch');
  check(
    '3 `_redirects` rules apply: a fixed path, and a pattern with its remainder',
    moved.status === 301 &&
      moved.headers.location === '/about' &&
      splat.status === 302 &&
      splat.headers.location === '/blog/2026/launch',
    [moved, splat].map(brief),
  );

  // ---- 4: the Worker ----------------------------------------------------------------------------
  const api = await every('/api/hello', host);
  const post = await get(0, host, '/about', { method: 'POST' });
  const none = await get(1, host, '/nothing-here');
  check(
    '4 the Worker answers a path the release gives it first, a POST to a page, and a path with no file',
    api.every(
      (got) =>
        got.status === 200 && got.body === '{"from":"worker","method":"GET"}',
    ) &&
      post.status === 200 &&
      post.body === 'worker: POST /about' &&
      none.status === 200 &&
      none.body === 'worker: GET /nothing-here',
    [...api, post, none].map(brief),
  );

  // ---- 5: a navigation with no file ----------------------------------------------------------------
  const lost = await every('/nothing-here', host, { headers: NAVIGATE });
  check(
    "5 a browser's navigation to a path with no file gets the release's 404 page, with 404",
    lost.every(
      (got) =>
        got.status === 404 &&
        got.body.includes('no such page') &&
        got.headers['x-from'] === undefined,
    ),
    lost.map(brief),
  );

  // ---- 6: the binding ---------------------------------------------------------------------------------
  const wrapped = await every('/api/about', host);
  const missing = await get(0, host, '/api/missing');
  check(
    '6 the Worker reads a file through env.ASSETS, on every node; a path with no file is the 404 page there',
    wrapped.every(
      (got) =>
        got.status === 200 &&
        got.body.includes('<h1>about</h1>') &&
        got.body.endsWith('<!-- by the worker -->') &&
        got.headers['x-asset-status'] === '200',
    ) && missing.body === '{"status":404}',
    [...wrapped, missing].map(brief),
  );

  // ---- 6b: a large file, served and read as it streams ---------------------------------------------
  const served = await fetch(
    `http://127.0.0.1:${(ports[1] as number) + 100}/huge.bin`,
    { headers: { host }, signal: AbortSignal.timeout(60_000) },
  );
  const servedBytes = new Uint8Array(await served.arrayBuffer());
  check(
    '6 a 20 MiB file reaches the client whole and unchanged (the node streams it from the file)',
    served.status === 200 &&
      servedBytes.length === HUGE.length &&
      Buffer.compare(servedBytes, HUGE) === 0,
    { status: served.status, bytes: servedBytes.length },
  );
  const read = JSON.parse((await get(2, host, '/api/huge')).body) as {
    status: number;
    parts: number;
    bytes: number;
    sum: number;
  };
  check(
    '6 the Worker reads a 20 MiB file through env.ASSETS as it streams (in parts, not one), whole and unchanged',
    read.status === 200 &&
      read.parts > 1 &&
      read.bytes === HUGE.length &&
      read.sum === HUGE_SUM,
    read,
  );

  // ---- 7: a new release, and back -----------------------------------------------------------------------
  const second = await release('site', main.id, worker, {
    directory: site('v2', (dir) => {
      writeFileSync(
        join(dir, 'index.html'),
        '<!doctype html><title>Home</title><h1>home, again</h1>\n',
      );
      writeFileSync(
        join(dir, 'app/assets/main.9d02.css'),
        'body { color: #456; }\n',
      );
      Bun.spawnSync([
        'rm',
        join(dir, 'app/assets/main.3f9a.css'),
        join(dir, '404.html'),
      ]);
    }),
    notFoundHandling: 'single-page-application',
    runWorkerFirst: ['/api/*'],
  });
  const home2 = await every('/', host);
  const gone = await get(0, host, '/app/assets/main.3f9a.css');
  const fresh = await get(1, host, '/app/assets/main.9d02.css');
  const route = await every('/settings/profile', host, { headers: NAVIGATE });
  check(
    "7 a new release serves its own files: the changed page, the new hashed file and not the old one; a navigation with no file is the application's index",
    second.release !== first.release &&
      home2.every((got) => got.body.includes('home, again')) &&
      gone.body === 'worker: GET /app/assets/main.3f9a.css' &&
      fresh.status === 200 &&
      fresh.body.includes('#456') &&
      route.every(
        (got) => got.status === 200 && got.body.includes('home, again'),
      ),
    [...home2, gone, fresh, ...route].map(brief),
  );
  const back = await rollback(bucket.store, 'site', main.id);
  await waitForNodes(bucket.store, 'site', main.id, back.n, {
    timeoutMs: 60_000,
  });
  const home3 = await every('/', host);
  const old = await get(2, host, '/app/assets/main.3f9a.css');
  const lost3 = await get(0, host, '/settings/profile', { headers: NAVIGATE });
  check(
    "7 a rollback serves the first release's files and its 404 page again",
    home3.every((got) => got.body.includes('<h1>home</h1>')) &&
      old.status === 200 &&
      lost3.status === 404 &&
      lost3.body.includes('no such page'),
    [...home3, old, lost3].map(brief),
  );

  // ---- 8: a deployment without assets ---------------------------------------------------------------------
  const plain = await environment('plain');
  await release('plain', plain.id, worker);
  const root = await every('/', plain.hostnames[0] as string);
  const unbound = await get(0, plain.hostnames[0] as string, '/api/missing');
  check(
    '8 a release without assets is untouched: its Worker answers `/`, and its ASSETS binding finds nothing',
    root.every((got) => got.status === 200 && got.body === 'worker: GET /') &&
      unbound.body === '{"status":404}',
    [...root, unbound].map(brief),
  );
  log(
    `timings: ${JSON.stringify({ firstMs: results.firstMs, warmMs: results.warmMs })}`,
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
    ? 'assets: all checks passed'
    : `assets: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
