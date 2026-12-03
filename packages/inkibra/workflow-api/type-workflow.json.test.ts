import { expect, test } from 'bun:test';
import { JsonValue } from '@inkibra/api-base/json-value';
import { type Snapshot } from './type-workflow';

test('the snapshot boundary accepts immutable JSON collections without consumer casts', () => {
  const frozen = Object.freeze({
    batches: Object.freeze([
      Object.freeze({ values: Object.freeze([1, null]) }),
    ]),
  }) satisfies JsonValue;
  const snapshot: Snapshot<typeof frozen> = frozen;
  expect(JsonValue.equals(snapshot, { batches: [{ values: [1, null] }] })).toBe(
    true,
  );
});
