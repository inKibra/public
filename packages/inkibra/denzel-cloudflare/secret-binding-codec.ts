import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { tags } from 'typia/lib/module';
import { validateParseSecretBindingManifest } from './secret-binding-codec.schemas';

const bindingByteLimit = 4000;
const decodedByteLimit = 65536;
const partLimit = 32;
export const secretBindingCountLimit = 64;
const reservedSuffix = /__(?:MANIFEST|PART_\d+)$/;

type ManifestBase = {
  version: 1;
  decodedBytes: number & tags.Type<'uint32'> & tags.Maximum<65536>;
  sha256: string & tags.Pattern<'^[0-9a-f]{64}$'>;
};

export type SecretBindingManifest = ManifestBase &
  (
    | { encoding: 'identity'; parts?: never }
    | {
        encoding: 'gzip-base64';
        parts: number &
          tags.Type<'uint32'> &
          tags.Minimum<1> &
          tags.Maximum<32>;
      }
  );

function invalid(name: string): Error {
  return new Error(`Invalid secret binding ${name}`);
}

function checkName(name: string): void {
  if (name.length === 0 || reservedSuffix.test(name)) throw invalid(name);
}

function manifestName(name: string): string {
  return `${name}__MANIFEST`;
}

function partName(name: string, index: number): string {
  return `${name}__PART_${index.toString().padStart(3, '0')}`;
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function encodeSecretBindings(
  values: Readonly<Record<string, string>>,
  additionalBindingNames: readonly string[] = [],
): Record<string, string> {
  const encoded: Record<string, string> = {};
  const names = new Set(additionalBindingNames);
  for (const name of Object.keys(values)) {
    checkName(name);
    if (names.has(name)) throw invalid(name);
  }
  const emit = (name: string, value: string) => {
    if (names.has(name)) throw invalid(name);
    if (Buffer.byteLength(value, 'utf8') > bindingByteLimit)
      throw invalid(name);
    Object.defineProperty(encoded, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    names.add(name);
    if (names.size > secretBindingCountLimit)
      throw new Error('Secret binding count exceeds limit');
  };
  if (names.size > secretBindingCountLimit)
    throw new Error('Secret binding count exceeds limit');
  for (const [name, value] of Object.entries(values)) {
    if (!value.isWellFormed()) throw invalid(name);
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length > decodedByteLimit) throw invalid(name);
    const base: ManifestBase = {
      version: 1,
      decodedBytes: bytes.length,
      sha256: digest(bytes),
    };
    let manifest: SecretBindingManifest;
    if (bytes.length <= bindingByteLimit) {
      manifest = { ...base, encoding: 'identity' };
      emit(name, value);
    } else {
      const compressed = gzipSync(bytes).toString('base64');
      const parts = Math.ceil(compressed.length / bindingByteLimit);
      if (parts > partLimit) throw invalid(name);
      manifest = { ...base, encoding: 'gzip-base64', parts };
      for (let index = 0; index < parts; index++) {
        emit(
          partName(name, index),
          compressed.slice(
            index * bindingByteLimit,
            (index + 1) * bindingByteLimit,
          ),
        );
      }
    }
    emit(manifestName(name), JSON.stringify(manifest));
  }
  return encoded;
}

export function readSecretBinding(
  bindings: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  checkName(name);
  const rawManifest = bindings[manifestName(name)];
  if (!Object.hasOwn(bindings, manifestName(name))) {
    if (!Object.hasOwn(bindings, name)) return undefined;
    const direct = bindings[name];
    if (
      typeof direct !== 'string' ||
      Buffer.byteLength(direct, 'utf8') > decodedByteLimit
    )
      throw invalid(name);
    return direct;
  }
  if (
    typeof rawManifest !== 'string' ||
    Buffer.byteLength(rawManifest, 'utf8') > bindingByteLimit
  )
    throw invalid(name);
  const parsed = validateParseSecretBindingManifest(rawManifest);
  if (!parsed.success) throw invalid(name);
  const manifest = parsed.data;
  let bytes: Uint8Array;
  if (manifest.encoding === 'identity') {
    const direct = bindings[name];
    if (
      typeof direct !== 'string' ||
      Buffer.byteLength(direct, 'utf8') > bindingByteLimit
    )
      throw invalid(name);
    bytes = Buffer.from(direct, 'utf8');
  } else {
    const parts: string[] = [];
    for (let index = 0; index < manifest.parts; index++) {
      const part = bindings[partName(name, index)];
      if (
        typeof part !== 'string' ||
        part.length === 0 ||
        Buffer.byteLength(part, 'utf8') > bindingByteLimit
      )
        throw invalid(name);
      if (index < manifest.parts - 1 && part.length !== bindingByteLimit)
        throw invalid(name);
      parts.push(part);
    }
    const compressed = parts.join('');
    if (
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        compressed,
      )
    )
      throw invalid(name);
    const payload = Buffer.from(compressed, 'base64');
    if (payload.toString('base64') !== compressed) throw invalid(name);
    try {
      bytes = gunzipSync(payload, { maxOutputLength: decodedByteLimit });
    } catch {
      throw invalid(name);
    }
  }
  if (
    bytes.length !== manifest.decodedBytes ||
    digest(bytes) !== manifest.sha256
  )
    throw invalid(name);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw invalid(name);
  }
}
