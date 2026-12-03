// Where a Worker's code may send, on a local fleet of three nodes
// (docs/environments.md, "Outbound"). The peers are servers the drill
// runs on this machine, so every one is a private address.
//
//   1. A handler reaches a host its Worker names: a streamed answer arrives
//      in pieces, and a 3 MiB upload goes whole.
//   2. `https://` is a tunnel: the TLS is the Worker's own, end to end.
//   3. A host the Worker does not name is refused, and the peer never
//      hears of it.
//   4. A cloud's metadata server is refused, by address and by name, though
//      the Worker names it.
//   5. A Worker that may send `any`where cannot reach a private address
//      (it is not named); one that declares nothing sends nowhere.
//   6. The process has no network of its own.
//   7. A Durable Object: the same rules by its namespace. One that reads a
//      streamed answer's first piece and cancels the rest goes on running.
//   8. An environment narrows it: effects off refuses everything but the
//      hosts it allows.
//
// usage: bun drills/outbound.ts [--dir DIR] [--out FILE]

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { main } from '../cli/cell';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { cloudflareOnCell } from '../cloudflare/plugin';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/outbound' },
    out: { type: 'string', default: '/tmp/inkibra-cell/outbound.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21860;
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

// ---- the peers --------------------------------------------------------------------------
const sh = (command: string[]) => {
  const ran = Bun.spawnSync(command, { cwd: fleet.dir });
  if (ran.exitCode !== 0)
    throw new Error(`${command.join(' ')}: ${ran.stderr}`);
};
sh([
  'openssl',
  'req',
  '-x509',
  '-newkey',
  'rsa:2048',
  '-nodes',
  '-keyout',
  'ca.key',
  '-out',
  'ca.pem',
  '-days',
  '2',
  '-subj',
  '/CN=cell drill authority',
]);
sh([
  'openssl',
  'req',
  '-newkey',
  'rsa:2048',
  '-nodes',
  '-keyout',
  'peer.key',
  '-out',
  'peer.csr',
  '-subj',
  '/CN=localhost',
]);
writeFileSync(
  join(fleet.dir, 'peer.ext'),
  'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n',
);
sh([
  'openssl',
  'x509',
  '-req',
  '-in',
  'peer.csr',
  '-CA',
  'ca.pem',
  '-CAkey',
  'ca.key',
  '-CAcreateserial',
  '-out',
  'peer.pem',
  '-days',
  '2',
  '-extfile',
  'peer.ext',
]);
const heard: Record<string, string[]> = { named: [], secure: [], unnamed: [] };
const peer = (name: string, port: number, tls: boolean) =>
  Bun.serve({
    port,
    hostname: '127.0.0.1',
    ...(tls
      ? {
          tls: {
            key: Bun.file(join(fleet.dir, 'peer.key')),
            cert: Bun.file(join(fleet.dir, 'peer.pem')),
          },
        }
      : {}),
    async fetch(request) {
      const url = new URL(request.url);
      heard[name]?.push(`${request.method} ${url.pathname}`);
      if (url.pathname === '/stream')
        // Five pieces, 200 ms apart.
        return new Response(
          new ReadableStream({
            async start(controller) {
              for (let n = 0; n < 5; n++) {
                controller.enqueue(new TextEncoder().encode(`piece ${n}\n`));
                await Bun.sleep(200);
              }
              controller.close();
            },
          }),
        );
      if (request.method === 'POST')
        return new Response(
          `took ${(await request.arrayBuffer()).byteLength} bytes`,
        );
      return new Response(`hello from ${name}`);
    },
  });
const named = peer('named', BASE + 90, false);
const secure = peer('secure', BASE + 91, true);
const unnamed = peer('unnamed', BASE + 92, false);
const NAMED = `127.0.0.1:${named.port}`;
// Named with them: the metadata server's address and name, which naming does not open.
const HOSTS = [
  NAMED,
  `localhost:${secure.port}`,
  '169.254.169.254',
  'metadata.google.internal',
];

// ---- the fleet -----------------------------------------------------------------------------
const bucket = await fleet.bucket('cell-outbound', BASE);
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
    // FETCH=whole: the node sends a cell's requests itself, as it did.
    ...(process.env.FETCH === 'whole'
      ? { env: { INKIBRA_CELL_FETCH: 'whole' } }
      : {}),
  });
