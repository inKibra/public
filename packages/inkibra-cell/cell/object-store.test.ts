import { afterEach, describe, expect, test } from 'bun:test';
import { objectStoreClient } from './object-store';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('objectStoreClient S3 PUT headers', () => {
  test('sets explicit content-length: 0 on empty PUT so AWS S3 does not return 411 MissingContentLength', async () => {
    let seenHeaders: Record<string, string> | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenHeaders = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      );
      return new Response(null, { status: 200, headers: { etag: '"d41d8cd98f00b204e9800998ecf8427e"' } });
    }) as typeof fetch;

    const client = objectStoreClient({
      endpoint: 'https://s3.us-west-2.amazonaws.com',
      bucket: 'test-bucket',
      region: 'us-west-2',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'secret-example',
    });

    await client.put('markers/empty', new Uint8Array(0));
    expect(seenHeaders?.['content-length']).toBe('0');
    expect(seenHeaders?.authorization).toContain('content-length');
  });
});
