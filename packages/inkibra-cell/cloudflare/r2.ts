// R2's binding API over the native object-store client (spike 11).

import type {
  ByteRange,
  ObjectInfo,
  ObjectStoreClient,
} from '../cell/object-store';

type R2HttpMetadata = {
  contentType?: string;
  contentEncoding?: string;
  contentDisposition?: string;
  contentLanguage?: string;
  cacheControl?: string;
};

export class R2Object {
  readonly version: string;
  readonly checksums = {};
  readonly storageClass = 'Standard';
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly uploaded: Date;
  readonly httpMetadata: R2HttpMetadata;
  readonly customMetadata: Record<string, string>;
  constructor(
    info: ObjectInfo,
    readonly range?: { offset: number; length: number },
  ) {
    this.key = info.key;
    this.size = info.size;
    this.etag = info.etag;
    this.uploaded = info.uploaded;
    this.httpMetadata =
      info.contentType === undefined ? {} : { contentType: info.contentType };
    this.customMetadata = info.metadata;
    this.version = info.etag;
  }
  get httpEtag(): string {
    return `"${this.etag}"`;
  }
  writeHttpMetadata(headers: Headers): void {
    if (this.httpMetadata.contentType !== undefined)
      headers.set('content-type', this.httpMetadata.contentType);
  }
}

export class R2ObjectBody extends R2Object {
  readonly #bytes: Uint8Array<ArrayBuffer>;
  #used = false;
  constructor(
    info: ObjectInfo,
    bytes: Uint8Array<ArrayBuffer>,
    range?: { offset: number; length: number },
  ) {
    super(info, range);
    this.#bytes = bytes;
  }
  get body(): ReadableStream<Uint8Array> {
    this.#used = true;
    const bytes = this.#bytes;
    return new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }
  get bodyUsed(): boolean {
    return this.#used;
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    this.#used = true;
    return this.#bytes.slice().buffer;
  }
  async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    this.#used = true;
    return this.#bytes.slice();
  }
  async text(): Promise<string> {
    return new TextDecoder().decode(await this.bytes());
  }
  async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }
  async blob(): Promise<Blob> {
    return new Blob([await this.bytes()], {
      type: this.httpMetadata.contentType,
    });
  }
}

async function bodyBytes(value: unknown): Promise<Uint8Array<ArrayBuffer>> {
  if (value === null || value === undefined) return new Uint8Array();
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    );
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  if (value instanceof ReadableStream)
    return new Uint8Array(await new Response(value).arrayBuffer());
  throw new TypeError('R2 put: unsupported value');
}

export { bodyBytes };

/**
 * R2's `ssecKey`, a key of the caller's to encrypt an object with. It is
 * taken and NOT applied: the object is stored under the store's own
 * encryption only, and is read back without the key.
 */
export type SsecKey = ArrayBuffer | ArrayBufferView | string;

export type R2UploadedPart = {
  partNumber: number;
  etag: string;
};

export type R2MultipartOptions = {
  httpMetadata?: R2HttpMetadata | Headers;
  customMetadata?: Record<string, string>;
  ssecKey?: SsecKey;
};

export type R2MultipartUpload = {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    value: unknown,
    options?: { ssecKey?: SsecKey },
  ): Promise<R2UploadedPart>;
  abort(): Promise<void>;
  complete(uploadedParts: R2UploadedPart[]): Promise<R2Object>;
};

function extractHttpMetadata(
  input?: R2HttpMetadata | Headers,
): R2HttpMetadata | undefined {
  if (!input) return undefined;
  if (input instanceof Headers) {
    return {
      contentType: input.get('content-type') ?? undefined,
    };
  }
  return input;
}

function multipartHandle(
  client: ObjectStoreClient,
  key: string,
  uploadId: string,
): R2MultipartUpload {
  return {
    key,
    uploadId,
    async uploadPart(
      partNumber: number,
      value: unknown,
      _options?: { ssecKey?: SsecKey },
    ): Promise<R2UploadedPart> {
      const body = await bodyBytes(value);
      return client.uploadPart(key, uploadId, partNumber, body);
    },
    async abort(): Promise<void> {
      await client.abortMultipartUpload(key, uploadId);
    },
    async complete(uploadedParts: R2UploadedPart[]): Promise<R2Object> {
      const info = await client.completeMultipartUpload(
        key,
        uploadId,
        uploadedParts,
      );
      return new R2Object(info);
    },
  };
}

export function r2Bucket(client: ObjectStoreClient) {
  return {
    async head(key: string): Promise<R2Object | null> {
      const info = await client.head(key);
      return info === null ? null : new R2Object(info);
    },
    async get(
      key: string,
      options?: {
        range?: ByteRange | Headers;
        ssecKey?: SsecKey;
      },
    ): Promise<R2ObjectBody | null> {
      const range =
        options?.range instanceof Headers ? undefined : options?.range;
      const found = await client.get(
        key,
        range === undefined ? undefined : { range },
      );
      if (found === null) return null;
      return new R2ObjectBody(found.info, found.bytes, found.range);
    },
    async put(
      key: string,
      value: unknown,
      options?: {
        httpMetadata?: R2HttpMetadata | Headers;
        customMetadata?: Record<string, string>;
        ssecKey?: SsecKey;
      },
    ): Promise<R2Object | null> {
      const body = await bodyBytes(value);
      const http = extractHttpMetadata(options?.httpMetadata);
      const info = await client.put(key, body, {
        ...(http?.contentType === undefined
          ? {}
          : { contentType: http.contentType }),
        metadata: options?.customMetadata ?? {},
      });
      return new R2Object(info);
    },
    async delete(keys: string | string[]): Promise<void> {
      for (const key of typeof keys === 'string' ? [keys] : keys)
        await client.delete(key);
    },
    async list(options?: { prefix?: string; limit?: number; cursor?: string }) {
      const listed = await client.list(options);
      return {
        objects: listed.objects.map((info) => new R2Object(info)),
        truncated: listed.truncated,
        cursor: listed.cursor,
        delimitedPrefixes: [],
      };
    },
    async createMultipartUpload(
      key: string,
      options?: R2MultipartOptions,
    ): Promise<R2MultipartUpload> {
      const http = extractHttpMetadata(options?.httpMetadata);
      const { uploadId } = await client.createMultipartUpload(key, {
        ...(http?.contentType === undefined
          ? {}
          : { contentType: http.contentType }),
        metadata: options?.customMetadata ?? {},
      });
      return multipartHandle(client, key, uploadId);
    },
    resumeMultipartUpload(key: string, uploadId: string): R2MultipartUpload {
      return multipartHandle(client, key, uploadId);
    },
  };
}
