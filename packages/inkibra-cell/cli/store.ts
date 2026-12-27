// Where a deployment's releases and each environment's state live: the
// environment's bucket, next to celld's own records, or a directory for
// development and tests.
//
//   deployments/<d>/bundles/<sha256>.js           content-addressed bundles (written once)
//   deployments/<d>/bundles/<sha256>.js.gz        the same, gzipped (a release record's `encoding: gzip`)
//   deployments/<d>/releases/<release>.json       release records: bundle, manifest, who, when
//   deployments/<d>/storage/<sha256>.js           storage artifacts: versions, migrations, housekeeping (written once)
//   deployments/<d>/envs/<env>/ledger/<n>.json   every change to the environment, in order (`ledger.ts`)
//   deployments/<d>/envs/<env>/state.json         the state after the newest entry: a cache
//   deployments/<d>/envs/<env>/health/<node>.json each node's per-release counts and the entry it has applied
//   deployments/<d>/checkpoints/<id>/...          checkpoints: every cell's database at one moment
//
// An environment's state sits next to celld's own records because it shares
// their readers: every node of the environment already reads the bucket.

import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  renameSync,
  openSync,
  closeSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  objectStoreClient,
  type ResolvedObjectStore,
} from '../cell/object-store';

export type Store = {
  get(key: string): Promise<Uint8Array | null>;
  /** Writes `key`; with `ifAbsent`, only when nothing is there (`false`: something was). */
  put(
    key: string,
    bytes: Uint8Array,
    options?: { ifAbsent?: boolean },
  ): Promise<boolean>;
  has(key: string): Promise<boolean>;
  /** The object and its version (an ETag), for a conditional write after (spike 12). */
  getVersioned(
    key: string,
  ): Promise<{ bytes: Uint8Array; etag: string } | null>;
  /** Writes only if the object is still at `etag` (`null`: only if absent); `false` when it moved. */
  putIfVersion(
    key: string,
    bytes: Uint8Array,
    etag: string | null,
  ): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
  /** Removes `key` (nothing to remove is not an error). */
  delete(key: string): Promise<void>;
  /** A description for output (`file:///...`, `s3://...`). */
  readonly url: string;
};

const contentTag = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

export function directoryStore(root: string): Store {
  const path = (key: string) => join(root, key);
  /** A lock file per key makes a directory store's conditional write atomic across processes. */
  const locked = async <T>(key: string, body: () => T): Promise<T> => {
    mkdirSync(dirname(path(key)), { recursive: true });
    const lock = `${path(key)}.lock`;
    for (let attempt = 0; ; attempt++) {
      try {
        closeSync(openSync(lock, 'wx'));
        break;
      } catch {
        if (attempt > 500) throw new Error(`${key}: locked`);
        await Bun.sleep(5);
      }
    }
    try {
      return body();
    } finally {
      unlinkSync(lock);
    }
  };
  const write = (key: string, bytes: Uint8Array) => {
    mkdirSync(dirname(path(key)), { recursive: true });
    const partial = `${path(key)}.${process.pid}.partial`;
    writeFileSync(partial, bytes);
    renameSync(partial, path(key));
  };
  return {
    url: `file://${root}`,
    async get(key) {
      return existsSync(path(key))
        ? new Uint8Array(readFileSync(path(key)))
        : null;
    },
    async put(key, bytes, options) {
      if (options?.ifAbsent === true)
        return locked(key, () => {
          if (existsSync(path(key))) return false;
          write(key, bytes);
          return true;
        });
      write(key, bytes);
      return true;
    },
    async getVersioned(key) {
      if (!existsSync(path(key))) return null;
      const bytes = new Uint8Array(readFileSync(path(key)));
      return { bytes, etag: contentTag(bytes) };
    },
    async putIfVersion(key, bytes, etag) {
      return locked(key, () => {
        const now = existsSync(path(key))
          ? contentTag(new Uint8Array(readFileSync(path(key))))
          : null;
        if (now !== etag) return false;
        write(key, bytes);
        return true;
      });
    },
    async has(key) {
      return existsSync(path(key));
    },
    async delete(key) {
      if (existsSync(path(key))) unlinkSync(path(key));
    },
    async list(prefix) {
      const dir = path(prefix);
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => !name.endsWith('.lock') && !name.endsWith('.partial'))
        .map((name) => `${prefix}${prefix.endsWith('/') ? '' : '/'}${name}`);
    },
  };
}

/**
 * Retries a bucket operation through transient failures: a request that did
 * not complete (a reset, a failed TLS handshake) or a 429/5xx answer, a few
 * times with backoff. Every operation here is safe to repeat: reads, whole-
 * object writes of the same bytes, and conditional writes (a repeated one
 * that already landed answers "precondition failed", which the callers
 * handle: a bundle already there, a pointer re-read).
 */
async function retrying<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const message =
        error instanceof Error
          ? `${error.name} ${error.message}`
          : String(error);
      const transient =
        /EPROTO|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket|TLS|fetch failed|timed out|: (429|500|502|503|504) /i.test(
          message,
        );
      if (!transient || attempt >= 4) throw error;
      await Bun.sleep(200 * 2 ** attempt + Math.random() * 200);
    }
  }
}

