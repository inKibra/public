// `cell bridge ses init|deploy`: first-class AWS SES inbound bridge tooling for
// inKibra Cell (symmetric with `cell bridge init` for Cloudflare Email Routing).
//
//   - `bundleSesBridge()`: bundles `cloudflare/bridge/ses.ts` into a minified ESM
//     `index.mjs` and packs it into a zero-dependency ZIP archive (pure zlib + CRC32).
//   - `initSesBridge()`: seals a fresh 32-byte `BRIDGE_SECRET` into a Cell
//     environment and writes `dist/index.mjs`, `ses-bridge.zip`, and `bridge-secret`
//     (0600) for Pulumi (`aws/ses-inbound.ts`) or `cell bridge ses deploy`.
//   - `deploySesBridge()`: bundles `cloudflare/bridge/ses.ts` and reconciles an
//     existing AWS Lambda (`UpdateFunctionCode` + `UpdateFunctionConfiguration`)
//     (and optionally seals `BRIDGE_SECRET` into the Cell environment in the
//     same step). What the function has and the command does not name stays.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { type AwsCredentials, crc32, signHeaders } from '../cloudflare/ai/aws';
import { setSecrets } from './secrets';
import type { Store } from './store';

// ---- Pure-JS single-file ZIP writer (no external `zip` binary needed) -------------------

/** Pack a single file into a standards-compliant Deflate ZIP archive. */
export function buildSingleFileZip(
  filename: string,
  content: Uint8Array,
): Uint8Array {
  const nameBytes = new TextEncoder().encode(filename);
  const compressed = new Uint8Array(deflateRawSync(content));
  const crc = crc32(content);

  // Local file header (30 bytes + filename)
  const local = new Uint8Array(30 + nameBytes.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true); // signature
  lv.setUint16(4, 20, true); // version needed (2.0)
  lv.setUint16(6, 0, true); // flags
  lv.setUint16(8, 8, true); // method: deflate
  lv.setUint16(10, 0, true); // mod time
  lv.setUint16(12, 0x5421, true); // mod date (deterministic)
  lv.setUint32(14, crc, true);
  lv.setUint32(18, compressed.length, true);
  lv.setUint32(22, content.length, true);
  lv.setUint16(26, nameBytes.length, true);
  lv.setUint16(28, 0, true); // extra len
  local.set(nameBytes, 30);

  // Central directory header (46 bytes + filename)
  const cdOffset = local.length + compressed.length;
  const cd = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(cd.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 0x0314, true); // made by Unix / 2.0
  cv.setUint16(6, 20, true);
  cv.setUint16(8, 0, true);
  cv.setUint16(10, 8, true);
  cv.setUint16(12, 0, true);
  cv.setUint16(14, 0x5421, true);
  cv.setUint32(16, crc, true);
  cv.setUint32(20, compressed.length, true);
  cv.setUint32(24, content.length, true);
  cv.setUint16(28, nameBytes.length, true);
  cv.setUint16(30, 0, true);
  cv.setUint16(32, 0, true);
  cv.setUint16(34, 0, true);
  cv.setUint16(36, 0, true);
  cv.setUint32(38, 0o100644 << 16, true); // regular file rw-r--r--
  cv.setUint32(42, 0, true); // local header offset
  cd.set(nameBytes, 46);

  // End of central directory (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, cd.length, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, 0, true);

  const out = new Uint8Array(
    local.length + compressed.length + cd.length + eocd.length,
  );
  let off = 0;
  out.set(local, off);
  off += local.length;
  out.set(compressed, off);
  off += compressed.length;
  out.set(cd, off);
  off += cd.length;
  out.set(eocd, off);
  return out;
}

