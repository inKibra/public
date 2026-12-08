// A Worker's `request.url` names the scheme its visitor used, as on Workers,
// when the node sits behind a proxy that says so (a Cloudflare Tunnel sets
// `X-Forwarded-Proto` on every request, replacing a client's own): GitSpace's
// MCP endpoint and its OAuth issuer check the request's origin against the
// account's `https://` URL. On a local fleet of two nodes, one told its
// proxy sets the header (`INKIBRA_CELL_APP_TRUST_FORWARDED_PROTO=1`) and one not:
//
//   1. Behind the proxy: `https` makes the Worker's URL `https://`, for a
//      read, a request with a body and a WebSocket; `http`, no header and a
//      scheme that is neither leave it `http://`; of several values the
//      last (the proxy's) counts.
//   2. The Worker never sees the node's own header, and a client cannot
//      send it: `x-cell-scheme: https` from outside changes nothing.
//   3. With no proxy named, `X-Forwarded-Proto` is the client's to write and
//      is not read: the URL stays `http://`.
//   4. A request body larger than Bun's own default limit (128 MiB) reaches
//      the Worker whole, as on Workers (which takes up to 500 MB): a git
//      push that size got a 502 instead of Artifacts' refusal.
//
// usage: bun drills/request-scheme.ts [--dir DIR] [--out FILE]

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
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
    dir: { type: 'string', default: '/tmp/inkibra-cell/request-scheme' },
    out: { type: 'string', default: '/tmp/inkibra-cell/request-scheme.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 22100;
/** The node behind a proxy that sets `X-Forwarded-Proto`, and the one with none. */
const BEHIND = BASE + 2;
const BARE = BASE + 12;
const failures: string[] = [];
const results: Record<string, unknown> = { started: new Date().toISOString() };
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` ${JSON.stringify(detail)}`}`,
  );
  results[what] = detail;
  if (!ok) failures.push(what);
}

type Seen = {
  url: string;
  schemeHeader: string | null;
  forwardedProto: string | null;
  body: string | null;
};

const bucket = await fleet.bucket('cell-scheme', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
await fleet.start({
  name: 'behind',
  port: BEHIND,
  bucket,
  fleet: FLEET,
  appPort: BEHIND + 100,
  keyFile,
  env: { INKIBRA_CELL_APP_TRUST_FORWARDED_PROTO: '1' },
});
await fleet.start({
  name: 'bare',
  port: BARE,
  bucket,
  fleet: FLEET,
  appPort: BARE + 100,
  keyFile,
  // (Said, not left to the shell the drill runs in.)
  env: { INKIBRA_CELL_APP_TRUST_FORWARDED_PROTO: '0' },
});

try {
  const bundle = join(fleet.dir, 'scheme.js');
  const built = Bun.spawnSync([
    fleet.bun,
    'build',
    join(ROOT, 'celld-node/__tests__/fixtures/workers/scheme.cell.ts'),
    '--target',
    'bun',
    '--outfile',
    bundle,
  ]);
  if (built.exitCode !== 0) throw new Error(`bun build: ${built.stderr}`);
  const made = await createEnvironment(bucket.store, FLEET, 'scheme', 'main', {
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
    deployment: 'scheme',
    environment: made.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, 'scheme', made.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  const host = made.route.hostnames[0] as string;

  /** What the Worker saw of a request to a node's app listener, with these headers. */
  const ask = async (
    node: number,
    headers: [string, string][],
    init: { method?: string; body?: string } = {},
  ): Promise<Seen> => {
    let last: unknown;
    for (let attempt = 0; attempt < 60; attempt++) {
      // curl: several lines of one header reach the node as sent.
      const curl = Bun.spawnSync([
        'curl',
        '-s',
        '-w',
        '\n%{http_code}',
        '-X',
        init.method ?? 'GET',
        '-H',
        `host: ${host}`,
        ...headers.flatMap(([name, value]) => ['-H', `${name}: ${value}`]),
        ...(init.body === undefined ? [] : ['--data-binary', init.body]),
        `http://127.0.0.1:${node + 100}/seen?x=1`,
      ]);
      const [body, status] = curl.stdout.toString().split(/\n(?=\d+$)/);
      last = { status, body };
      if (status === '200') return JSON.parse(body as string) as Seen;
      await Bun.sleep(500);
    }
    throw new Error(`the Worker did not answer: ${JSON.stringify(last)}`);
  };
  const expected = (scheme: 'http' | 'https') => `${scheme}://${host}/seen?x=1`;

  // 1. Behind the proxy.
  const tls = await ask(BEHIND, [['x-forwarded-proto', 'https']]);
  check(
    'behind a proxy: X-Forwarded-Proto https makes request.url https://',
    tls.url === expected('https'),
    tls,
  );
  const posted = await ask(BEHIND, [['x-forwarded-proto', 'https']], {
    method: 'POST',
    body: 'a body, kept',
  });
  check(
    'behind a proxy: a request with a body keeps it under its https:// URL',
    posted.url === expected('https') && posted.body === 'a body, kept',
    posted,
  );
  for (const [what, headers] of [
    ['X-Forwarded-Proto http', [['x-forwarded-proto', 'http']]],
    ['no X-Forwarded-Proto', []],
    ['a scheme that is neither', [['x-forwarded-proto', 'javascript']]],
    [
      'https then http (the last counts)',
      [['x-forwarded-proto', 'https, http']],
    ],
  ] as [string, [string, string][]][]) {
    const plain = await ask(BEHIND, headers);
    check(
      `behind a proxy: ${what} leaves request.url http://`,
      plain.url === expected('http'),
      plain,
    );
  }
  const appended = await ask(BEHIND, [
    ['x-forwarded-proto', 'http'],
    ['x-forwarded-proto', 'https'],
  ]);
  check(
    "behind a proxy: of two lines the last (the proxy's) counts",
    appended.url === expected('https'),
    appended,
  );
  const socket = await new Promise<Seen | string>((resolve) => {
    const client = new WebSocket(`ws://127.0.0.1:${BEHIND + 100}/socket`, {
      headers: { host, 'x-forwarded-proto': 'https' },
    } as never);
    const timer = setTimeout(() => resolve('no frame in 10 s'), 10_000);
    client.addEventListener('message', (event) => {
      clearTimeout(timer);
      resolve(JSON.parse(event.data as string) as Seen);
      client.close();
    });
    client.addEventListener('error', () => {
      clearTimeout(timer);
      resolve('the WebSocket failed');
    });
  });
  check(
    'behind a proxy: a WebSocket upgrade names https:// too',
    typeof socket !== 'string' && socket.url === `https://${host}/socket`,
    socket,
  );

  // 2. The node's header is its own.
  check(
    "the Worker does not see the node's x-cell-scheme",
    tls.schemeHeader === null && tls.forwardedProto === 'https',
    tls,
  );
  const claimed = await ask(BEHIND, [['x-cell-scheme', 'https']]);
  check(
    'a client cannot name its scheme with x-cell-scheme',
    claimed.url === expected('http') && claimed.schemeHeader === null,
    claimed,
  );

  // 3. With no proxy named, the header is the client's and is not read.
  const bare = await ask(BARE, [['x-forwarded-proto', 'https']]);
  check(
    'with no proxy named: X-Forwarded-Proto https is not read',
    bare.url === expected('http'),
    bare,
  );
  const bareClaimed = await ask(BARE, [['x-cell-scheme', 'https']]);
  check(
    'with no proxy named: x-cell-scheme from a client changes nothing',
    bareClaimed.url === expected('http') && bareClaimed.schemeHeader === null,
    bareClaimed,
  );

  // 4. A body over Bun's default request limit, sent chunked as git sends a large push.
  const BYTES = 140 * 1024 * 1024;
  const sized = Bun.spawnSync([
    'bash',
    '-c',
    `head -c ${BYTES} /dev/zero | curl -s -w '\\n%{http_code}' -X POST -H 'host: ${host}' -H 'transfer-encoding: chunked' --data-binary @- http://127.0.0.1:${BEHIND + 100}/size`,
  ]);
  const [counted, status] = sized.stdout.toString().split(/\n(?=\d+$)/);
  check(
    'a request body of 140 MiB reaches the Worker whole',
    status === '200' &&
      (JSON.parse(counted as string) as { bytes: number }).bytes === BYTES,
    { status, counted },
  );
} catch (error) {
  check(
    'the drill ran to its end',
    false,
    error instanceof Error ? `${error.message}\n${error.stack}` : String(error),
  );
} finally {
  results.failures = failures;
  mkdirSync(dirname(values.out as string), { recursive: true });
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'request-scheme: all checks passed'
    : `request-scheme: ${failures.length} failed`,
);
process.exit(failures.length === 0 ? 0 : 1);
