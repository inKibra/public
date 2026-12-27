// An object store (spike 11; design: object-stores-on-the-node). A declared
// store is the node's: this process sends each operation to it unsigned
// (`nodeFetch('objects', …)`), the node checks the grant, holds the request
// at the gate as an output, signs it with the credentials only it has (or,
// for `gs://`, reaches Cloud Storage with its own identity) and answers in
// S3's shape. The Cloudflare adapter's R2 binding is built on this client
// (cloudflare/r2.ts). An operator's own store (the CLI's: its keys are the
// operator's) is signed here (`objectStoreClient`); no binding is.

/** An object store's settings: as the host resolves a declared one for a process, where it is (never its keys); as an operator gives their own, with its keys. */
export type ResolvedObjectStore = {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId?: string;
  secretAccessKey?: string;
};

export type ObjectInfo = {
  key: string;
  size: number;
  etag: string;
  uploaded: Date;
  contentType?: string;
  metadata: Record<string, string>;
};

export type ByteRange = { offset?: number; length?: number; suffix?: number };

export type ObjectStoreClient = {
  head(key: string): Promise<ObjectInfo | null>;
  /** The object (or the range of it); `range` in the answer when one was asked for. */
  get(
    key: string,
    options?: { range?: ByteRange },
  ): Promise<{
    info: ObjectInfo;
    bytes: Uint8Array<ArrayBuffer>;
    range?: { offset: number; length: number };
  } | null>;
  put(
    key: string,
    body: Uint8Array<ArrayBuffer>,
    options?: { contentType?: string; metadata?: Record<string, string> },
  ): Promise<ObjectInfo>;
  /**
   * A conditional write (spike 12): only when the object's ETag is
   * `etagMatches`, or (`absent`) when there is none. `null` when the
   * condition did not hold (S3's, R2's and MinIO's `412`), as R2's `onlyIf`.
   */
  putIf(
    key: string,
    body: Uint8Array<ArrayBuffer>,
    condition: { etagMatches: string } | { absent: true },
    options?: { contentType?: string },
  ): Promise<ObjectInfo | null>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ objects: ObjectInfo[]; truncated: boolean; cursor?: string }>;
  createMultipartUpload(
    key: string,
    options?: { contentType?: string; metadata?: Record<string, string> },
  ): Promise<{ uploadId: string }>;
  uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Uint8Array<ArrayBuffer>,
  ): Promise<{ partNumber: number; etag: string }>;
  completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: ReadonlyArray<{ partNumber: number; etag: string }>,
  ): Promise<ObjectInfo>;
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;
};

const hex = (bytes: ArrayBuffer | Uint8Array) =>
  Buffer.from(bytes as Uint8Array).toString('hex');
const sha256 = (data: string | Uint8Array) =>
  new Bun.CryptoHasher('sha256').update(data).digest('hex');
const hmac = (key: string | Uint8Array, data: string) =>
  new Uint8Array(
    new Bun.CryptoHasher('sha256', key)
      .update(data)
      .digest() as unknown as ArrayBuffer,
  );

/** RFC 3986 encoding, as SigV4 canonicalizes paths and queries. */
const encode = (value: string, slash = true) => {
  const encoded = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return slash ? encoded.replace(/%2F/g, '/') : encoded;
};