/** Bundle `cloudflare/bridge/ses.ts` to minified Node ESM (`index.mjs`) + ZIP archive. */
export function bundleSesBridge(): { code: string; zip: Uint8Array } {
  const dir = mkdtempSync(join(tmpdir(), 'cell-ses-bridge-'));
  try {
    const outFile = join(dir, 'index.mjs');
    const built = Bun.spawnSync([
      process.execPath,
      'build',
      join(import.meta.dir, '../cloudflare/bridge/ses.ts'),
      '--target',
      'node',
      '--format',
      'esm',
      '--minify',
      '--outfile',
      outFile,
    ]);
    if (built.exitCode !== 0)
      throw new Error(
        `bridge ses: bundling cloudflare/bridge/ses.ts failed: ${built.stderr.toString()}`,
      );
    const code = readFileSync(outFile, 'utf8');
    const zip = buildSingleFileZip('index.mjs', new TextEncoder().encode(code));
    return { code, zip };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validateFleetUrl(fleetUrl: string): URL {
  const url = new URL(fleetUrl);
  if (
    url.protocol !== 'https:' &&
    url.hostname !== '127.0.0.1' &&
    url.hostname !== 'localhost'
  )
    throw new Error(
      'bridge ses: --fleet-url must be an https URL (the SES Lambda posts mail to it)',
    );
  return url;
}

// ---- `cell bridge ses init` -------------------------------------------------------------

export type SesBridgeInit = {
  store: Store;
  fleet: string;
  deployment: string;
  /** The environment's id. */
  environment: string;
  /** The deployment's public URL, as AWS Lambda reaches it. */
  fleetUrl: string;
  out: string;
  /** S3 bucket where SES writes raw MIME (for printed deploy hint). */
  bucket?: string;
  /** Secret name in the Cell environment (default `BRIDGE_SECRET`). */
  secretName?: string;
};

export async function initSesBridge(options: SesBridgeInit) {
  const url = validateFleetUrl(options.fleetUrl);
  const secretName = options.secretName ?? 'BRIDGE_SECRET';
  mkdirSync(join(options.out, 'dist'), { recursive: true });

  const { code, zip } = bundleSesBridge();
  const bundleFile = join(options.out, 'dist/index.mjs');
  const zipFile = join(options.out, 'ses-bridge.zip');
  writeFileSync(bundleFile, code);
  writeFileSync(zipFile, zip);

  const secret = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString('hex');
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

  return {
    bundle: bundleFile,
    zip: zipFile,
    zipBytes: zip.byteLength,
    secretFile,
    secretName,
    sealedSeq: sealed.seq,
    next: [
      `Use aws/ses-inbound.ts (sesInboundBridge) with lambdaZipPath: "${zipFile}" and fleetUrl: "${url.origin}"`,
      `Or update an existing Lambda directly: bunx cell bridge ses deploy --function ses-inbound-handler --fleet-url ${url.origin} --bucket ${options.bucket ?? '<ses-raw-bucket>'} --secret-file ${secretFile}`,
    ],
  };
}

// ---- `cell bridge ses deploy` -----------------------------------------------------------

export type SesBridgeDeploy = {
  /** Existing AWS Lambda function name (e.g. `ses-inbound-handler`). */
  functionName: string;
  /** AWS region where the Lambda & SES live (e.g. `us-west-2`). */
  region: string;
  /** Public base URL of the Cell Worker (e.g. `https://work.example.com`). */
  fleetUrl: string;
  /** S3 bucket where SES writes `raw/<messageId>`. */
  bucket: string;
  /** S3 object key prefix (default `raw/`). */
  rawPrefix?: string;
  /** Shared HMAC secret. Omitted, the function's own; with `seal`, a new one when it has none. */
  bridgeSecret?: string;
  /** Optional verified SES sender for `message.forward()`. Omitted, the function's own. */
  forwardFrom?: string;
  /** Lambda timeout in seconds (default `60`). */
  timeout?: number;
  /** Optional Cell environment to seal the same secret into atomically. */
  seal?: {
    store: Store;
    fleet: string;
    deployment: string;
    environment: string;
    secretName?: string;
  };
  /** AWS credentials (default `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`). */
  credentials?: AwsCredentials;
  fetch?: typeof fetch;
};

/** What Lambda answers of a function's configuration, as far as it is read here. */
type LambdaConfiguration = {
  LastUpdateStatus?: string;
  LastUpdateStatusReason?: string;
  Environment?: {
    Variables?: Record<string, string>;
    /** Lambda could not read them (the key that encrypts them, for one). */
    Error?: { ErrorCode?: string; Message?: string };
  };
};

export async function deploySesBridge(options: SesBridgeDeploy) {
  const url = validateFleetUrl(options.fleetUrl);
  const send = options.fetch ?? fetch;
  const creds: AwsCredentials = options.credentials ?? {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
    ...(process.env.AWS_SESSION_TOKEN
      ? { sessionToken: process.env.AWS_SESSION_TOKEN }
      : {}),
  };
  if (!creds.accessKeyId || !creds.secretAccessKey)
    throw new Error(
      'bridge ses deploy: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are required',
    );
  const lambda = async (
    action: string,
    method: 'GET' | 'PUT',
    path: 'code' | 'configuration',
    input?: unknown,
  ): Promise<unknown> => {
    const target = new URL(
      `https://lambda.${options.region}.amazonaws.com/2015-03-31/functions/${encodeURIComponent(options.functionName)}/${path}`,
    );
    const body = input === undefined ? '' : JSON.stringify(input);
    const headers = signHeaders(
      creds,
      options.region,
      'lambda',
      method,
      target,
      input === undefined ? {} : { 'content-type': 'application/json' },
      body,
    );
    delete headers.host;
    const response = await send(target.href, {
      method,
      headers,
      ...(input === undefined ? {} : { body }),
    });
    if (!response.ok)
      throw new Error(
        `bridge ses deploy: Lambda ${action} failed (${response.status}): ${(await response.text()).slice(0, 400)}`,
      );
    return response.json();
  };

  // 1. What the function has. An update of its environment replaces all of it.
  const before = (await lambda(
    'GetFunctionConfiguration',
    'GET',
    'configuration',
  )) as LambdaConfiguration;
  const unread = before.Environment?.Error;
  if (unread !== undefined)
    throw new Error(
      `bridge ses deploy: Lambda could not read ${options.functionName}'s environment, which an update would replace: ${unread.ErrorCode ?? ''} ${unread.Message ?? ''}`,
    );
  const kept = before.Environment?.Variables ?? {};
  let secret = options.bridgeSecret ?? kept.BRIDGE_SECRET;
  if (!secret) {
    // One made here that the fleet is not given has every message refused.
    if (options.seal === undefined)
      throw new Error(
        `bridge ses deploy: ${options.functionName} has no BRIDGE_SECRET: give the fleet's (--secret-file), or name the environment to seal a new one into (--deployment, --fleet, --env, --store)`,
      );
    secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
      'hex',
    );
  }

  // 2. The fleet's side first: nothing has changed in AWS if this fails. When
  // AWS fails after it, the same command again (with the secret) mends both.
  const { zip } = bundleSesBridge();
  let sealedSeq: number | null | undefined;
  if (options.seal) {
    const sealed = await setSecrets(
      options.seal.store,
      options.seal.fleet,
      options.seal.deployment,
      options.seal.environment,
      { [options.seal.secretName ?? 'BRIDGE_SECRET']: secret },
    );
    sealedSeq = sealed.seq;
  }

  // 3. The code. Lambda takes one update at a time, and says later whether it took it.
  const settled = async (update: string) => {
    for (let tries = 0; ; tries++) {
      const state = (await lambda(
        'GetFunctionConfiguration',
        'GET',
        'configuration',
      )) as LambdaConfiguration;
      if (state.LastUpdateStatus === 'Failed' || tries === 60)
        throw new Error(
          `bridge ses deploy: the ${update} update did not settle: ${state.LastUpdateStatusReason ?? state.LastUpdateStatus}`,
        );
      if (state.LastUpdateStatus !== 'InProgress') return;
      await Bun.sleep(1000);
    }
  };
  const code = (await lambda('UpdateFunctionCode', 'PUT', 'code', {
    ZipFile: Buffer.from(zip).toString('base64'),
  })) as { CodeSha256?: string };
  await settled('code');

  // 4. The handler and the environment.
  const rawPrefix = options.rawPrefix ?? kept.RAW_PREFIX ?? 'raw/';
  await lambda('UpdateFunctionConfiguration', 'PUT', 'configuration', {
    Handler: 'index.handler',
    Timeout: options.timeout ?? 60,
    Environment: {
      Variables: {
        ...kept,
        BUCKET: options.bucket,
        RAW_PREFIX: rawPrefix,
        FLEET_URL: url.origin,
        BRIDGE_SECRET: secret,
        ...(options.forwardFrom ? { FORWARD_FROM: options.forwardFrom } : {}),
      },
    },
  });
  await settled('configuration');

  return {
    functionName: options.functionName,
    region: options.region,
    fleetUrl: url.origin,
    bucket: options.bucket,
    rawPrefix,
    zipBytes: zip.byteLength,
    codeSha256: code.CodeSha256 ?? null,
    ...(sealedSeq === undefined ? {} : { sealedSeq }),
  };
}
