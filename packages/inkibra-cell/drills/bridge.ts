// The Cloudflare bridge (cloudflare/bridge) between a real Workers runtime
// and a local fleet (docs/environments.md, "The Cloudflare bridge").
//
// The bridge Worker runs in workerd (Miniflare) with the bindings it has
// on Cloudflare: a `send_email` binding (Miniflare's writes each message
// to disk and enforces the allowed senders), the email trigger, and a
// queue it consumes. The `mail` Worker (fixtures/workers/mail.worker.ts)
// runs on a fleet of three nodes; its mailbox is a Durable Object.
//
//   1. Mail out: the mailbox sends through the bridge; the message
//      Cloudflare's binding was given is what the mailbox sent, and the
//      mailbox has the id Cloudflare answered. A sender Cloudflare does
//      not allow is refused, and the mailbox is told why.
//   2. Mail in: a message to the bridge's email trigger reaches the
//      Worker's `email()` and is in the mailbox; a rejection and a forward
//      it decides are carried out by the bridge.
//   3. Queue: messages on the bridge's queue reach the Worker's `queue()`;
//      one it sends back is delivered again.
//   4. A request to the fleet that the bridge did not sign is refused, and
//      so is a request to the bridge the fleet did not sign.
//
// (It lives beside the construct workload for Miniflare, which that
// package already depends on.)
//
// usage: bun drills/bridge.ts [--dir DIR] [--out FILE]

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Miniflare } from 'miniflare';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { initBridge } from '../cli/bridge';
import { setCapabilities } from '../cli/capabilities';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import {
  EMAIL_PATH,
  SEND_PATH,
  SIGNATURE_HEADER,
  sign,
} from '../cloudflare/bridge/signature';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/bridge' },
    out: { type: 'string', default: '/tmp/inkibra-cell/bridge.json' },
  },
});
const fleet = new Fleet(values.dir as string);
const FLEET = 'dev';
const BASE = 21140;
const NODES = 3;
const ports = Array.from({ length: NODES }, (_, i) => BASE + 2 + i * 2);
const BRIDGE_PORT = BASE + 70;
const DOMAIN = 'mail.example.com';
const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 900)}`}`,
  );
  if (!ok) failures.push(what);
}
const build = (args: string[]) => {
  const built = Bun.spawnSync([fleet.bun, 'build', ...args]);
  if (built.exitCode !== 0)
    throw new Error(`bun build ${args[0]}: ${built.stderr}`);
};

// The fleet, and the `mail` Worker on it.
const bucket = await fleet.bucket('cell-bridge', BASE);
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

const bridgeUrl = `http://127.0.0.1:${BRIDGE_PORT}`;
const mailBundle = join(fleet.dir, 'mail.js');
build([
  join(ROOT, 'celld-node/__tests__/fixtures/workers/mail.cell.ts'),
  '--target',
  'bun',
  '--outfile',
  mailBundle,
]);
const made = await createEnvironment(bucket.store, FLEET, 'mail', 'main', {
  switches: { effects: 'on' },
});
await waitForGeneration(bucket.store, FLEET, made.generation, {
  timeoutMs: 30_000,
  intervalMs: 100,
});
const deployed = await deploy({
  store: bucket.store,
  bundle: mailBundle,
  app: mailBundle,
  deployment: 'mail',
  environment: made.route.id,
  name: 'main',
  vars: {},
});
if (deployed.seq !== null)
  await waitForNodes(bucket.store, 'mail', made.route.id, deployed.seq, {
    timeoutMs: 60_000,
  });
const host = made.route.hostnames[0] as string;

// The fleet's public address, as the bridge reaches it: one node's app
// port, by the environment's hostname. (On Cloudflare `FLEET_URL` is the
// deployment's public URL; here a local proxy stands for the name.)
const fronts = ports.map((port) =>
  Bun.serve({
    hostname: '127.0.0.1',
    port: port + 300,
    fetch: (request) => {
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.set('host', host);
      return fetch(
        `http://127.0.0.1:${port + 100}${url.pathname}${url.search}`,
        { method: request.method, headers, body: request.body },
      );
    },
  }),
);
const fleetUrl = `http://127.0.0.1:${(ports[1] as number) + 300}`;