async function s3(
  config: ResolvedObjectStore,
  method: string,
  key: string | undefined,
  options: {
    query?: Record<string, string>;
    headers?: Record<string, string>;
    body?: Uint8Array<ArrayBuffer>;
  } = {},
): Promise<Response> {
  const url = new URL(config.endpoint);
  const path = `/${config.bucket}${key === undefined ? '' : `/${encode(key)}`}`;
  const query = Object.entries(options.query ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encode(k, false)}=${encode(v, false)}`)
    .join('&');
  const amzDate = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const payload = sha256(options.body ?? new Uint8Array());
  const headers: Record<string, string> = {
    // The object's own bytes and its strong ETag (spike 12): R2 compresses a
    // response on the fly for a client that accepts gzip, and gives the
    // compressed representation a weak ETag (`W/"..."`) that no `If-Match`
    // can name.
    ...(method === 'GET' || method === 'HEAD'
      ? { 'accept-encoding': 'identity' }
      : {}),
    ...(method === 'PUT' || method === 'POST'
      ? {
          'content-length': String(
            (options.body ?? new Uint8Array()).byteLength,
          ),
        }
      : {}),
    ...options.headers,
    host: url.host,
    'x-amz-content-sha256': payload,
    'x-amz-date': amzDate,
  };
  // `accept-encoding` is sent but not signed: Google's front end rewrites it
  // (GCS's S3-compatible API refused every signed GET; spike 13).
  const signed = Object.keys(headers)
    .map((h) => h.toLowerCase())
    .filter((h) => h !== 'accept-encoding')
    .sort();
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()]),
  );
  const canonical = [
    method,
    path,
    query,
    ...signed.map((h) => `${h}:${lower[h]}`),
    '',
    signed.join(';'),
    payload,
  ].join('\n');
  const scope = `${day}/${config.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join(
    '\n',
  );
  if (config.accessKeyId === undefined || config.secretAccessKey === undefined)
    throw new Error(
      `object store ${config.bucket}: no credentials in this process (a declared store is the node's: nodeObjectStoreClient)`,
    );
  let signingKey = hmac(`AWS4${config.secretAccessKey}`, day);
  signingKey = hmac(signingKey, config.region);
  signingKey = hmac(signingKey, 's3');
  signingKey = hmac(signingKey, 'aws4_request');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${hex(hmac(signingKey, toSign))}`;
  delete headers.host;
  return fetch(`${url.origin}${path}${query === '' ? '' : `?${query}`}`, {
    method,
    headers,
    body: options.body,
  });
}

type Send = (
  method: string,
  key: string | undefined,
  options?: {
    query?: Record<string, string>;
    headers?: Record<string, string>;
    body?: Uint8Array<ArrayBuffer>;
  },
) => Promise<Response>;

/** The query as S3 canonicalizes it: sorted, RFC 3986-encoded. */
const canonicalQuery = (query: Record<string, string> = {}) =>
  Object.entries(query)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encode(k, false)}=${encode(v, false)}`)
    .join('&');

/** An ETag as `If-Match` takes it: no weak marker, no quotes. */
const etagOf = (header: string | null) =>
  (header ?? '').replace(/^W\//, '').replaceAll('"', '');

function infoFrom(key: string, response: Response, size?: number): ObjectInfo {
  const metadata: Record<string, string> = {};
  for (const [name, value] of response.headers)
    if (name.startsWith('x-amz-meta-')) metadata[name.slice(11)] = value;
  const contentType = response.headers.get('content-type') ?? undefined;
  return {
    key,
    size: size ?? Number(response.headers.get('content-length') ?? 0),
    etag: etagOf(response.headers.get('etag')),
    uploaded: new Date(response.headers.get('last-modified') ?? Date.now()),
    ...(contentType === undefined ? {} : { contentType }),
    metadata,
  };
}

async function failed(operation: string, response: Response): Promise<never> {
  throw new Error(
    `object store ${operation}: ${response.status} ${(await response.text()).slice(0, 300)}`,
  );
}

/** A store whose keys this process holds (an operator's, in the CLI), signed here. */
export function objectStoreClient(
  config: ResolvedObjectStore,
): ObjectStoreClient {
  // A `gs://` store is reached natively by the node, with its own identity.
  if (config.endpoint.startsWith('gs://'))
    throw new Error(
      `object store ${config.bucket}: a gs:// store is the node's (nodeObjectStoreClient)`,
    );
  return clientOver((method, key, options) => s3(config, method, key, options));
}

/**
 * A declared store (`objectStore()`), through the node: each operation is
 * sent to it unsigned, and nothing of the store's credentials is in this
 * process. `nodeFetch` is the runtime's (`cell.ts`).
 */
export function nodeObjectStoreClient(
  store: string,
  nodeFetch: (service: string, request: Request) => Promise<Response>,
): ObjectStoreClient {
  return clientOver((method, key, options = {}) => {
    const query = canonicalQuery(options.query);
    const url = `http://objects/${encode(store)}${key === undefined ? '' : `/${encode(key)}`}${query === '' ? '' : `?${query}`}`;
    return nodeFetch(
      'objects',
      new Request(url, {
        method,
        ...(options.headers === undefined ? {} : { headers: options.headers }),
        ...(options.body === undefined ? {} : { body: options.body }),
      }),
    );
  });
}

/** A presigned URL for one object of a declared store, signed by the node (an S3 store's; a container fetches it itself). */
export async function nodePresign(
  store: string,
  nodeFetch: (service: string, request: Request) => Promise<Response>,
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE',
  key: string,
  ttlS: number,
  endpoint?: string,
): Promise<string> {
  const query = canonicalQuery({
    presign: '1',
    method,
    ttl: String(ttlS),
    ...(endpoint === undefined ? {} : { endpoint }),
  });
  const response = await nodeFetch(
    'objects',
    new Request(`http://objects/${encode(store)}/${encode(key)}?${query}`, {
      method: 'POST',
    }),
  );
  if (!response.ok) return failed('presign', response);
  return response.text();
}

function clientOver(send: Send): ObjectStoreClient {
  const client: ObjectStoreClient = {
    async head(key) {
      const response = await send('HEAD', key);
      if (response.status === 404) return null;
      if (!response.ok) return failed('head', response);
      return infoFrom(key, response);
    },
    async get(key, options) {
      const range = options?.range;
      const headers: Record<string, string> = {};
      if (range !== undefined) {
        if (range.suffix !== undefined)
          headers.range = `bytes=-${range.suffix}`;
        else
          headers.range = `bytes=${range.offset ?? 0}-${range.length === undefined ? '' : (range.offset ?? 0) + range.length - 1}`;
      }
      const response = await send('GET', key, { headers });
      if (response.status === 404) return null;
      if (response.status === 416) {
        // An empty range of an existing object.
        const head = await client.head(key);
        if (head === null) return null;
        return {
          info: head,
          bytes: new Uint8Array(),
          range: { offset: range?.offset ?? 0, length: 0 },
        };
      }
      if (!response.ok) return failed('get', response);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const contentRange = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
        response.headers.get('content-range') ?? '',
      );
      if (contentRange === null)
        return {
          info: infoFrom(key, response, bytes.length),
          bytes,
          ...(range === undefined
            ? {}
            : { range: { offset: 0, length: bytes.length } }),
        };
      return {
        info: infoFrom(key, response, Number(contentRange[3])),
        bytes,
        range: {
          offset: Number(contentRange[1]),
          length: Number(contentRange[2]) - Number(contentRange[1]) + 1,
        },
      };
    },
    async put(key, body, options) {
      const headers: Record<string, string> = {};
      if (options?.contentType !== undefined)
        headers['content-type'] = options.contentType;
      for (const [name, value] of Object.entries(options?.metadata ?? {}))
        headers[`x-amz-meta-${name}`] = value;
      const response = await send('PUT', key, { headers, body });
      if (!response.ok) return failed('put', response);
      await response.arrayBuffer();
      return {
        key,
        size: body.length,
        etag: etagOf(response.headers.get('etag')),
        uploaded: new Date(),
        ...(options?.contentType === undefined
          ? {}
          : { contentType: options.contentType }),
        metadata: options?.metadata ?? {},
      };
    },
    async putIf(key, body, condition, options) {
      const headers: Record<string, string> =
        'absent' in condition
          ? { 'if-none-match': '*' }
          : { 'if-match': `"${condition.etagMatches}"` };
      if (options?.contentType !== undefined)
        headers['content-type'] = options.contentType;
      const response = await send('PUT', key, { headers, body });
      if (response.status === 412 || response.status === 409) {
        await response.arrayBuffer();
        return null;
      }
      if (!response.ok) return failed('put', response);
      await response.arrayBuffer();
      return {
        key,
        size: body.length,
        etag: etagOf(response.headers.get('etag')),
        uploaded: new Date(),
        ...(options?.contentType === undefined
          ? {}
          : { contentType: options.contentType }),
        metadata: {},
      };
    },
    async delete(key) {
      const response = await send('DELETE', key);
      if (!response.ok && response.status !== 404)
        await failed('delete', response);
    },
    async list(options) {
      const query: Record<string, string> = { 'list-type': '2' };
      if (options?.prefix !== undefined) query.prefix = options.prefix;
      if (options?.limit !== undefined)
        query['max-keys'] = String(options.limit);
      if (options?.cursor !== undefined)
        query['continuation-token'] = options.cursor;
      const response = await send('GET', undefined, { query });
      if (!response.ok) return failed('list', response);
      const xml = await response.text();
      const tag = (block: string, name: string) =>
        new RegExp(`<${name}>([^<]*)</${name}>`).exec(block)?.[1];
      const objects = [
        ...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g),
      ].map(([, block = '']) => ({
        key: tag(block, 'Key') ?? '',
        size: Number(tag(block, 'Size') ?? 0),
        etag: etagOf(
          (tag(block, 'ETag') ?? '')
            .replaceAll('&#34;', '"')
            .replaceAll('&quot;', '"'),
        ),
        uploaded: new Date(tag(block, 'LastModified') ?? 0),
        metadata: {},
      }));
      const truncated = tag(xml, 'IsTruncated') === 'true';
      const cursor = truncated ? tag(xml, 'NextContinuationToken') : undefined;
      return {
        objects,
        truncated,
        ...(cursor === undefined ? {} : { cursor }),
      };
    },
    async createMultipartUpload(key, options) {
      const headers: Record<string, string> = {};
      if (options?.contentType !== undefined)
        headers['content-type'] = options.contentType;
      for (const [name, value] of Object.entries(options?.metadata ?? {}))
        headers[`x-amz-meta-${name}`] = value;
      const response = await send('POST', key, {
        query: { uploads: '' },
        headers,
        body: new Uint8Array(),
      });
      if (!response.ok) return failed('createMultipartUpload', response);
      const xml = await response.text();
      const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(xml)?.[1];
      if (!uploadId) {
        throw new Error(
          `object store createMultipartUpload: missing UploadId in response: ${xml.slice(0, 300)}`,
        );
      }
      return { uploadId };
    },
    async uploadPart(key, uploadId, partNumber, body) {
      const response = await send('PUT', key, {
        query: { partNumber: String(partNumber), uploadId },
        body,
      });
      if (!response.ok) return failed('uploadPart', response);
      await response.arrayBuffer();
      const etag = etagOf(response.headers.get('etag'));
      if (!etag) {
        throw new Error(
          `object store uploadPart: missing ETag for ${key} part ${partNumber}`,
        );
      }
      return { partNumber, etag };
    },
    async completeMultipartUpload(key, uploadId, parts) {
      const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
      const escapeXml = (value: string) =>
        value
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;')
          .replaceAll('"', '&quot;');
      const bodyXml =
        '<CompleteMultipartUpload>' +
        sorted
          .map((part) => {
            const cleanEtag = part.etag.replace(/^W\//, '').replaceAll('"', '');
            return `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>&quot;${escapeXml(cleanEtag)}&quot;</ETag></Part>`;
          })
          .join('') +
        '</CompleteMultipartUpload>';
      const response = await send('POST', key, {
        query: { uploadId },
        headers: { 'content-type': 'application/xml' },
        body: new TextEncoder().encode(bodyXml),
      });
      if (!response.ok) return failed('completeMultipartUpload', response);
      const xml = await response.text();
      if (/<Error>[\s\S]*?<\/Error>/.test(xml)) {
        throw new Error(
          `object store completeMultipartUpload: ${xml.slice(0, 300)}`,
        );
      }
      // The object is there from here on: a failure to read it back says so,
      // or the caller would complete an upload that is no longer open.
      let why = 'it was deleted since';
      try {
        const head = await client.head(key);
        if (head !== null) return head;
      } catch (error) {
        why = `it could not be read back: ${String(error)}`;
      }
      throw new Error(
        `object store completeMultipartUpload: ${key} is complete, but ${why}`,
      );
    },
    async abortMultipartUpload(key, uploadId) {
      const response = await send('DELETE', key, { query: { uploadId } });
      if (!response.ok && response.status !== 404)
        await failed('abortMultipartUpload', response);
    },
  };
  return client;
}
