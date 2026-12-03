import { expect, test } from 'bun:test';
import { JsonValue } from './json-value';

const readonlySnapshot = Object.freeze({
  batches: Object.freeze([
    Object.freeze({ values: Object.freeze([1, null, 'nested', false]) }),
    Object.freeze({ values: Object.freeze([]) }),
  ]),
}) satisfies JsonValue;

const equalityCases = [
  {
    name: 'mutable and readonly nested collections have equal JSON meaning',
    other: {
      batches: [{ values: [1, null, 'nested', false] }, { values: [] }],
    },
    equal: true,
  },
  {
    name: 'nested array order remains significant',
    other: {
      batches: [{ values: [null, 1, 'nested', false] }, { values: [] }],
    },
    equal: false,
  },
  {
    name: 'nested array length remains significant',
    other: { batches: [{ values: [1, null, 'nested', false] }] },
    equal: false,
  },
  {
    name: 'array-shaped objects are not arrays',
    other: {
      batches: { 0: { values: [1, null, 'nested', false] }, 1: { values: [] } },
    },
    equal: false,
  },
] satisfies readonly { name: string; other: JsonValue; equal: boolean }[];

for (const { name, other, equal } of equalityCases) {
  test(name, () => {
    expect(JsonValue.equals(readonlySnapshot, other)).toBe(equal);
    expect(JsonValue.equals(other, readonlySnapshot)).toBe(equal);
  });
}

test('parsing frozen nested JSON preserves the snapshot across serialization', () => {
  const parsed = JsonValue.parse(readonlySnapshot);
  if (parsed.isErr()) throw new Error(`Invalid JSON: ${parsed.error.reason}`);
  expect(parsed.value).toEqual({
    batches: [{ values: [1, null, 'nested', false] }, { values: [] }],
  });
  expect(JsonValue.equals(parsed.value, readonlySnapshot)).toBe(true);
  const roundTrip = JsonValue.parse(JSON.parse(JSON.stringify(parsed.value)));
  if (roundTrip.isErr())
    throw new Error(`Invalid JSON: ${roundTrip.error.reason}`);
  expect(JsonValue.equals(roundTrip.value, readonlySnapshot)).toBe(true);
});
