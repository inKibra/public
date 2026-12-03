import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  encodeSecretBindings,
  readSecretBinding,
  type SecretBindingManifest,
} from './secret-binding-codec';
import { validateParseSecretBindingManifest } from './secret-binding-codec.schemas';

const name = 'TEST_CONFIG';
const manifestKey = `${name}__MANIFEST`;
const firstPart = `${name}__PART_000`;
const secondPart = `${name}__PART_001`;

// Hash-counter output is deterministic and resists gzip; no random source or real secrets.
function deterministicText(length: number): string {
  const chunks: string[] = [];
  for (let index = 0; chunks.length * 64 < length; index++) {
    chunks.push(
      createHash('sha256')
        .update(`secret-codec-fixture:${index}`)
        .digest('hex'),
    );
  }
  return chunks.join('').slice(0, length);
}

function requiredBinding(
  bindings: Readonly<Record<string, string>>,
  key: string,
): string {
  const value = bindings[key];
  if (value === undefined) throw new Error(`Fixture missing binding ${key}`);
  return value;
}

function manifestOf(
  bindings: Readonly<Record<string, string>>,
): SecretBindingManifest {
  const parsed = validateParseSecretBindingManifest(
    requiredBinding(bindings, manifestKey),
  );
  if (!parsed.success)
    throw new Error('Encoder produced an invalid fixture manifest');
  return parsed.data;
}

function gzipEnvelope(bytes: Uint8Array): Record<string, string> {
  return {
    [firstPart]: gzipSync(bytes).toString('base64'),
    [manifestKey]: JSON.stringify({
      version: 1,
      encoding: 'gzip-base64',
      parts: 1,
      decodedBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }),
  };
}

test('multipart transport preserves exact Unicode bytes independent of binding enumeration order', () => {
  const value = `${deterministicText(32_000)}\n世界 / café / \u{10400}\u0000\r\n`;
  const encoded = encodeSecretBindings({ [name]: value });
  // The second part makes this a real multi-binding transport, not a compressible single-part case.
  requiredBinding(encoded, secondPart);
  for (const part of Object.values(encoded)) {
    expect(Buffer.byteLength(part, 'utf8')).toBeLessThanOrEqual(4000);
  }
  const reversed = Object.fromEntries(Object.entries(encoded).reverse());
  expect(readSecretBinding(reversed, name)).toBe(value);
});

test('native versus compressed transport uses the 4000-byte UTF-8 boundary, not character count', () => {
  const boundary = '\u{10400}'.repeat(1000);
  const native = encodeSecretBindings({ [name]: boundary });
  expect(requiredBinding(native, name)).toBe(boundary);
  expect(readSecretBinding(native, name)).toBe(boundary);
  const overBoundary = `${boundary}é`;
  const compressed = encodeSecretBindings({ [name]: overBoundary });
  expect(Object.hasOwn(compressed, name)).toBe(false);
  requiredBinding(compressed, firstPart);
  expect(readSecretBinding(compressed, name)).toBe(overBoundary);
});

test('manifest authority survives large to small to large updates with all stale bindings retained', () => {
  const first = deterministicText(32_000);
  const small = 'replacement: 世界';
  const final = `${deterministicText(12_000)}:updated`;
  const retained = { ...encodeSecretBindings({ [name]: first }) };
  Object.assign(retained, encodeSecretBindings({ [name]: small }));
  expect(readSecretBinding(retained, name)).toBe(small);
  Object.assign(retained, encodeSecretBindings({ [name]: final }));
  expect(readSecretBinding(retained, name)).toBe(final);
});

test('local bootstrap and encoded values enforce the decoded size boundary', () => {
  expect(readSecretBinding({}, name)).toBeUndefined();
  expect(readSecretBinding({ [name]: '' }, name)).toBe('');
  const maximum = deterministicText(65_536);
  expect(readSecretBinding({ [name]: maximum }, name)).toBe(maximum);
  expect(
    readSecretBinding(encodeSecretBindings({ [name]: maximum }), name),
  ).toBe(maximum);
  expect(() => encodeSecretBindings({ [name]: `${maximum}x` })).toThrow();
  expect(() => readSecretBinding({ [name]: `${maximum}x` }, name)).toThrow();
});

