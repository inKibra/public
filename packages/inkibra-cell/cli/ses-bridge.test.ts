import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { createEnvironment, initFleet } from './environments';
import { generateFleetKey, putFleetKey } from './secrets';
import {
  buildSingleFileZip,
  bundleSesBridge,
  deploySesBridge,
  initSesBridge,
} from './ses-bridge';
import { directoryStore } from './store';

describe('cell bridge ses', () => {
  test('buildSingleFileZip writes a valid Deflate ZIP archive matching input bytes', () => {
    const payload = new TextEncoder().encode(
      'export async function handler() { return "ok"; }\n',
    );
    const zip = buildSingleFileZip('index.mjs', payload);
    const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    // Local file header magic PK\x03\x04
    expect(dv.getUint32(0, true)).toBe(0x04034b50);
    const compLen = dv.getUint32(18, true);
    const uncompLen = dv.getUint32(22, true);
    const nameLen = dv.getUint16(26, true);
    expect(uncompLen).toBe(payload.byteLength);
    expect(new TextDecoder().decode(zip.subarray(30, 30 + nameLen))).toBe(
      'index.mjs',
    );
    const inflated = inflateRawSync(
      zip.subarray(30 + nameLen, 30 + nameLen + compLen),
    );
    expect(new Uint8Array(inflated)).toEqual(payload);
  });

  test('bundleSesBridge compiles cloudflare/bridge/ses.ts into a minified ESM handler + ZIP', () => {
    const { code, zip } = bundleSesBridge();
    expect(code.length).toBeGreaterThan(2000);
    expect(code).toContain('handler');
    expect(zip.byteLength).toBeGreaterThan(1000);
    expect(zip.byteLength).toBeLessThan(64 * 1024);
  });

  test('initSesBridge seals BRIDGE_SECRET into the environment and writes bundle + zip + 0600 secret', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cell-ses-init-'));
    try {
      const store = directoryStore(join(dir, 'store'));
      await initFleet(store, 'test-fleet', 'test.internal');
      await putFleetKey(store, 'test-fleet', generateFleetKey().publicKey);
      const env = await createEnvironment(store, 'test-fleet', 'app', 'prod');
      const outDir = join(dir, 'out');
      const result = await initSesBridge({
        store,
        fleet: 'test-fleet',
        deployment: 'app',
        environment: env.route.id,
        fleetUrl: 'https://work.example.com',
        bucket: 'ses-inbound-123',
        out: outDir,
      });
      expect(existsSync(result.bundle)).toBe(true);
      expect(existsSync(result.zip)).toBe(true);
      expect(existsSync(result.secretFile)).toBe(true);
      expect(readFileSync(result.secretFile, 'utf8')).toMatch(/^[a-f0-9]{64}$/);
      expect(statSync(result.secretFile).mode & 0o777).toBe(0o600);
      expect(result.sealedSeq).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Lambda's API over one function with `variables`; what was asked of it. */
  const lambda = (variables: Record<string, string>) => {
    const calls: { request: string; auth: string; body: string }[] = [];
    const fetching = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      const method = init?.method ?? 'GET';
      calls.push({
        request: `${method} ${pathname}`,
        auth: new Headers(init?.headers).get('authorization') ?? '',
        body: String(init?.body ?? ''),
      });
      return Response.json(
        pathname.endsWith('/code')
          ? { CodeSha256: 'abc123', LastUpdateStatus: 'InProgress' }
          : {
              LastUpdateStatus: 'Successful',
              Environment: { Variables: variables },
            },
      );
    }) as typeof fetch;
    return { calls, fetching };
  };
  const target = {
    functionName: 'ses-inbound-handler',
    region: 'us-west-2',
    fleetUrl: 'https://work.example.com/',
    bucket: 'ses-inbound-123',
    credentials: {
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
    },
  };

  test('deploySesBridge updates Lambda code, polls status, and keeps the variables it was not given', async () => {
    const { calls, fetching } = lambda({
      BRIDGE_SECRET: 'old',
      FLEET_URL: 'https://old.example.com',
      FORWARD_FROM: 'forward@example.com',
      LOG_LEVEL: 'debug',
    });
    const res = await deploySesBridge({
      ...target,
      bridgeSecret: 'deadbeef'.repeat(8),
      fetch: fetching,
    });

    expect(res.functionName).toBe('ses-inbound-handler');
    expect(res.fleetUrl).toBe('https://work.example.com');
    expect(res.codeSha256).toBe('abc123');
    const path = '/2015-03-31/functions/ses-inbound-handler';
    expect(calls.map((c) => c.request)).toEqual([
      `GET ${path}/configuration`,
      `PUT ${path}/code`,
      `GET ${path}/configuration`,
      `PUT ${path}/configuration`,
      `GET ${path}/configuration`,
    ]);
    for (const c of calls)
      expect(c.auth).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/us-west-2\/lambda\//,
      );
    const cfgPayload = JSON.parse(calls[3]!.body);
    expect(cfgPayload.Handler).toBe('index.handler');
    // (Lambda replaces the whole environment with what an update names.)
    expect(cfgPayload.Environment.Variables).toEqual({
      BUCKET: 'ses-inbound-123',
      RAW_PREFIX: 'raw/',
      FLEET_URL: 'https://work.example.com',
      BRIDGE_SECRET: 'deadbeef'.repeat(8),
      FORWARD_FROM: 'forward@example.com',
      LOG_LEVEL: 'debug',
    });
  });

  test('deploySesBridge keeps the secret the function has, and changes nothing when neither side has one', async () => {
    const running = lambda({ BRIDGE_SECRET: 'shared' });
    await deploySesBridge({ ...target, fetch: running.fetching });
    const update = JSON.parse(running.calls[3]!.body);
    expect(update.Environment.Variables.BRIDGE_SECRET).toBe('shared');

    const fresh = lambda({});
    await expect(
      deploySesBridge({ ...target, fetch: fresh.fetching }),
    ).rejects.toThrow(/no BRIDGE_SECRET/);
    expect(fresh.calls).toHaveLength(1);

    // What Lambda could not read is not taken for an empty environment.
    const asked: string[] = [];
    await expect(
      deploySesBridge({
        ...target,
        bridgeSecret: 'deadbeef'.repeat(8),
        fetch: (async (input: RequestInfo | URL) => {
          asked.push(String(input));
          return Response.json({
            LastUpdateStatus: 'Successful',
            Environment: {
              Error: { ErrorCode: 'AccessDenied', Message: 'no kms:Decrypt' },
            },
          });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/no kms:Decrypt/);
    expect(asked).toHaveLength(1);

    // Lambda takes an update before it has carried it out: one that fails then is no deployment.
    let updated = false;
    const failing = lambda({ BRIDGE_SECRET: 'shared' });
    await expect(
      deploySesBridge({
        ...target,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const answer = await failing.fetching(input, init);
          if (updated)
            return Response.json({
              LastUpdateStatus: 'Failed',
              LastUpdateStatusReason: 'no such role',
            });
          updated =
            init?.method === 'PUT' && String(input).endsWith('/configuration');
          return answer;
        }) as typeof fetch,
      }),
    ).rejects.toThrow(/configuration update did not settle: no such role/);
  });
});