Object.assign(process.env, {
  AWS_ACCESS_KEY_ID: bucket.key,
  AWS_SECRET_ACCESS_KEY: bucket.secret,
  AWS_REGION: 'us-east-1',
});

const hosts: Record<string, string> = {};
async function worker(deployment: string, outbound: unknown) {
  const built = await Bun.build({
    entrypoints: [
      join(ROOT, 'celld-node/__tests__/fixtures/workers/egress.cell.ts'),
    ],
    outdir: join(fleet.dir, deployment),
    target: 'bun',
    define: {
      __OUTBOUND__: JSON.stringify(outbound),
      __HOSTS__: JSON.stringify(HOSTS),
      __CA__: JSON.stringify(readFileSync(join(fleet.dir, 'ca.pem'), 'utf8')),
    },
    plugins: [cloudflareOnCell],
  });
  if (!built.success)
    throw new AggregateError(built.logs, 'bundling egress.cell.ts failed');
  const bundle = built.outputs[0]?.path as string;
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
  hosts[deployment] = made.route.hostnames[0] as string;
}
type Sent = {
  status?: number;
  bytes?: number;
  text?: string;
  arrived?: number[];
  refused?: string;
  interfaces?: string[];
  direct?: string;
  cancelled?: boolean;
  process?: string;
};
async function web(
  node: number,
  deployment: string,
  path: string,
  body?: unknown,
): Promise<Sent> {
  for (const started = Date.now(); ; await Bun.sleep(300)) {
    const response = await fetch(
      `http://127.0.0.1:${(ports[node % NODES] as number) + 100}${path}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: { host: hosts[deployment] as string },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      },
    ).catch(() => undefined);
    if (response !== undefined && response.status < 500)
      return (await response.json()) as Sent;
    if (Date.now() - started > 60_000)
      throw new Error(`${path}: ${response?.status ?? 'no answer'}`);
  }
}
const send = (
  node: number,
  deployment: string,
  url: string,
  more: object = {},
) => web(node, deployment, '/send', { url, ...more });
const from = (
  deployment: string,
  namespace: string,
  url: string,
  more: object = {},
) => web(0, deployment, `/object?namespace=${namespace}`, { url, ...more });

try {
  await worker('named', { hosts: HOSTS });
  await worker('anywhere', 'any');
  await worker('nowhere', null);

  // ---- 1: a host the Worker names -----------------------------------------------------
  const plain = await Promise.all(
    [0, 1, 2].map((node) => send(node, 'named', `http://${NAMED}/hello`)),
  );
  const streamed = await send(0, 'named', `http://${NAMED}/stream`);
  const uploaded = await send(1, 'named', `http://${NAMED}/upload`, {
    upload: 3 * 1024 * 1024,
  });
  const spread = (streamed.arrived?.at(-1) ?? 0) - (streamed.arrived?.[0] ?? 0);
  check(
    '1 a handler on each node reaches a host its Worker names; an answer streamed over a second arrives in pieces as it is sent, and a 3 MiB upload goes whole',
    plain.every(
      (sent) => sent.status === 200 && sent.text === 'hello from named',
    ) &&
      streamed.status === 200 &&
      streamed.text === 'piece 0\npiece 1\npiece 2\npiece 3\npiece 4\n' &&
      (streamed.arrived?.length ?? 0) >= 4 &&
      spread >= 600 &&
      uploaded.text === `took ${3 * 1024 * 1024} bytes`,
    { plain, streamed, uploaded },
  );
  results.streamedPiecesMs = streamed.arrived;

  // ---- 2: https ---------------------------------------------------------------------------
  const tls = await send(2, 'named', `https://localhost:${secure.port}/hello`);
  check(
    "2 https to a host it names: the node connects, and the TLS is the Worker's own with the peer",
    tls.status === 200 && tls.text === 'hello from secure',
    tls,
  );

  // ---- 3: a host it does not name ---------------------------------------------------------------
  const other = await send(
    0,
    'named',
    `http://127.0.0.1:${unnamed.port}/hello`,
  );
  const otherTls = await send(1, 'named', `https://example.com/`);
  check(
    '3 a host the Worker does not name is refused, by http and by https, with the reason; the peer hears nothing',
    String(other.refused).includes("not among this Worker's outbound hosts") &&
      String(otherTls.refused).includes(
        "not among this Worker's outbound hosts",
      ) &&
      heard.unnamed?.length === 0,
    { other, otherTls, heard: heard.unnamed },
  );

  // ---- 4: the metadata server -------------------------------------------------------------------------
  const byAddress = await send(
    0,
    'named',
    'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
  );
  const byName = await send(
    1,
    'named',
    'http://metadata.google.internal/computeMetadata/v1/',
  );
  check(
    "4 a cloud's metadata server is refused by its address and by its name, though the Worker names both",
    String(byAddress.refused).includes('link-local') &&
      String(byName.refused).includes('metadata server'),
    { byAddress, byName },
  );

  // ---- 5: any, and nothing -----------------------------------------------------------------------------
  const broad = await send(0, 'anywhere', `http://${NAMED}/hello`);
  const broadMetadata = await send(1, 'anywhere', 'http://169.254.169.254/');
  const none = await send(2, 'nowhere', `http://${NAMED}/hello`);
  check(
    "5 a Worker that may send anywhere does not reach this machine's own network or the metadata server; one that declares nothing sends nowhere",
    String(broad.refused).includes('naming the host itself') &&
      String(broadMetadata.refused).includes('link-local') &&
      String(none.refused).includes('declares no outbound hosts'),
    { broad, broadMetadata, none },
  );

  // ---- 6: no network of its own ----------------------------------------------------------------------------
  const own = await Promise.all(
    [0, 1, 2].map((node) => web(node, 'named', `/own-network?to=${NAMED}`)),
  );
  check(
    "6 the process has only a loopback of its own: without the node's proxy, a request to the host it may reach through the node goes nowhere",
    own.every(
      (sent) =>
        JSON.stringify(sent.interfaces) === '["lo"]' &&
        String(sent.direct).startsWith('refused'),
    ),
    own,
  );

  // ---- 7: a Durable Object ----------------------------------------------------------------------------------
  const objectNamed = await from('named', 'named', `http://${NAMED}/hello`);
  const objectTls = await from(
    'named',
    'named',
    `https://localhost:${secure.port}/hello`,
  );
  const objectBroad = await from('named', 'anywhere', `http://${NAMED}/hello`);
  const objectMetadata = await from(
    'named',
    'anywhere',
    'http://169.254.169.254/',
  );
  const objectNamedMetadata = await from(
    'named',
    'named',
    'http://metadata.google.internal/',
  );
  check(
    "7 a Durable Object by its namespace's rules: a named host is reached; under `any` this machine's network is not; the metadata server never",
    objectNamed.text === 'hello from named' &&
      String(objectBroad.refused).includes('naming the host itself') &&
      String(objectMetadata.refused).includes('link-local') &&
      String(objectNamedMetadata.refused).includes('metadata server'),
    {
      objectNamed,
      objectTls,
      objectBroad,
      objectMetadata,
      objectNamedMetadata,
    },
  );

  // ---- 7b: what a Durable Object's request and answer cost, and whether they stream ---------------------------
  const objectStream = await from('named', 'named', `http://${NAMED}/stream`);
  const objectSpread =
    (objectStream.arrived?.at(-1) ?? 0) - (objectStream.arrived?.[0] ?? 0);
  const timed = async (url: string) => {
    const took: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      const started = performance.now();
      await from('named', 'named', url);
      took.push(performance.now() - started);
    }
    took.sort((a, b) => a - b);
    return Number((took[20] as number).toFixed(2));
  };
  const STREAMED = process.env.FETCH !== 'whole';
  results.objectFetch = {
    how: STREAMED ? 'streamed' : 'whole',
    pieces: objectStream.arrived?.length,
    spreadMs: objectSpread,
    httpMedianMs: await timed(`http://${NAMED}/hello`),
    httpsMedianMs: await timed(`https://localhost:${secure.port}/hello`),
  };
  log(
    `a Durable Object's fetch: timings ${JSON.stringify(results.objectFetch)}`,
  );
  check(
    STREAMED
      ? "7 a Durable Object's answer streamed over a second arrives in pieces as it is sent (its fetch is Bun's own, through its process's proxy)"
      : "7 a Durable Object's answer streamed over a second arrives whole (the node sends its fetch)",
    objectStream.text?.startsWith('piece') === true ||
      objectStream.bytes !== undefined
      ? STREAMED
        ? objectSpread >= 600 && (objectStream.arrived?.length ?? 0) >= 3
        : objectSpread < 300
      : false,
    objectStream,
  );

  // ---- 7c: a stream left part-read ---------------------------------------------------------------------------
  const left = await from('named', 'named', `http://${NAMED}/stream`, {
    firstOnly: true,
  });
  await Bun.sleep(1500); // the rest of the pieces arrive, after the cancel
  const after = await from('named', 'named', `http://${NAMED}/hello`);
  check(
    '7 a Durable Object that cancels a streamed answer after its first piece goes on running (pieces that arrive after are dropped)',
    left.cancelled === true &&
      after.status === 200 &&
      after.process === left.process,
    { left, after },
  );

  // ---- 8: the environment narrows ----------------------------------------------------------------------------
  const cell = (...command: string[]) =>
    main([
      ...command,
      '--deployment',
      'named',
      '--fleet',
      FLEET,
      '--env',
      'main',
      '--store',
      `s3://${bucket.bucket}`,
      '--endpoint',
      bucket.endpoint,
    ]);
  await cell('env', 'set', '--effects', 'off');
  const off = async () => send(0, 'named', `http://${NAMED}/hello`);
  let held = await off();
  for (
    const started = Date.now();
    held.refused === undefined && Date.now() - started < 20_000;
    held = await off()
  )
    await Bun.sleep(300);
  await cell(
    'env',
    'set',
    '--effects',
    'off',
    '--effects-allow',
    `localhost:${secure.port}`,
  );
  const allowed = async () =>
    send(1, 'named', `https://localhost:${secure.port}/hello`);
  let through = await allowed();
  for (
    const started = Date.now();
    through.status !== 200 && Date.now() - started < 20_000;
    through = await allowed()
  )
    await Bun.sleep(300);
  // (Each node hears of the switch in its own time: this one is asked until it has.)
  const elsewhere = async () => send(2, 'named', `http://${NAMED}/hello`);
  let stillHeld = await elsewhere();
  for (
    const started = Date.now();
    stillHeld.refused === undefined && Date.now() - started < 20_000;
    stillHeld = await elsewhere()
  )
    await Bun.sleep(300);
  check(
    "8 with the environment's effects off a handler sends nothing; with one host allowed it reaches that host and no other the Worker names",
    String(held.refused).includes('effects are off') &&
      through.status === 200 &&
      String(stillHeld.refused).includes('effects are off'),
    { held, through, stillHeld },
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
  for (const server of [named, secure, unnamed]) server.stop(true);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'outbound: all checks passed'
    : `outbound: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
