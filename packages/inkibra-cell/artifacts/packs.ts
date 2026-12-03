// Where packs live: object storage, immutable. A pack and its index are
// stored once per upload, under `<prefix><namespace>/packs/<sha256>/<upload>.pack`
// (and `.idx`): the SHA-256 names the content, the upload id keeps a sweep
// that deletes an unnamed copy from ever racing a new upload of the same
// bytes. The repository cell's pack log names the keys it committed.
//
// The container reaches a pack by a URL the cell signs for that one object
// and a short time (`presign`), so it never holds credentials. This is the
// transport until the node can attach packs from its own cache (the
// containers track's attach-packs); `PackStore` is the seam.

import type { ObjectStoreClient } from '../cell/object-store';

export type PackStore = {
  /** A URL the container GETs (`get`) or PUTs (`put`) one object at, valid for `ttlS` (presigned mode: the container fetches packs itself). */
  presign(method: 'GET' | 'PUT', key: string, ttlS: number): Promise<string>;
  /** Writes `<key>.committed`: the pack was committed by some version of a repository. */
  mark(key: string): Promise<void>;
  head(key: string): Promise<{ size: number; uploaded: Date } | null>;
  delete(key: string): Promise<void>;
  list(
    prefix: string,
  ): AsyncGenerator<{ key: string; size: number; uploaded: Date }>;
};

/**
 * A pack's object key: `<prefix><namespace>/packs/<sha256>/<writer>~<upload>`.
 * The writer is the repository that uploaded it (its lowercased name, the
 * key of its cell; a repository name has no `~`), so the sweep can ask that
 * repository's own cell whether it names the pack, whatever the index says.
 */
export const packKey = (
  prefix: string,
  namespace: string,
  sha256: string,
  writer: string,
  upload: string,
) => `${prefix}${namespace}/packs/${sha256}/${writer.toLowerCase()}~${upload}`;

/** The repository that wrote a pack, from its key; null for a key from before writers were recorded. */
export function packWriter(key: string): string | null {
  const upload = key.slice(key.lastIndexOf('/') + 1);
  const at = upload.indexOf('~');
  return at <= 0 ? null : upload.slice(0, at);
}

export const packsPrefix = (prefix: string, namespace: string) =>
  `${prefix}${namespace}/packs/`;

export type S3Settings = {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
};

const encode = (value: string, slash = true) =>
  encodeURIComponent(value)
    .replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    )
    .replace(slash ? /%2F/g : /$^/, '/');
const sha256 = (data: string) =>
  new Bun.CryptoHasher('sha256').update(data).digest('hex');
const hmac = (key: string | Uint8Array, data: string) =>
  new Uint8Array(
    new Bun.CryptoHasher('sha256', key)
      .update(data)
      .digest() as unknown as ArrayBuffer,
  );

