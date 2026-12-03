/**
 * Golden URL fixtures — two tiers.
 *
 * LEGACY: byte-for-byte serialized strings captured from
 * `@inkibra/query-cache`'s `query-dsl.ts` output (pre-extraction, this
 * package did not yet exist) for every operator it already supported. The
 * capture script and raw output are recorded alongside this package's
 * introduction. These strings must parse under canonical semantics and
 * reserialize byte-identically — proving the wire format did not move when
 * the implementation did.
 *
 * NEW-WIRE: `notAnyIn`/`notEveryIn`, absent from the legacy DSL, get their
 * tokens explicitly pinned here under canonical semantics.
 */

import { describe, expect, test } from 'bun:test';
import { parseFilter, serializeFilter, toURLSearchParams } from '../lib/dsl';
import { matchesFilter } from '../lib/match';
import { type Filters, Operators } from '../lib/types';

// Captured verbatim from `@inkibra/query-cache/query-dsl.ts` output before
// that implementation was deleted (see the capture script and raw JSON
// output recorded alongside this package's introduction).
const LEGACY_GOLDEN: ReadonlyArray<{ canonical: Filters; serialized: string }> =
  [
    {
      canonical: { operator: Operators.EQUAL, value: 'active' },
      serialized: 'eq:active',
    },
    {
      canonical: { operator: Operators.EQUAL, value: 42 },
      serialized: 'eq:42',
    },
    {
      canonical: { operator: Operators.EQUAL, value: true },
      serialized: 'eq:true',
    },
    {
      canonical: { operator: Operators.EQUAL, value: false },
      serialized: 'eq:false',
    },
    {
      canonical: { operator: Operators.NOT_EQUAL, value: 'inactive' },
      serialized: 'notEq:inactive',
    },
    {
      canonical: { operator: Operators.NOT_EQUAL, value: 7 },
      serialized: 'notEq:7',
    },
    {
      canonical: { operator: Operators.GREATER_THAN, value: 100 },
      serialized: 'gt:100',
    },
    {
      canonical: { operator: Operators.LESS_THAN, value: 50 },
      serialized: 'lt:50',
    },
    {
      canonical: { operator: Operators.GREATER_THAN_OR_EQUAL, value: 10 },
      serialized: 'gte:10',
    },
    {
      canonical: { operator: Operators.LESS_THAN_OR_EQUAL, value: 20 },
      serialized: 'lte:20',
    },
    {
      canonical: {
        operator: Operators.BETWEEN,
        firstValue: 10,
        secondValue: 100,
      },
      serialized: 'between:10:100',
    },
    {
      canonical: {
        operator: Operators.BETWEEN,
        firstValue: -5,
        secondValue: 5,
      },
      serialized: 'between:-5:5',
    },
    {
      canonical: { operator: Operators.IN, values: ['a', 'b', 'c'] },
      serialized: 'in:a,b,c',
    },
    {
      canonical: { operator: Operators.IN, values: [1, 2, 3] },
      serialized: 'in:1,2,3',
    },
    {
      canonical: { operator: Operators.NOT_IN, values: ['x', 'y', 'z'] },
      serialized: 'notIn:x,y,z',
    },
    {
      canonical: { operator: Operators.ANY_IN, values: ['tag1', 'tag2'] },
      serialized: 'anyIn:tag1,tag2',
    },
    {
      canonical: { operator: Operators.EVERY_IN, values: ['a', 'b'] },
      serialized: 'everyIn:a,b',
    },
    {
      canonical: { operator: Operators.LIKE_AND, values: ['hello', 'world'] },
      serialized: 'likeAnd:hello,world',
    },
    {
      canonical: { operator: Operators.LIKE_AND, values: ['single'] },
      serialized: 'likeAnd:single',
    },
    {
      canonical: { operator: Operators.LIKE_OR, values: ['foo', 'bar', 'baz'] },
      serialized: 'likeOr:foo,bar,baz',
    },
  ];

