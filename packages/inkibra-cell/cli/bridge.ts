// `cell bridge init`: prepares the Cloudflare bridge (cloudflare/bridge)
// for one environment (docs/environments.md, "The Cloudflare bridge").
//
// It makes the secret the bridge and the environment share, seals it into
// the environment's secrets, and writes what `wrangler deploy` needs into
// a directory: the bridge's bundle, its Wrangler configuration, and the
// secret for `wrangler secret put`. Deploying the Worker and pointing
// Email Routing and Email Sending at it are done in the Cloudflare
// account, with its own credentials: this command prints those steps and
// does none of them.

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setSecrets } from './secrets';
import type { Store } from './store';

export type BridgeInit = {
  store: Store;
  fleet: string;
  deployment: string;
  /** The environment's id. */
  environment: string;
  /** The deployment's public URL, as Cloudflare reaches it. */
  fleetUrl: string;
  out: string;
  /** The Worker's name in the Cloudflare account. */
  name?: string;
  /** A Queue the bridge consumes and delivers to the Worker's `queue()` (Email Sending's delivery events). */
  queue?: string;
  /** The secret's name in the environment (`BRIDGE_SECRET`). */
  secretName?: string;
};

export async function initBridge(options: BridgeInit) {
  const url = new URL(options.fleetUrl);
  if (
    url.protocol !== 'https:' &&
    url.hostname !== '127.0.0.1' &&
    url.hostname !== 'localhost'
  )
    throw new Error(
      'bridge init: --fleet-url is an https URL (the bridge sends mail to it)',
    );
  const name = options.name ?? 'cell-bridge';
  const secretName = options.secretName ?? 'BRIDGE_SECRET';
  mkdirSync(join(options.out, 'dist'), { recursive: true });

  const built = Bun.spawnSync([
    process.execPath,
    'build',
    join(import.meta.dir, '../cloudflare/bridge/worker.ts'),
    '--format',
    'esm',
    '--external',
    'cloudflare:email',
    '--outfile',
    join(options.out, 'dist/bridge.js'),
  ]);
  if (built.exitCode !== 0)
    throw new Error(`bridge init: bundling the bridge failed: ${built.stderr}`);

  // 32 random bytes: only the environment and the Cloudflare Worker hold it.
  const secret = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString('base64url');
  const sealed = await setSecrets(
    options.store,
    options.fleet,
    options.deployment,
    options.environment,
    { [secretName]: secret },
  );
  const secretFile = join(options.out, 'bridge-secret');
  writeFileSync(secretFile, secret, { mode: 0o600 });
  chmodSync(secretFile, 0o600);

  const wrangler = {
    name,
    main: 'dist/bridge.js',
    compatibility_date: '2026-07-28',
    workers_dev: true,
    vars: { FLEET_URL: url.origin },
    send_email: [{ name: 'EMAIL' }],
    ...(options.queue === undefined
      ? {}
      : {
          queues: {
            consumers: [
              {
                queue: options.queue,
                max_batch_size: 10,
                max_batch_timeout: 5,
              },
            ],
          },
        }),
  };
  writeFileSync(
    join(options.out, 'wrangler.jsonc'),
    `${JSON.stringify(wrangler, null, 2)}\n`,
  );

  return {
    directory: options.out,
    worker: name,
    fleetUrl: url.origin,
    secret: {
      name: secretName,
      sealedInto: `${options.deployment}/${options.environment}`,
      seq: sealed.seq,
      file: secretFile,
    },
    ...(options.queue === undefined ? {} : { queue: options.queue }),
    next: [
      `cd ${options.out}`,
      `wrangler secret put BRIDGE_SECRET < bridge-secret && rm bridge-secret`,
      'wrangler deploy',
      'Email Routing: route the addresses to this Worker. Email Sending: the sending domain is set up for it.',
      ...(options.queue === undefined
        ? []
        : [
            `Queues: create ${options.queue} and subscribe it to the domain's email sending events.`,
          ]),
      `Mail out is the fleet's: cell capabilities set --fleet ${options.fleet} with mail.providers.<name> = { kind: 'bridge', url: 'https://${name}.<account>.workers.dev', secret: '${secretName}' } and the value from bridge-secret (the nodes hold it)`,
      `In the Worker on Cell: worker(module, { bridge: { secret: '${secretName}' }, secrets: ['${secretName}'], bindings: { EMAIL: { $binding: 'send-email', provider: '<name>' } } })   (the secret checks what the bridge delivers in)`,
    ],
  };
}
