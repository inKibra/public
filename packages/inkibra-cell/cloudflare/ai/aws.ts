// What the AWS providers share: Signature Version 4 (a request's headers,
// or a presigned URL for a WebSocket), and the event-stream framing
// (application/vnd.amazon.eventstream) Bedrock's streams and Transcribe's
// streaming API speak.

import { createHash, createHmac } from 'node:crypto';

export type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

const sha256 = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Uint8Array, data: string) =>
  createHmac('sha256', key).update(data).digest();
/** RFC 3986, as SigV4 canonicalizes. */
const encode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const stamp = (now: Date) => now.toISOString().replace(/[:-]|\.\d{3}/g, '');

function signingKey(
  secret: string,
  day: string,
  region: string,
  service: string,
): Buffer {
  return hmac(
    hmac(hmac(hmac(`AWS4${secret}`, day), region), service),
    'aws4_request',
  );
}

const canonicalQuery = (url: URL) =>
  [...url.searchParams]
    .map(([name, value]) => [encode(name), encode(value)] as const)
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
/**
 * The canonical path SigV4 signs. S3 aside, each segment of the path as
 * sent is URI-encoded once more: a model id's `:` goes as `%3A` and is
 * signed as `%253A` (Bedrock answers 403 otherwise).
 */
export const canonicalPath = (url: URL, service: string) =>
  service === 's3'
    ? url.pathname
    : url.pathname
        .split('/')
        .map((segment) => encode(encode(decodeURIComponent(segment))))
        .join('/');

/** The headers that sign `request` (its body given as bytes). */
export function signHeaders(
  credentials: AwsCredentials,
  region: string,
  service: string,
  method: string,
  url: URL,
  headers: Record<string, string>,
  body: Uint8Array | string,
  now = new Date(),
  /** Send `x-amz-content-sha256` (S3 needs it; every service takes it). */
  contentHash = true,
): Record<string, string> {
  const amzDate = stamp(now);
  const day = amzDate.slice(0, 8);
  const all: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name.toLowerCase(),
        value,
      ]),
    ),
    host: url.host,
    'x-amz-date': amzDate,
    ...(contentHash ? { 'x-amz-content-sha256': sha256(body) } : {}),
  };
  if (credentials.sessionToken !== undefined)
    all['x-amz-security-token'] = credentials.sessionToken;
  const names = Object.keys(all).sort();
  const canonical = [
    method,
    canonicalPath(url, service),
    canonicalQuery(url),
    names
      .map((name) => `${name}:${all[name]!.trim().replace(/\s+/g, ' ')}\n`)
      .join(''),
    names.join(';'),
    sha256(body),
  ].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join(
    '\n',
  );
  const signature = hmac(
    signingKey(credentials.secretAccessKey, day, region, service),
    toSign,
  ).toString('hex');
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

/** A presigned URL (the signature in the query), as Transcribe's WebSocket API takes it. */
export function presign(
  credentials: AwsCredentials,
  region: string,
  service: string,
  url: URL,
  expiresSeconds = 300,
  now = new Date(),
): URL {
  const amzDate = stamp(now);
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const signed = new URL(url);
  signed.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  signed.searchParams.set(
    'X-Amz-Credential',
    `${credentials.accessKeyId}/${scope}`,
  );
  signed.searchParams.set('X-Amz-Date', amzDate);
  signed.searchParams.set('X-Amz-Expires', String(expiresSeconds));
  if (credentials.sessionToken !== undefined)
    signed.searchParams.set('X-Amz-Security-Token', credentials.sessionToken);
  signed.searchParams.set('X-Amz-SignedHeaders', 'host');
  const canonical = [
    'GET',
    canonicalPath(signed, service),
    canonicalQuery(signed),
    `host:${signed.host}\n`,
    'host',
    sha256(''),
  ].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join(
    '\n',
  );
  signed.searchParams.set(
    'X-Amz-Signature',
    hmac(
      signingKey(credentials.secretAccessKey, day, region, service),
      toSign,
    ).toString('hex'),
  );
  return signed;
}

// ---- event streams ---------------------------------------------------------
//
// A message: total length (4), headers length (4), prelude CRC (4),
// headers, payload, message CRC (4); big-endian, CRC-32. A header: name
// length (1), name, type (1; 7 is a string: length (2), bytes).

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
export function crc32(bytes: Uint8Array, seed = 0): number {
  let crc = (seed ^ 0xffffffff) >>> 0;
  for (const byte of bytes)
    crc = (CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0;
  return (crc ^ 0xffffffff) >>> 0;
}

export type EventMessage = {
  headers: Record<string, string>;
  payload: Uint8Array;
};

export function encodeEvent(
  headers: Record<string, string>,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const key = encoder.encode(name);
    const text = encoder.encode(value);
    const header = new Uint8Array(1 + key.length + 1 + 2 + text.length);
    header[0] = key.length;
    header.set(key, 1);
    header[1 + key.length] = 7;
    new DataView(header.buffer).setUint16(2 + key.length, text.length);
    header.set(text, 4 + key.length);
    parts.push(header);
  }
  const headerLength = parts.reduce((sum, part) => sum + part.length, 0);
  const total = 12 + headerLength + payload.length + 4;
  const message = new Uint8Array(total);
  const view = new DataView(message.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerLength);
  view.setUint32(8, crc32(message.subarray(0, 8)));
  let at = 12;
  for (const part of parts) {
    message.set(part, at);
    at += part.length;
  }
  message.set(payload, at);
  view.setUint32(total - 4, crc32(message.subarray(0, total - 4)));
  return message;
}

export function decodeEvent(message: Uint8Array): EventMessage {
  const view = new DataView(
    message.buffer,
    message.byteOffset,
    message.byteLength,
  );
  const total = view.getUint32(0);
  const headerLength = view.getUint32(4);
  if (crc32(message.subarray(0, 8)) !== view.getUint32(8))
    throw new Error('event stream: the prelude is corrupt');
  if (crc32(message.subarray(0, total - 4)) !== view.getUint32(total - 4))
    throw new Error('event stream: the message is corrupt');
  const decoder = new TextDecoder();
  const headers: Record<string, string> = {};
  let at = 12;
  while (at < 12 + headerLength) {
    const nameLength = message[at]!;
    const name = decoder.decode(message.subarray(at + 1, at + 1 + nameLength));
    at += 1 + nameLength;
    const type = message[at]!;
    at += 1;
    if (type === 7 || type === 6) {
      const length = view.getUint16(at);
      headers[name] = decoder.decode(message.subarray(at + 2, at + 2 + length));
      at += 2 + length;
    } else if (type === 0 || type === 1) headers[name] = String(type === 0);
    else if (type === 2) at += 1;
    else if (type === 3) at += 2;
    else if (type === 4) at += 4;
    else if (type === 5 || type === 8) at += 8;
    else if (type === 9) at += 16;
    else throw new Error(`event stream: unknown header type ${type}`);
  }
  return { headers, payload: message.subarray(12 + headerLength, total - 4) };
}

/** The messages of an event stream's body, as they arrive. */
export async function* eventMessages(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<EventMessage> {
  let buffered = new Uint8Array(0);
  for await (const chunk of body) {
    const joined = new Uint8Array(buffered.length + chunk.length);
    joined.set(buffered);
    joined.set(chunk, buffered.length);
    buffered = joined;
    while (buffered.length >= 4) {
      const total = new DataView(
        buffered.buffer,
        buffered.byteOffset,
      ).getUint32(0);
      if (buffered.length < total) break;
      yield decodeEvent(buffered.subarray(0, total));
      buffered = buffered.slice(total);
    }
  }
}
