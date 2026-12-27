import { afterEach, describe, expect, test } from 'bun:test';
import { objectStoreClient } from '../cell/object-store';
import { r2Bucket } from './r2';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** In-memory S3 mock implementing CreateMultipartUpload, UploadPart, CompleteMultipartUpload, AbortMultipartUpload, HEAD, GET. */
function installMockS3() {
  type Bytes = Uint8Array<ArrayBuffer>;
  const objects = new Map<
    string,
    {
      bytes: Bytes;
      contentType?: string;
      metadata: Record<string, string>;
      etag: string;
    }
  >();
  const uploads = new Map<
    string,
    {
      key: string;
      contentType?: string;
      metadata: Record<string, string>;
      parts: Map<number, { bytes: Bytes; etag: string }>;
    }
  >();
  let seq = 0;
  const requests: Array<{ method: string; path: string; query: string }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    const method = (init?.method ?? 'GET').toUpperCase();
    const key = decodeURIComponent(
      url.pathname.replace(/^\/test-bucket\/?/, ''),
    );
    requests.push({ method, path: key, query: url.search });
    const headers = new Headers(init?.headers);
    const body = new Uint8Array(await new Response(init?.body).arrayBuffer());

    // 1. CreateMultipartUpload: POST /<bucket>/<key>?uploads=
    if (method === 'POST' && url.searchParams.has('uploads')) {
      seq += 1;
      const uploadId = `up-${seq}/with+special=chars`;
      const metadata: Record<string, string> = {};
      for (const [k, v] of headers) {
        if (k.startsWith('x-amz-meta-')) metadata[k.slice(11)] = v;
      }
      uploads.set(uploadId, {
        key,
        contentType: headers.get('content-type') ?? undefined,
        metadata,
        parts: new Map(),
      });
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>test-bucket</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }

    // 2. UploadPart: PUT /<bucket>/<key>?partNumber=N&uploadId=X
    if (
      method === 'PUT' &&
      url.searchParams.has('uploadId') &&
      url.searchParams.has('partNumber')
    ) {
      const uploadId = url.searchParams.get('uploadId')!;
      const partNumber = Number(url.searchParams.get('partNumber'));
      const open = uploads.get(uploadId);
      if (!open || open.key !== key)
        return new Response('<Error><Code>NoSuchUpload</Code></Error>', {
          status: 404,
        });
      const etag = new Bun.CryptoHasher('md5').update(body).digest('hex');
      open.parts.set(partNumber, { bytes: body, etag });
      return new Response(null, {
        status: 200,
        headers: { etag: `"${etag}"` },
      });
    }

    // 3. CompleteMultipartUpload: POST /<bucket>/<key>?uploadId=X
    if (method === 'POST' && url.searchParams.has('uploadId')) {
      const uploadId = url.searchParams.get('uploadId')!;
      const open = uploads.get(uploadId);
      if (!open || open.key !== key)
        return new Response('<Error><Code>NoSuchUpload</Code></Error>', {
          status: 404,
        });
      const xml = new TextDecoder().decode(body);
      const requested = [
        ...xml.matchAll(
          /<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g,
        ),
      ].map(([, n, e]) => ({
        partNumber: Number(n),
        etag: e!
          .replaceAll('&quot;', '"')
          .replaceAll('&#34;', '"')
          .replaceAll('"', ''),
      }));
      // Verify ascending order as real S3 enforces
      for (let i = 1; i < requested.length; i++) {
        if (requested[i]!.partNumber <= requested[i - 1]!.partNumber) {
          return new Response('<Error><Code>InvalidPartOrder</Code></Error>', {
            status: 400,
          });
        }
      }
      const chunks: Uint8Array[] = [];
      for (const req of requested) {
        const stored = open.parts.get(req.partNumber);
        if (!stored || stored.etag !== req.etag) {
          return new Response('<Error><Code>InvalidPart</Code></Error>', {
            status: 400,
          });
        }
        chunks.push(stored.bytes);
      }
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      const finalEtag = `${new Bun.CryptoHasher('md5').update(merged).digest('hex')}-${chunks.length}`;
      objects.set(key, {
        bytes: merged,
        contentType: open.contentType,
        metadata: open.metadata,
        etag: finalEtag,
      });
      uploads.delete(uploadId);
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>&quot;${finalEtag}&quot;</ETag></CompleteMultipartUploadResult>`,
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }

    // 4. AbortMultipartUpload: DELETE /<bucket>/<key>?uploadId=X
    if (method === 'DELETE' && url.searchParams.has('uploadId')) {
      const uploadId = url.searchParams.get('uploadId')!;
      uploads.delete(uploadId);
      return new Response(null, { status: 204 });
    }

    // 5. HEAD / GET
    if (method === 'HEAD' || method === 'GET') {
      const obj = objects.get(key);
      if (!obj) return new Response(null, { status: 404 });
      const resHeaders: Record<string, string> = {
        etag: `"${obj.etag}"`,
        'content-length': String(obj.bytes.byteLength),
        'last-modified': new Date().toUTCString(),
        ...(obj.contentType ? { 'content-type': obj.contentType } : {}),
      };
      for (const [k, v] of Object.entries(obj.metadata))
        resHeaders[`x-amz-meta-${k}`] = v;
      return new Response(method === 'HEAD' ? null : obj.bytes, {
        status: 200,
        headers: resHeaders,
      });
    }

    return new Response('Unhandled mock S3 request', { status: 500 });
  }) as typeof fetch;

  return { objects, uploads, requests };
}

describe('r2Bucket multipart upload adapter', () => {
  test('uploads a 2-part artifact via createMultipartUpload + resumeMultipartUpload with customMetadata & ssecKey and reads back intact', async () => {
    const mock = installMockS3();
    const client = objectStoreClient({
      endpoint: 'https://s3.us-west-2.amazonaws.com',
      bucket: 'test-bucket',
      region: 'us-west-2',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'secret-example',
    });
    const bucket = r2Bucket(client);
    const key = 'tenant-1/drive/big-artifact.bin';
    const ssecKey = new Uint8Array(32).fill(7).buffer;

    const part1 = new Uint8Array(64 * 1024);
    part1.fill(0x41);
    const part2 = new Uint8Array(12 * 1024);
    part2.fill(0x42);

    // 1. Begin multipart upload (same shape as gitspace TenantStore.createMultipart)
    const created = await bucket.createMultipartUpload(key, {
      httpMetadata: { contentType: 'application/octet-stream' },
      customMetadata: {
        scope: 'space:ws-1',
        size: String(part1.byteLength + part2.byteLength),
      },
      ssecKey,
    });
    // Regression: empty-value query params (?uploads=) must never encode '' as '/' (?uploads=/ -> S3 403 SignatureDoesNotMatch).
    expect(mock.requests[0]).toEqual({
      method: 'POST',
      path: key,
      query: '?uploads=',
    });
    expect(created.uploadId).toBe('up-1/with+special=chars');

    // 2. Resume in separate requests (out-of-order uploadPart to also test ascending sort on complete)
    const resumed2 = bucket.resumeMultipartUpload(key, created.uploadId);
    const uploaded2 = await resumed2.uploadPart(
      2,
      new ReadableStream({
        start(controller) {
          controller.enqueue(part2);
          controller.close();
        },
      }),
      { ssecKey },
    );

    const resumed1 = bucket.resumeMultipartUpload(key, created.uploadId);
    const uploaded1 = await resumed1.uploadPart(1, part1, { ssecKey });

    // 3. Complete multipart upload and verify metadata + byte integrity
    const completed = await bucket
      .resumeMultipartUpload(key, created.uploadId)
      .complete([uploaded2, uploaded1]);
    expect(completed.key).toBe(key);
    expect(completed.size).toBe(part1.byteLength + part2.byteLength);
    expect(completed.customMetadata).toEqual({
      scope: 'space:ws-1',
      size: String(part1.byteLength + part2.byteLength),
    });
    expect(completed.httpMetadata.contentType).toBe('application/octet-stream');

    const head = await bucket.head(key);
    expect(head?.size).toBe(part1.byteLength + part2.byteLength);
    expect(head?.customMetadata.scope).toBe('space:ws-1');

    const fetched = await bucket.get(key, { ssecKey });
    expect(fetched).not.toBeNull();
    const bytes = await fetched!.bytes();
    expect(bytes.byteLength).toBe(part1.byteLength + part2.byteLength);
    expect(bytes[0]).toBe(0x41);
    expect(bytes[part1.byteLength - 1]).toBe(0x41);
    expect(bytes[part1.byteLength]).toBe(0x42);
    expect(mock.uploads.size).toBe(0);
  });

  test('abort cleans up an open multipart upload', async () => {
    const mock = installMockS3();
    const client = objectStoreClient({
      endpoint: 'https://s3.us-west-2.amazonaws.com',
      bucket: 'test-bucket',
      region: 'us-west-2',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'secret-example',
    });
    const bucket = r2Bucket(client);
    const created = await bucket.createMultipartUpload(
      'tenant-1/drive/aborted.bin',
      { customMetadata: { scope: 'space:ws-1' } },
    );
    expect(mock.uploads.size).toBe(1);
    await bucket
      .resumeMultipartUpload('tenant-1/drive/aborted.bin', created.uploadId)
      .abort();
    expect(mock.uploads.size).toBe(0);
  });
});