// `cell bridge init`: the secret, sealed into the environment, and what
// `wrangler deploy` would take (the bundle, the configuration, the secret).
const prepared = await initBridge({
  store: bucket.store,
  fleet: FLEET,
  deployment: 'mail',
  environment: made.route.id,
  fleetUrl,
  out: join(fleet.dir, 'bridge-worker'),
  queue: 'mail-delivery',
});
if (prepared.secret.seq !== null)
  await waitForNodes(bucket.store, 'mail', made.route.id, prepared.secret.seq, {
    timeoutMs: 60_000,
  });
const SECRET = readFileSync(prepared.secret.file, 'utf8');
// Mail out is the fleet's: the node sends to the bridge with the secret it holds.
await setCapabilities(
  bucket.store,
  FLEET,
  {
    mail: {
      providers: {
        bridge: { kind: 'bridge', url: bridgeUrl, secret: 'BRIDGE_SECRET' },
      },
    },
  },
  { BRIDGE_SECRET: SECRET },
);
const wrangler: {
  vars: { FLEET_URL: string };
  queues: { consumers: { queue: string }[] };
  send_email: { name: string }[];
} = await Bun.file(join(prepared.directory, 'wrangler.jsonc')).json();
log(
  `cell bridge init: ${JSON.stringify({ worker: prepared.worker, fleetUrl: prepared.fleetUrl, queue: prepared.queue, secret: prepared.secret.name })}`,
);

// The bridge, in workerd, with what that configuration binds on Cloudflare.
const bridgeBundle = join(prepared.directory, 'dist/bridge.js');
results.bridgeKiB = Math.round((Bun.file(bridgeBundle).size / 1024) * 10) / 10;
const mailDir = join(fleet.dir, 'miniflare');
const bridge = new Miniflare({
  modules: [
    {
      type: 'ESModule',
      path: 'bridge.js',
      contents: readFileSync(bridgeBundle, 'utf8'),
    },
  ],
  compatibilityDate: '2026-07-28',
  host: '127.0.0.1',
  port: BRIDGE_PORT,
  bindings: { FLEET_URL: wrangler.vars.FLEET_URL, BRIDGE_SECRET: SECRET },
  // Cloudflare sends only as an address of a domain set up for it.
  email: {
    send_email: [
      {
        name: wrangler.send_email[0]?.name ?? 'EMAIL',
        allowed_sender_addresses: [`box@${DOMAIN}`],
      },
    ],
  },
  queueProducers: {
    DELIVERIES: wrangler.queues.consumers[0]?.queue ?? 'mail-delivery',
  },
  queueConsumers: {
    [wrangler.queues.consumers[0]?.queue ?? 'mail-delivery']: {
      maxBatchSize: 5,
      maxBatchTimeout: 1,
      maxRetries: 3,
      retryDelay: 1,
    },
  },
  unsafeTriggerHandlers: true,
  defaultProjectTmpPath: mailDir,
});
await bridge.ready;

type Box = {
  sent: {
    n: number;
    recipient: string;
    messageId: string | null;
    refused: string | null;
  }[];
  received: { sender: string; subject: string; size: number }[];
  deliveries: { event: string; status: string; attempts: number }[];
};
async function web(
  node: number,
  path: string,
): Promise<{ status: number; body: Box }> {
  const started = Date.now();
  for (;;) {
    const response = await fetch(
      `http://127.0.0.1:${(ports[node % NODES] as number) + 100}${path}`,
      { headers: { host }, signal: AbortSignal.timeout(60_000) },
    );
    const text = await response.text();
    // An environment that has just arrived on a node is retried.
    if (response.status < 502 || Date.now() - started > 30_000)
      return {
        status: response.status,
        body: response.ok
          ? (JSON.parse(text) as Box)
          : ({ sent: [], received: [], deliveries: [] } as Box),
      };
    await Bun.sleep(300);
  }
}
/** Every message Miniflare's `send_email` binding was given, as text. */
function sentFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else found.push(readFileSync(path, 'utf8'));
    }
  };
  walk(mailDir);
  return found;
}
const inbound = (from: string, to: string, subject: string) =>
  bridge.dispatchFetch(
    `http://bridge/cdn-cgi/handler/email?${new URLSearchParams({ from, to, format: 'json' })}`,
    {
      method: 'POST',
      body: `From: Ann <${from}>\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@example.org>\r\nDate: Thu, 12 Nov 2026 12:00:00 +0000\r\n\r\nHello from outside.\r\n`,
    },
  );