// Captured verbatim from `@inkibra/query-cache`'s `toURLSearchParams` for a
// multi-field QueryParams (commas, colons, booleans, numbers, multi-term
// likes, sort/cursor params) before the legacy implementation was deleted.
const LEGACY_URL_GOLDEN =
  'filter.status=eq%3Aactive&filter.count=between%3A10%3A100&filter.tags=anyIn%3Aa%2Cb%2Cc&filter.priority=gt%3A5&filter.name=likeAnd%3Ahello%2Cworld&sort=desc&sortKey=createdAt&after=cursor123&limit=20';

describe('golden fixtures - legacy tier', () => {
  for (const { canonical, serialized } of LEGACY_GOLDEN) {
    test(`serializes ${serialized} byte-identically`, () => {
      expect(serializeFilter(canonical)).toBe(serialized);
    });

    test(`parses ${serialized} under unchanged semantics and reserializes identically`, () => {
      const parsed = parseFilter(serialized);
      expect(parsed).toEqual(canonical);
      expect(serializeFilter(parsed)).toBe(serialized);
    });
  }

  test('full-query URLSearchParams output reproduces the pre-change capture byte-for-byte', () => {
    const urlParams = toURLSearchParams({
      filter: {
        status: { operator: Operators.EQUAL, value: 'active' },
        count: {
          operator: Operators.BETWEEN,
          firstValue: 10,
          secondValue: 100,
        },
        tags: { operator: Operators.ANY_IN, values: ['a', 'b', 'c'] },
        priority: { operator: Operators.GREATER_THAN, value: 5 },
        name: { operator: Operators.LIKE_AND, values: ['hello', 'world'] },
      },
      sort: 'desc',
      sortKey: 'createdAt',
      after: 'cursor123',
      limit: 20,
    });

    expect(urlParams.toString()).toBe(LEGACY_URL_GOLDEN);
  });
});

describe('golden fixtures - new-wire tier', () => {
  test('notAnyIn serializes to the pinned notAnyIn:a,b,c token', () => {
    expect(
      serializeFilter({
        operator: Operators.NOT_ANY_IN,
        values: ['a', 'b', 'c'],
      }),
    ).toBe('notAnyIn:a,b,c');
  });

  test('notEveryIn serializes to the pinned notEveryIn:a,b,c token', () => {
    expect(
      serializeFilter({
        operator: Operators.NOT_EVERY_IN,
        values: ['a', 'b', 'c'],
      }),
    ).toBe('notEveryIn:a,b,c');
  });

  test('notAnyIn parses, reserializes, and round-trips through URLSearchParams', () => {
    const parsed = parseFilter('notAnyIn:a,b,c');
    expect(parsed).toEqual({
      operator: Operators.NOT_ANY_IN,
      values: ['a', 'b', 'c'],
    });
    expect(serializeFilter(parsed)).toBe('notAnyIn:a,b,c');

    const urlParams = toURLSearchParams({ filter: { tags: parsed } });
    expect(urlParams.get('filter.tags')).toBe('notAnyIn:a,b,c');
  });

  test('notEveryIn parses, reserializes, and round-trips through URLSearchParams', () => {
    const parsed = parseFilter('notEveryIn:a,b,c');
    expect(parsed).toEqual({
      operator: Operators.NOT_EVERY_IN,
      values: ['a', 'b', 'c'],
    });
    expect(serializeFilter(parsed)).toBe('notEveryIn:a,b,c');

    const urlParams = toURLSearchParams({ filter: { tags: parsed } });
    expect(urlParams.get('filter.tags')).toBe('notEveryIn:a,b,c');
  });

  test('notAnyIn/notEveryIn evaluate under canonical (negated anyIn/everyIn) semantics', () => {
    expect(
      matchesFilter(['x', 'y'], {
        operator: Operators.NOT_ANY_IN,
        values: ['a', 'b'],
      }),
    ).toBe(true);
    expect(
      matchesFilter(['a', 'x'], {
        operator: Operators.NOT_ANY_IN,
        values: ['a', 'b'],
      }),
    ).toBe(false);
    expect(
      matchesFilter(['a', 'c'], {
        operator: Operators.NOT_EVERY_IN,
        values: ['a', 'b'],
      }),
    ).toBe(true);
    expect(
      matchesFilter(['a', 'b', 'c'], {
        operator: Operators.NOT_EVERY_IN,
        values: ['a', 'b'],
      }),
    ).toBe(false);
  });
});