/** SigV4 query presigning (S3, R2, GCS's S3 API, MinIO). */
export function presignS3(
  settings: S3Settings,
  method: 'GET' | 'PUT' | 'DELETE' | 'HEAD',
  key: string,
  ttlS: number,
  now = new Date(),
): string {
  const url = new URL(settings.endpoint);
  const path = `${url.pathname.replace(/\/$/, '')}/${settings.bucket}/${encode(key)}`;
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${settings.region}/s3/aws4_request`;
  const query: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${settings.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(Math.min(Math.max(1, Math.floor(ttlS)), 604800)),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map(
      (name) =>
        `${encode(name, false)}=${encode(query[name] as string, false)}`,
    )
    .join('&');
  const canonical = [
    method,
    path,
    canonicalQuery,
    `host:${url.host}`,
    '',
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join(
    '\n',
  );
  let signingKey = hmac(`AWS4${settings.secretAccessKey}`, day);
  signingKey = hmac(signingKey, settings.region);
  signingKey = hmac(signingKey, 's3');
  signingKey = hmac(signingKey, 'aws4_request');
  const signature = Buffer.from(hmac(signingKey, toSign)).toString('hex');
  return `${url.origin}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * Packs in an S3-compatible bucket. `containerEndpoint` is the endpoint as
 * the container reaches it, when that differs from the cell's (a local
 * MinIO the container sees through the node's bridge).
 */
export function s3PackStore(
  settings: S3Settings,
  containerEndpoint?: string,
): PackStore {
  const forContainer =
    containerEndpoint === undefined
      ? settings
      : { ...settings, endpoint: containerEndpoint };
  const signed = (method: 'GET' | 'PUT' | 'DELETE' | 'HEAD', key: string) =>
    fetch(presignS3(settings, method, key, 300), { method });
  return {
    presign: async (method, key, ttlS) =>
      presignS3(forContainer, method, key, ttlS),
    async mark(key) {
      const response = await fetch(
        presignS3(settings, 'PUT', `${key}.committed`, 300),
        {
          method: 'PUT',
          body: '',
        },
      );
      if (!response.ok)
        throw new Error(
          `object store put ${key}.committed: ${response.status}`,
        );
      await response.arrayBuffer();
    },
    async head(key) {
      const response = await signed('HEAD', key);
      if (response.status === 404) return null;
      if (!response.ok)
        throw new Error(`object store head ${key}: ${response.status}`);
      return {
        size: Number(response.headers.get('content-length') ?? 0),
        uploaded: new Date(response.headers.get('last-modified') ?? 0),
      };
    },
    async delete(key) {
      const response = await signed('DELETE', key);
      if (!response.ok && response.status !== 404)
        throw new Error(`object store delete ${key}: ${response.status}`);
    },
    async *list(prefix) {
      let token: string | undefined;
      do {
        // An empty prefix is left out: R2 refuses the signature of `prefix=`.
        const query: Record<string, string> = {
          'list-type': '2',
          ...(prefix === '' ? {} : { prefix }),
        };
        if (token !== undefined) query['continuation-token'] = token;
        const listed = await listObjects(settings, query);
        yield* listed.objects;
        token = listed.next;
      } while (token !== undefined);
    },
  };
}

async function listObjects(
  settings: S3Settings,
  query: Record<string, string>,
): Promise<{
  objects: { key: string; size: number; uploaded: Date }[];
  next?: string;
}> {
  // A signed bucket GET: the presigner signs an object path, so list signs its own query.
  const url = new URL(settings.endpoint);
  const path = `${url.pathname.replace(/\/$/, '')}/${settings.bucket}`;
  const now = new Date();
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${settings.region}/s3/aws4_request`;
  const all: Record<string, string> = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${settings.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': '300',
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(all)
    .sort()
    .map(
      (name) => `${encode(name, false)}=${encode(all[name] as string, false)}`,
    )
    .join('&');
  const canonical = [
    'GET',
    path,
    canonicalQuery,
    `host:${url.host}`,
    '',
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join(
    '\n',
  );
  let signingKey = hmac(`AWS4${settings.secretAccessKey}`, day);
  signingKey = hmac(signingKey, settings.region);
  signingKey = hmac(signingKey, 's3');
  signingKey = hmac(signingKey, 'aws4_request');
  const signature = Buffer.from(hmac(signingKey, toSign)).toString('hex');
  const response = await fetch(
    `${url.origin}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`,
  );
  if (!response.ok)
    throw new Error(
      `object store list: ${response.status} ${(await response.text()).slice(0, 200)}`,
    );
  const xml = await response.text();
  const tag = (block: string, name: string) =>
    new RegExp(`<${name}>([^<]*)</${name}>`).exec(block)?.[1];
  const objects = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(
    ([, block = '']) => ({
      key: tag(block, 'Key') ?? '',
      size: Number(tag(block, 'Size') ?? 0),
      uploaded: new Date(tag(block, 'LastModified') ?? 0),
    }),
  );
  const next =
    tag(xml, 'IsTruncated') === 'true'
      ? tag(xml, 'NextContinuationToken')
      : undefined;
  return next === undefined ? { objects } : { objects, next };
}

/**
 * The pack store over a declared object store's client: the node does each
 * operation with the store's credentials, which this process never has
 * (design: object-stores-on-the-node). `presign` asks the node to sign.
 */
export function clientPackStore(
  client: ObjectStoreClient,
  presign: PackStore['presign'],
): PackStore {
  return {
    presign,
    async mark(key) {
      await client.put(`${key}.committed`, new Uint8Array());
    },
    async head(key) {
      const info = await client.head(key);
      return info === null
        ? null
        : { size: info.size, uploaded: info.uploaded };
    },
    delete: (key) => client.delete(key),
    async *list(prefix) {
      let cursor: string | undefined;
      do {
        const listed = await client.list({
          ...(prefix === '' ? {} : { prefix }),
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const object of listed.objects)
          yield {
            key: object.key,
            size: object.size,
            uploaded: object.uploaded,
          };
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor !== undefined);
    },
  };
}