try {
  // ---- 1: mail out --------------------------------------------------------------
  await web(0, `/send?n=1&to=${encodeURIComponent('ann@example.org')}`);
  await web(1, `/send?n=2&to=${encodeURIComponent('bob@example.org')}&raw=1`);
  await web(
    2,
    `/send?n=3&to=${encodeURIComponent('cat@example.org')}&from=stranger`,
  );
  const after = (await web(0, '/read')).body;
  const files = sentFiles();
  const structured = files.find((file) => file.includes('Message 1.'));
  const attachment = files.find((file) => file.includes('attached to 1'));
  const raw = files.find((file) => file.includes('Subject: raw 2'));
  log(
    `sent: ${JSON.stringify(after.sent)}; files the binding wrote: ${files.length}`,
  );
  check(
    "1 a mailbox on the fleet sends through the bridge: Cloudflare's binding is given the message, text, HTML and attachment",
    structured !== undefined &&
      files.some((file) => file.includes('<p>Message 1.</p>')) &&
      attachment !== undefined,
    { files: files.map((file) => file.slice(0, 80)) },
  );
  check(
    '1 the mailbox has the message id Cloudflare answered',
    typeof after.sent[0]?.messageId === 'string' &&
      (after.sent[0]?.messageId ?? '').includes('@') &&
      after.sent[0]?.refused === null,
    after.sent[0],
  );
  check(
    '1 a raw message goes through as it was written',
    raw !== undefined &&
      raw.includes('Raw 2.') &&
      after.sent[1]?.refused === null,
    { sent: after.sent[1], found: raw !== undefined },
  );
  check(
    '1 a sender Cloudflare does not allow is refused, and the mailbox is told why',
    (after.sent[2]?.refused ?? '').includes('not allowed') &&
      after.sent[2]?.messageId === null &&
      !files.some((file) => file.includes('Message 3.')),
    after.sent[2],
  );

  // ---- 2: mail in ---------------------------------------------------------------
  const accepted = await inbound(
    'ann@example.org',
    `box@${DOMAIN}`,
    'For the box',
  );
  const refused = await inbound(
    'ann@example.org',
    `nobody@${DOMAIN}`,
    'For nobody',
  );
  const forwarded = await inbound(
    'ann@example.org',
    `archive@${DOMAIN}`,
    'For the archive',
  );
  // What workerd saw the bridge's handler do with each message.
  type Outcome = {
    outcome: string;
    rejectReason?: string;
    forwards: { recipient: string }[];
  };
  const answers = (await Promise.all(
    [accepted, refused, forwarded].map((response) => response.json()),
  )) as Outcome[];
  const mailbox = (await web(2, '/read')).body;
  log(
    `inbound answers: ${JSON.stringify(answers)}; received: ${JSON.stringify(mailbox.received)}`,
  );
  check(
    "2 inbound mail reaches the Worker's email() on the fleet and is in its mailbox",
    JSON.stringify(
      mailbox.received.map((mail) => [mail.sender, mail.subject]),
    ) ===
      JSON.stringify([
        ['ann@example.org', 'For the box'],
        ['ann@example.org', 'For the archive'],
      ]) && mailbox.received.every((mail) => mail.size > 100),
    mailbox.received,
  );
  check(
    "2 a rejection the Worker decided is the bridge's answer to Cloudflare, and a forward is carried out",
    answers.every((answer) => answer.outcome === 'ok') &&
      answers[0]?.rejectReason === undefined &&
      answers[0]?.forwards.length === 0 &&
      answers[1]?.rejectReason === 'No such mailbox' &&
      JSON.stringify(
        answers[2]?.forwards.map((forward) => forward.recipient),
      ) === '["keeper@example.org"]',
    answers,
  );

  // ---- 3: the queue ---------------------------------------------------------------
  const producer = await bridge.getQueueProducer<{
    event: string;
    status: string;
    refuseFirst?: boolean;
  }>('DELIVERIES');
  for (let n = 1; n <= 6; n++)
    await producer.send({ event: `evt-${n}`, status: 'delivered' });
  await producer.send({
    event: 'evt-bounce',
    status: 'bounced',
    refuseFirst: true,
  });
  const queued = Date.now();
  let deliveries: Box['deliveries'] = [];
  while (Date.now() - queued < 60_000) {
    deliveries = (await web(0, '/read')).body.deliveries;
    if (deliveries.length === 7) break;
    await Bun.sleep(300);
  }
  check(
    "3 messages on the bridge's queue reach the Worker's queue() and are recorded",
    deliveries.length === 7 &&
      deliveries
        .filter((d) => d.status === 'delivered')
        .every((d) => d.attempts === 1),
    deliveries,
  );
  check(
    '3 a message the Worker sent back is delivered again',
    deliveries.find((d) => d.event === 'evt-bounce')?.attempts === 2,
    deliveries.find((d) => d.event === 'evt-bounce'),
  );
  results.queueMs = Date.now() - queued;

  // ---- 4: only each other ---------------------------------------------------------
  const node = `http://127.0.0.1:${(ports[0] as number) + 100}`;
  const target = `${EMAIL_PATH}?${new URLSearchParams({ from: 'mallory@example.org', to: `box@${DOMAIN}` })}`;
  const forgedBody = new TextEncoder().encode(
    'From: mallory@example.org\r\nSubject: Forged\r\n\r\nx\r\n',
  );
  const unsigned = await fetch(`${node}${target}`, {
    method: 'POST',
    headers: { host },
    body: forgedBody,
  });
  const wrongKey = await fetch(`${node}${target}`, {
    method: 'POST',
    headers: {
      host,
      [SIGNATURE_HEADER]: await sign(
        'not-the-secret',
        'POST',
        target,
        forgedBody,
      ),
    },
    body: forgedBody,
  });
  const signed = await fetch(`${node}${target}`, {
    method: 'POST',
    headers: {
      host,
      [SIGNATURE_HEADER]: await sign(SECRET, 'POST', target, forgedBody),
    },
    body: forgedBody,
  });
  const sendBody = new TextEncoder().encode(
    JSON.stringify({
      message: {
        from: `box@${DOMAIN}`,
        to: ['x@example.org'],
        subject: 'Forged send',
        text: 'x',
      },
    }),
  );
  const toBridge = await bridge.dispatchFetch(`http://bridge${SEND_PATH}`, {
    method: 'POST',
    body: sendBody,
  });
  const end = (await web(1, '/read')).body;
  check(
    '4 the fleet refuses a delivery the bridge did not sign, and takes one it did',
    unsigned.status === 401 &&
      wrongKey.status === 401 &&
      signed.status === 200 &&
      end.received.filter((mail) => mail.subject === 'Forged').length === 1,
    {
      unsigned: unsigned.status,
      wrongKey: wrongKey.status,
      signed: signed.status,
      received: end.received,
    },
  );
  check(
    '4 the bridge refuses a send the fleet did not sign',
    toBridge.status === 401 &&
      !sentFiles().some((file) => file.includes('Forged send')),
    { status: toBridge.status },
  );
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  await bridge.dispose().catch(() => {});
  for (const front of fronts) void front.stop(true);
  fleet.stop();
}
log(
  failures.length === 0
    ? 'bridge: all checks passed'
    : `bridge: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
