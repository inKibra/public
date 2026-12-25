import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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
    const payload = new TextEncoder().encode('export async function handler() { return "ok"; }\n');
    const zip = buildSingleFileZip('index.mjs', payload);
    const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    // Local file header magic PK\x03\x04
    expect(dv.getUint32(0, true)).toBe(0x04034b50);
    const compLen = dv.getUint32(18, true);
    const uncompLen = dv.getUint32(22, true);
    const nameLen = dv.getUint16(26, true);
    expect(uncompLen).toBe(payload.byteLength);
    expect(new TextDecoder().decode(zip.subarray(30, 30 + nameLen))).toBe('index.mjs');
    const inflated = inflateRawSync(zip.subarray(30 + nameLen, 30 + nameLen + compLen));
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

  test('deploySesBridge updates Lambda code, polls status, and reconciles env vars with SigV4', async () => {
    const calls: Array<{ method: string; url: string; auth: string; body: string }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ method, url, auth: headers.authorization ?? '', body });
      if (url.endsWith('/code')) {
        return Response.json({ CodeSize: 5000, CodeSha256: 'abc123', LastUpdateStatus: 'InProgress' });
      }
      if (method === 'GET' && url.endsWith('/configuration')) {
        return Response.json({ LastUpdateStatus: 'Successful' });
      }
      if (method === 'PUT' && url.endsWith('/configuration')) {
        return Response.json({ Handler: 'index.handler', LastUpdateStatus: 'Successful' });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const res = await deploySesBridge({
      functionName: 'ses-inbound-handler',
      region: 'us-west-2',
      fleetUrl: 'https://work.example.com/',
      bucket: 'ses-inbound-123',
      bridgeSecret: 'deadbeef'.repeat(8),
      credentials: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'SECRETEXAMPLE' },
      fetch: mockFetch,
    });

    expect(res.functionName).toBe('ses-inbound-handler');
    expect(res.fleetUrl).toBe('https://work.example.com');
    expect(res.codeSha256).toBe('abc123');
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'PUT /2015-03-31/functions/ses-inbound-handler/code',
      'GET /2015-03-31/functions/ses-inbound-handler/configuration',
      'PUT /2015-03-31/functions/ses-inbound-handler/configuration',
    ]);
    for (const c of calls) {
      expect(c.auth).toContain('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/');
    }
    const cfgPayload = JSON.parse(calls[2]!.body);
    expect(cfgPayload.Handler).toBe('index.handler');
    expect(cfgPayload.Environment.Variables).toEqual({
      BUCKET: 'ses-inbound-123',
      RAW_PREFIX: 'raw/',
      FLEET_URL: 'https://work.example.com',
      BRIDGE_SECRET: 'deadbeef'.repeat(8),
    });
  });
});
