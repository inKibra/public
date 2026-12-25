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
//     using zero-dependency AWS SigV4 (and optionally seals `BRIDGE_SECRET` into
//     the Cell environment in the same step).

import { createHash, createHmac } from 'node:crypto';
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
import { setSecrets } from './secrets';
import type { Store } from './store';

// ---- Pure-JS single-file ZIP writer (no external `zip` binary needed) -------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++)
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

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

export type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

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
  /** Shared HMAC secret; generated if omitted. */
  bridgeSecret?: string;
  /** Optional verified SES sender for `message.forward()`. */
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

function signLambdaRequest(
  creds: AwsCredentials,
  region: string,
  method: string,
  path: string,
  body: string,
): Record<string, string> {
  const host = `lambda.${region}.amazonaws.com`;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = createHash('sha256').update(body).digest('hex');
  const headers: Record<string, string> = {
    host,
    'x-amz-date': amzDate,
  };
  if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;
  if (body.length > 0) headers['content-type'] = 'application/json';
  const signedKeys = Object.keys(headers).sort();
  const canonicalHeaders = signedKeys
    .map((k) => `${k}:${headers[k]}\n`)
    .join('');
  const signedHeaders = signedKeys.join(';');
  const canonicalRequest = `${method}\n${path}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const scope = `${dateStamp}/${region}/lambda/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${createHash('sha256').update(canonicalRequest).digest('hex')}`;
  const hmac = (k: string | Buffer, d: string) =>
    createHmac('sha256', k).update(d).digest();
  const kSigning = hmac(
    hmac(hmac(hmac(`AWS4${creds.secretAccessKey}`, dateStamp), region), 'lambda'),
    'aws4_request',
  );
  const sig = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;
  return headers;
}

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

  const secret =
    options.bridgeSecret ??
    Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
  const { zip } = bundleSesBridge();
  const encodedFn = encodeURIComponent(options.functionName);
  const baseUrl = `https://lambda.${options.region}.amazonaws.com`;

  // 1. Upload zipped index.mjs
  const codePath = `/2015-03-31/functions/${encodedFn}/code`;
  const codeBody = JSON.stringify({
    ZipFile: Buffer.from(zip).toString('base64'),
  });
  const codeRes = await send(`${baseUrl}${codePath}`, {
    method: 'PUT',
    headers: signLambdaRequest(creds, options.region, 'PUT', codePath, codeBody),
    body: codeBody,
  });
  if (!codeRes.ok)
    throw new Error(
      `bridge ses deploy: Lambda UpdateFunctionCode failed (${codeRes.status}): ${(await codeRes.text()).slice(0, 400)}`,
    );
  const codeOut = (await codeRes.json()) as {
    CodeSize?: number;
    CodeSha256?: string;
    LastUpdateStatus?: string;
  };

  // 2. Wait for code update to settle before modifying configuration
  const cfgPath = `/2015-03-31/functions/${encodedFn}/configuration`;
  for (let i = 0; i < 20; i++) {
    const poll = await send(`${baseUrl}${cfgPath}`, {
      method: 'GET',
      headers: signLambdaRequest(creds, options.region, 'GET', cfgPath, ''),
    });
    if (poll.ok) {
      const state = (await poll.json()) as { LastUpdateStatus?: string };
      if (state.LastUpdateStatus !== 'InProgress') break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }

  // 3. Reconcile handler & environment variables
  const envVars: Record<string, string> = {
    BUCKET: options.bucket,
    RAW_PREFIX: options.rawPrefix ?? 'raw/',
    FLEET_URL: url.origin,
    BRIDGE_SECRET: secret,
    ...(options.forwardFrom ? { FORWARD_FROM: options.forwardFrom } : {}),
  };
  const cfgBody = JSON.stringify({
    Handler: 'index.handler',
    Timeout: options.timeout ?? 60,
    Environment: { Variables: envVars },
  });
  const cfgRes = await send(`${baseUrl}${cfgPath}`, {
    method: 'PUT',
    headers: signLambdaRequest(creds, options.region, 'PUT', cfgPath, cfgBody),
    body: cfgBody,
  });
  if (!cfgRes.ok)
    throw new Error(
      `bridge ses deploy: Lambda UpdateFunctionConfiguration failed (${cfgRes.status}): ${(await cfgRes.text()).slice(0, 400)}`,
    );

  // 4. Optionally seal the same secret into the Cell environment
  let sealedSeq: number | undefined;
  if (options.seal) {
    const secretName = options.seal.secretName ?? 'BRIDGE_SECRET';
    const sealed = await setSecrets(
      options.seal.store,
      options.seal.fleet,
      options.seal.deployment,
      options.seal.environment,
      { [secretName]: secret },
    );
    sealedSeq = sealed.seq;
  }

  return {
    functionName: options.functionName,
    region: options.region,
    fleetUrl: url.origin,
    bucket: options.bucket,
    rawPrefix: envVars.RAW_PREFIX,
    zipBytes: zip.byteLength,
    codeSha256: codeOut.CodeSha256 ?? null,
    ...(sealedSeq === undefined ? {} : { sealedSeq }),
  };
}
