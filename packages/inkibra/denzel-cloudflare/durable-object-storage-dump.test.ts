import { expect, test } from 'bun:test';
import { decodeValue, encodeValue } from './durable-object-storage-dump';

test('stored values keep their types through a dump’s JSON', () => {
  const value = {
    text: 'hi',
    count: 3,
    missing: undefined,
    big: 2n ** 70n,
    nan: Number.NaN,
    at: new Date('2026-12-04T00:00:00.000Z'),
    bytes: new Uint8Array([1, 2, 255]),
    buffer: new Uint8Array([9, 8]).buffer,
    map: new Map<unknown, unknown>([
      ['a', 1],
      [2, new Set(['x'])],
    ]),
    pattern: /cell/giu,
    nested: [{ $dump: 'not a tag' }],
  };
  const through = decodeValue(JSON.parse(JSON.stringify(encodeValue(value))));
  expect(through).toEqual(value);
  const decoded = through as typeof value;
  expect(decoded.bytes).toBeInstanceOf(Uint8Array);
  expect(decoded.buffer).toBeInstanceOf(ArrayBuffer);
  expect(decoded.at).toBeInstanceOf(Date);
  expect(Number.isNaN(decoded.nan)).toBe(true);
});
