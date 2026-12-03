/**
 * `Filter.Operators` is a RUNTIME value re-export of `@inkibra/filters`'
 * `Operators` — many callers (`dal-compat.ts`, `cursor.ts`, and 60+ others
 * across the repo) evaluate `Filter.Operators.EQUAL` etc. at runtime. This
 * asserts it stayed a value (not types-only) and stayed identical to the
 * canonical source, not a forked copy.
 */

import { describe, expect, test } from 'bun:test';
import { Operators as CanonicalOperators } from '@inkibra/filters';
import { Filter } from './filter';

describe('Filter.Operators re-export', () => {
  test('is the same runtime object as the canonical Operators export', () => {
    expect(Filter.Operators).toBe(CanonicalOperators);
  });
});