const multipart = encodeSecretBindings({ [name]: deterministicText(16_000) });
const originalManifest = manifestOf(multipart);
const malformedCases: Array<{
  name: string;
  mutate: () => Readonly<Record<string, unknown>>;
}> = [
  {
    name: 'missing required part',
    mutate: () => {
      const { [firstPart]: _missing, ...remaining } = multipart;
      return remaining;
    },
  },
  {
    name: 'swapped numbered parts',
    mutate: () => ({
      ...multipart,
      [firstPart]: requiredBinding(multipart, secondPart),
      [secondPart]: requiredBinding(multipart, firstPart),
    }),
  },
  {
    name: 'corrupted base64 payload',
    mutate: () => ({
      ...multipart,
      [firstPart]: `!${requiredBinding(multipart, firstPart).slice(1)}`,
    }),
  },
  {
    name: 'invalid gzip with valid base64',
    mutate: () => ({
      [firstPart]: 'AAAA',
      [manifestKey]: JSON.stringify({ ...originalManifest, parts: 1 }),
    }),
  },
  {
    name: 'wrong decoded length',
    mutate: () => ({
      ...multipart,
      [manifestKey]: JSON.stringify({
        ...originalManifest,
        decodedBytes: originalManifest.decodedBytes - 1,
      }),
    }),
  },
  {
    name: 'wrong payload hash',
    mutate: () => ({
      ...multipart,
      [manifestKey]: JSON.stringify({
        ...originalManifest,
        sha256: '0'.repeat(64),
      }),
    }),
  },
  {
    name: 'unsupported manifest version',
    mutate: () => ({
      ...multipart,
      [manifestKey]: JSON.stringify({ ...originalManifest, version: 2 }),
    }),
  },
  {
    name: 'malformed manifest JSON',
    mutate: () => ({ ...multipart, [manifestKey]: '{' }),
  },
  {
    name: 'present non-string manifest',
    mutate: () => ({ ...multipart, [manifestKey]: undefined }),
  },
  {
    name: 'oversized part',
    mutate: () => ({ ...multipart, [firstPart]: 'A'.repeat(4004) }),
  },
];

test.each(malformedCases)(
  'rejects $name without falling back to a retained native secret',
  ({ mutate }) => {
    expect(() =>
      readSecretBinding({ ...mutate(), [name]: 'stale-native-value' }, name),
    ).toThrow();
  },
);

test('identity manifests reject modified native bytes rather than treating them as local values', () => {
  const encoded = encodeSecretBindings({ [name]: 'original' });
  expect(() =>
    readSecretBinding({ ...encoded, [name]: 'tampered' }, name),
  ).toThrow();
});

test('rejects a manifest requesting more than 32 parts', () => {
  const envelope = encodeSecretBindings({ [name]: deterministicText(6000) });
  const manifest = manifestOf(envelope);
  expect(() =>
    readSecretBinding(
      {
        ...envelope,
        [manifestKey]: JSON.stringify({ ...manifest, parts: 33 }),
      },
      name,
    ),
  ).toThrow();
});

test('enforces the combined emitted and additional binding budget without rejecting its exact boundary', () => {
  const values = Object.fromEntries(
    Array.from({ length: 31 }, (_, index) => [
      `CONFIG_${index}`,
      `value-${index}`,
    ]),
  );
  const boundary = encodeSecretBindings(values, ['LOG_LEVEL', 'DATABASE_URL']);
  expect(readSecretBinding(boundary, 'CONFIG_30')).toBe('value-30');
  expect(() =>
    encodeSecretBindings(values, [
      'LOG_LEVEL',
      'DATABASE_URL',
      'ANOTHER_BINDING',
    ]),
  ).toThrow();
  expect(() => encodeSecretBindings({ [name]: 'value' }, [name])).toThrow();
  expect(() =>
    encodeSecretBindings({ [name]: 'value' }, [manifestKey]),
  ).toThrow();
});

test('rejects valid gzip that expands beyond the decoded budget even when its manifest claims a bounded size', () => {
  const expanded = Buffer.from('x'.repeat(65_537), 'utf8');
  const envelope = gzipEnvelope(expanded);
  const oversizedManifest = {
    version: 1,
    encoding: 'gzip-base64',
    parts: 1,
    decodedBytes: 65_536,
    sha256: createHash('sha256').update(expanded).digest('hex'),
  };
  expect(() =>
    readSecretBinding(
      { ...envelope, [manifestKey]: JSON.stringify(oversizedManifest) },
      name,
    ),
  ).toThrow();
});

test('rejects invalid UTF-8 even when compressed bytes, declared length and hash agree', () => {
  const envelope = gzipEnvelope(new Uint8Array([0xc3, 0x28]));
  expect(() => readSecretBinding(envelope, name)).toThrow();
});

test('preserves a leading Unicode BOM in identity and compressed values', () => {
  for (const value of ['\uFEFFnative', `\uFEFF${deterministicText(8000)}`]) {
    expect(
      readSecretBinding(encodeSecretBindings({ [name]: value }), name),
    ).toBe(value);
  }
});

test.each([
  { name: 'unpaired high surrogate', value: 'before\uD800after' },
  { name: 'unpaired low surrogate', value: 'before\uDC00after' },
])('rejects $name rather than silently replacing source text', ({ value }) => {
  expect(() => encodeSecretBindings({ [name]: value })).toThrow();
});
