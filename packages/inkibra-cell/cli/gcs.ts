// A release store on Google Cloud Storage (spike 13): the JSON API, with
// object generations as versions (`ifGenerationMatch`, 0 for "absent"), so
// pointer and live-value writes are compare-and-swap as on S3 and R2.
//
// Credentials, in order: `GCS_ACCESS_TOKEN`; a service-account key file
// (`GOOGLE_APPLICATION_CREDENTIALS`), signed here into an OAuth token; the
// metadata server (on a VM).

import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Store } from './store';

type Token = { value: string; until: number };
type ServiceAccountKey = {
  client_email: string;
  private_key: string;
  token_uri?: string;
};

const SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write';
const b64url = (data: string | Buffer) =>
  Buffer.from(data).toString('base64url');

async function keyToken(key: ServiceAccountKey): Promise<Token> {
  const now = Math.floor(Date.now() / 1000);
  const aud = key.token_uri ?? 'https://oauth2.googleapis.com/token';
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iss: key.client_email, scope: SCOPE, aud, iat: now, exp: now + 3600 }))}`;
  const signature = createSign('RSA-SHA256')
    .update(unsigned)
    .sign(key.private_key);
  const response = await fetch(aud, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${b64url(signature)}`,
    }),
  });
  if (!response.ok)
    throw new Error(
      `gcs token: ${response.status} ${(await response.text()).slice(0, 200)}`,
    );
  const body: { access_token: string; expires_in: number } =
    await response.json();
  return {
    value: body.access_token,
    until: Date.now() + (body.expires_in - 300) * 1000,
  };
}

async function metadataToken(): Promise<Token> {
  const response = await fetch(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    { headers: { 'metadata-flavor': 'Google' } },
  );
  if (!response.ok) throw new Error(`gcs metadata token: ${response.status}`);
  const body: { access_token: string; expires_in: number } =
    await response.json();
  return {
    value: body.access_token,
    until: Date.now() + (body.expires_in - 300) * 1000,
  };
}

/** The token source this process has. */
export function gcsTokens(): () => Promise<string> {
  const fixed = process.env.GCS_ACCESS_TOKEN;
  if (fixed !== undefined) return async () => fixed;
  const keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  let cached: Token | null = null;
  return async () => {
    if (cached === null || Date.now() >= cached.until)
      cached =
        keyFile === undefined
          ? await metadataToken()
          : await keyToken(JSON.parse(readFileSync(keyFile, 'utf8')));
    return cached.value;
  };
}

/** A token source for a service account's key (its JSON), as a releaser holds one. */
export function gcsKeyTokens(keyJson: string): () => Promise<string> {
  const key = JSON.parse(keyJson);
  let cached: Token | null = null;
  return async () => {
    if (cached === null || Date.now() >= cached.until)
      cached = await keyToken(key);
    return cached.value;
  };
}

const API = 'https://storage.googleapis.com';

export function gcsStore(bucket: string, token = gcsTokens()): Store {
  const object = (key: string) =>
    `${API}/storage/v1/b/${bucket}/o/${encodeURIComponent(key)}`;
  const request = async (url: string, init: RequestInit = {}) => {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          ...init,
          headers: {
            ...init.headers,
            authorization: `Bearer ${await token()}`,
          },
        });
      } catch (error) {
        if (attempt >= 4) throw error;
        await Bun.sleep(200 * 2 ** attempt);
        continue;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < 4) {
        await response.arrayBuffer();
        await Bun.sleep(200 * 2 ** attempt);
        continue;
      }
      return response;
    }
  };
  const getVersioned = async (key: string) => {
    const response = await request(`${object(key)}?alt=media`);
    if (response.status === 404) {
      await response.arrayBuffer();
      return null;
    }
    if (!response.ok)
      throw new Error(
        `gcs get ${key}: ${response.status} ${(await response.text()).slice(0, 200)}`,
      );
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      etag: response.headers.get('x-goog-generation') ?? '',
    };
  };
  /** A write; `generation` "0" means only if absent. `false` when the precondition failed. */
  const put = async (key: string, bytes: Uint8Array, generation?: string) => {
    const params = new URLSearchParams({ uploadType: 'media', name: key });
    if (generation !== undefined) params.set('ifGenerationMatch', generation);
    const response = await request(
      `${API}/upload/storage/v1/b/${bucket}/o?${params}`,
      {
        method: 'POST',
        headers: {
          'content-type': key.endsWith('.json')
            ? 'application/json'
            : key.endsWith('.js')
              ? 'application/javascript'
              : 'application/octet-stream',
        },
        body: new Uint8Array(bytes),
      },
    );
    if (response.status === 412) {
      await response.arrayBuffer();
      return false;
    }
    if (!response.ok)
      throw new Error(
        `gcs put ${key}: ${response.status} ${(await response.text()).slice(0, 200)}`,
      );
    await response.arrayBuffer();
    return true;
  };
  return {
    url: `gs://${bucket}`,
    async get(key) {
      return (await getVersioned(key))?.bytes ?? null;
    },
    getVersioned,
    put: (key, bytes, options) =>
      put(key, bytes, options?.ifAbsent === true ? '0' : undefined),
    putIfVersion: (key, bytes, etag) => put(key, bytes, etag ?? '0'),
    async has(key) {
      const response = await request(object(key));
      await response.arrayBuffer();
      return response.ok;
    },
    async delete(key) {
      const response = await request(object(key), { method: 'DELETE' });
      await response.arrayBuffer();
      if (!response.ok && response.status !== 404)
        throw new Error(`gcs delete ${key}: ${response.status}`);
    },
    async list(prefix) {
      const out: string[] = [];
      let pageToken: string | undefined;
      do {
        const params = new URLSearchParams({
          prefix,
          fields: 'items(name),nextPageToken',
        });
        if (pageToken !== undefined) params.set('pageToken', pageToken);
        const response = await request(
          `${API}/storage/v1/b/${bucket}/o?${params}`,
        );
        if (!response.ok)
          throw new Error(`gcs list ${prefix}: ${response.status}`);
        const page: { items?: { name: string }[]; nextPageToken?: string } =
          await response.json();
        out.push(...(page.items ?? []).map((item) => item.name));
        pageToken = page.nextPageToken;
      } while (pageToken !== undefined);
      return out;
    },
  };
}