/** An S3-compatible bucket (R2, MinIO): conditional writes are `If-None-Match: *` and `If-Match` (spike 12). */
export function bucketStore(settings: ResolvedObjectStore): Store {
  const raw = objectStoreClient(settings);
  const client: Pick<
    typeof raw,
    'head' | 'get' | 'put' | 'putIf' | 'delete' | 'list'
  > = {
    head: (key) => retrying(() => raw.head(key)),
    get: (key, options) => retrying(() => raw.get(key, options)),
    put: (key, body, options) => retrying(() => raw.put(key, body, options)),
    putIf: (key, body, condition, options) =>
      retrying(() => raw.putIf(key, body, condition, options)),
    delete: (key) => retrying(() => raw.delete(key)),
    list: (options) => retrying(() => raw.list(options)),
  };
  return {
    url: `s3://${settings.bucket}`,
    async get(key) {
      const found = await client.get(key);
      return found === null ? null : found.bytes;
    },
    async put(key, bytes, options) {
      const contentType = contentTypeOf(key);
      if (options?.ifAbsent === true)
        return (
          (await client.putIf(
            key,
            new Uint8Array(bytes),
            { absent: true },
            { contentType },
          )) !== null
        );
      await client.put(key, new Uint8Array(bytes), { contentType });
      return true;
    },
    async getVersioned(key) {
      const found = await client.get(key);
      return found === null
        ? null
        : { bytes: found.bytes, etag: found.info.etag };
    },
    async putIfVersion(key, bytes, etag) {
      const condition =
        etag === null ? { absent: true as const } : { etagMatches: etag };
      return (
        (await client.putIf(key, new Uint8Array(bytes), condition, {
          contentType: contentTypeOf(key),
        })) !== null
      );
    },
    async has(key) {
      return (await client.head(key)) !== null;
    },
    async delete(key) {
      await client.delete(key);
    },
    async list(prefix) {
      const out: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.list({
          prefix,
          ...(cursor === undefined ? {} : { cursor }),
        });
        out.push(...page.objects.map((o) => o.key));
        cursor = page.cursor;
      } while (cursor !== undefined);
      return out;
    },
  };
}

const contentTypeOf = (key: string) =>
  key.endsWith('.json')
    ? 'application/json'
    : key.endsWith('.js')
      ? 'application/javascript'
      : 'application/octet-stream';

/** How a release stores a bundle: absent for the script itself. */
export type BundleEncoding = 'gzip';

/** A bundle as a release names it: its script's SHA-256 and size, and how it is stored. */
export type BundleReference = {
  sha256: string;
  bytes: number;
  encoding?: BundleEncoding;
};

/** A stored bundle's bytes as the script (`encoding` from its reference). */
export function bundleScript(
  stored: Uint8Array,
  encoding: BundleEncoding | undefined,
): Uint8Array {
  return encoding === 'gzip' ? Bun.gunzipSync(new Uint8Array(stored)) : stored;
}

export const keys = {
  /** A bundle by its script's SHA-256, as it is stored: the script, or gzipped (`.js.gz`). */
  bundle: (d: string, sha: string, encoding?: BundleEncoding) =>
    `deployments/${d}/bundles/${sha}.js${encoding === 'gzip' ? '.gz' : ''}`,
  release: (d: string, release: string) =>
    `deployments/${d}/releases/${release}.json`,
  storage: (d: string, sha: string) => `deployments/${d}/storage/${sha}.js`,
  /** A release's asset index, by its SHA-256 (the node reads `assets.json` under that directory). */
  assetIndex: (d: string, sha: string) =>
    `deployments/${d}/assets/${sha}/assets.json`,
  /** An asset's body, by its SHA-256: where celld's resolver looks (`asset_blob_key`), under the deployment. */
  assetBlob: (d: string, sha: string) =>
    `deployments/${d}/deploy-blobs/assets/sha256/${sha.slice(0, 2)}/${sha}`,
  state: (d: string, env: string) => `deployments/${d}/envs/${env}/state.json`,
  ledger: (d: string, env: string) => `deployments/${d}/envs/${env}/ledger`,
  ledgerEntry: (d: string, env: string, n: number) =>
    `deployments/${d}/envs/${env}/ledger/${String(n).padStart(8, '0')}.json`,
  health: (d: string, env: string) => `deployments/${d}/envs/${env}/health`,
  /** What the environment's processes printed, as each node wrote it (`logs.ts`). */
  logs: (d: string, env: string) => `deployments/${d}/envs/${env}/logs`,
  checkpoint: (d: string, id: string) => `deployments/${d}/checkpoints/${id}`,
  secrets: (d: string, sha: string) => `deployments/${d}/secrets/${sha}.json`,
  fleetKey: (fleet: string) => `routing/${fleet}/key.json`,
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const toJson = (value: unknown) =>
  encoder.encode(`${JSON.stringify(value, null, 2)}\n`);
export async function readJson<T>(
  store: Store,
  key: string,
): Promise<T | null> {
  const bytes = await store.get(key);
  return bytes === null ? null : (JSON.parse(decoder.decode(bytes)) as T);
}
