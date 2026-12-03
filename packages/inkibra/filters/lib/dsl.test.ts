/**
 * Tests for the URL DSL (parseFilter/serializeFilter, parseQueryParams/
 * serializeQueryParams, toURLSearchParams/fromURLSearchParams), migrated from
 * `@inkibra/query-cache`'s "Query DSL - Filter Parsing" and "Query DSL - URL
 * Parameters" suites and adapted to the canonical `operator:`/`firstValue`/
 * `secondValue`/`values` payload shape. Byte-for-byte wire compatibility is
 * covered separately by `golden.test.ts`.
 */

import { describe, expect, test } from 'bun:test';
import {
  fromURLSearchParams,
  parseFilter,
  parseQueryParams,
  type QueryParams,
  serializeFilter,
  serializeQueryParams,
  toURLSearchParams,
} from './dsl';
import { type Filters, Operators } from './types';

describe('parseFilter', () => {
  test('null-presence wire syntax has no operand and round-trips without changing literal equality', () => {
    expect(parseFilter('isNull:')).toEqual({ operator: Operators.IS_NULL });
    expect(serializeFilter({ operator: Operators.IS_NULL })).toBe('isNull:');
    expect(parseFilter('isNull')).toEqual({
      operator: Operators.EQUAL,
      value: 'isNull',
    });
    expect(() => parseFilter('isNull:false')).toThrow('Invalid null filter');
  });
  test('parses eq filter', () => {
    expect(parseFilter('eq:active')).toEqual({
      operator: Operators.EQUAL,
      value: 'active',
    });
  });

  test('parses eq with number', () => {
    expect(parseFilter('eq:42')).toEqual({
      operator: Operators.EQUAL,
      value: 42,
    });
  });

  test('parses eq with boolean true', () => {
    expect(parseFilter('eq:true')).toEqual({
      operator: Operators.EQUAL,
      value: true,
    });
  });

  test('parses eq with boolean false', () => {
    expect(parseFilter('eq:false')).toEqual({
      operator: Operators.EQUAL,
      value: false,
    });
  });

  test('defaults to eq when no operator', () => {
    expect(parseFilter('somevalue')).toEqual({
      operator: Operators.EQUAL,
      value: 'somevalue',
    });
  });

  test('parses notEq filter', () => {
    expect(parseFilter('notEq:inactive')).toEqual({
      operator: Operators.NOT_EQUAL,
      value: 'inactive',
    });
  });

  test('parses gt filter', () => {
    expect(parseFilter('gt:100')).toEqual({
      operator: Operators.GREATER_THAN,
      value: 100,
    });
  });

  test('parses lt filter', () => {
    expect(parseFilter('lt:50')).toEqual({
      operator: Operators.LESS_THAN,
      value: 50,
    });
  });

  test('parses gte filter', () => {
    expect(parseFilter('gte:10')).toEqual({
      operator: Operators.GREATER_THAN_OR_EQUAL,
      value: 10,
    });
  });

  test('parses lte filter', () => {
    expect(parseFilter('lte:20')).toEqual({
      operator: Operators.LESS_THAN_OR_EQUAL,
      value: 20,
    });
  });

  test('parses between filter', () => {
    expect(parseFilter('between:10:100')).toEqual({
      operator: Operators.BETWEEN,
      firstValue: 10,
      secondValue: 100,
    });
  });

  test('parses in filter', () => {
    expect(parseFilter('in:a,b,c')).toEqual({
      operator: Operators.IN,
      values: ['a', 'b', 'c'],
    });
  });

  test('parses in filter with numbers', () => {
    expect(parseFilter('in:1,2,3')).toEqual({
      operator: Operators.IN,
      values: [1, 2, 3],
    });
  });

  test('parses notIn filter', () => {
    expect(parseFilter('notIn:x,y,z')).toEqual({
      operator: Operators.NOT_IN,
      values: ['x', 'y', 'z'],
    });
  });

  test('parses anyIn filter', () => {
    expect(parseFilter('anyIn:tag1,tag2')).toEqual({
      operator: Operators.ANY_IN,
      values: ['tag1', 'tag2'],
    });
  });

  test('parses everyIn filter', () => {
    expect(parseFilter('everyIn:a,b')).toEqual({
      operator: Operators.EVERY_IN,
      values: ['a', 'b'],
    });
  });

  test('parses notAnyIn filter', () => {
    expect(parseFilter('notAnyIn:a,b')).toEqual({
      operator: Operators.NOT_ANY_IN,
      values: ['a', 'b'],
    });
  });

  test('parses notEveryIn filter', () => {
    expect(parseFilter('notEveryIn:a,b')).toEqual({
      operator: Operators.NOT_EVERY_IN,
      values: ['a', 'b'],
    });
  });

  test('parses likeAnd filter', () => {
    expect(parseFilter('likeAnd:hello,world')).toEqual({
      operator: Operators.LIKE_AND,
      values: ['hello', 'world'],
    });
  });

  test('parses likeOr filter', () => {
    expect(parseFilter('likeOr:foo,bar')).toEqual({
      operator: Operators.LIKE_OR,
      values: ['foo', 'bar'],
    });
  });

  test('throws on invalid between filter', () => {
    expect(() => parseFilter('between:10')).toThrow();
  });

  test('throws on unknown operator', () => {
    expect(() => parseFilter('unknown:value')).toThrow();
  });
});

describe('serializeFilter', () => {
  test('serializes eq filter', () => {
    expect(
      serializeFilter({ operator: Operators.EQUAL, value: 'active' }),
    ).toBe('eq:active');
  });

  test('serializes notEq filter', () => {
    expect(
      serializeFilter({ operator: Operators.NOT_EQUAL, value: 'inactive' }),
    ).toBe('notEq:inactive');
  });

  test('serializes comparison filters', () => {
    expect(
      serializeFilter({ operator: Operators.GREATER_THAN, value: 100 }),
    ).toBe('gt:100');
    expect(serializeFilter({ operator: Operators.LESS_THAN, value: 50 })).toBe(
      'lt:50',
    );
    expect(
      serializeFilter({
        operator: Operators.GREATER_THAN_OR_EQUAL,
        value: 10,
      }),
    ).toBe('gte:10');
    expect(
      serializeFilter({ operator: Operators.LESS_THAN_OR_EQUAL, value: 20 }),
    ).toBe('lte:20');
  });

  test('serializes between filter', () => {
    expect(
      serializeFilter({
        operator: Operators.BETWEEN,
        firstValue: 10,
        secondValue: 100,
      }),
    ).toBe('between:10:100');
  });

  test('serializes list filters', () => {
    expect(
      serializeFilter({ operator: Operators.IN, values: ['a', 'b', 'c'] }),
    ).toBe('in:a,b,c');
    expect(
      serializeFilter({ operator: Operators.NOT_IN, values: [1, 2, 3] }),
    ).toBe('notIn:1,2,3');
    expect(
      serializeFilter({ operator: Operators.ANY_IN, values: ['x', 'y'] }),
    ).toBe('anyIn:x,y');
    expect(
      serializeFilter({ operator: Operators.EVERY_IN, values: ['p', 'q'] }),
    ).toBe('everyIn:p,q');
    expect(
      serializeFilter({ operator: Operators.NOT_ANY_IN, values: ['p', 'q'] }),
    ).toBe('notAnyIn:p,q');
    expect(
      serializeFilter({
        operator: Operators.NOT_EVERY_IN,
        values: ['p', 'q'],
      }),
    ).toBe('notEveryIn:p,q');
  });

  test('serializes like filters', () => {
    expect(
      serializeFilter({
        operator: Operators.LIKE_AND,
        values: ['hello', 'world'],
      }),
    ).toBe('likeAnd:hello,world');
    expect(
      serializeFilter({ operator: Operators.LIKE_OR, values: ['foo', 'bar'] }),
    ).toBe('likeOr:foo,bar');
  });

  test('round-trips all filter types', () => {
    const filters: Filters[] = [
      { operator: Operators.EQUAL, value: 'test' },
      { operator: Operators.NOT_EQUAL, value: 123 },
      { operator: Operators.GREATER_THAN, value: 50 },
      { operator: Operators.LESS_THAN, value: 100 },
      { operator: Operators.GREATER_THAN_OR_EQUAL, value: 0 },
      { operator: Operators.LESS_THAN_OR_EQUAL, value: 999 },
      { operator: Operators.BETWEEN, firstValue: 10, secondValue: 20 },
      { operator: Operators.IN, values: ['a', 'b'] },
      { operator: Operators.NOT_IN, values: [1, 2] },
      { operator: Operators.ANY_IN, values: ['x'] },
      { operator: Operators.EVERY_IN, values: ['y', 'z'] },
      { operator: Operators.NOT_ANY_IN, values: ['w'] },
      { operator: Operators.NOT_EVERY_IN, values: ['v'] },
      { operator: Operators.LIKE_AND, values: ['hello'] },
      { operator: Operators.LIKE_OR, values: ['world'] },
    ];

    for (const filter of filters) {
      const serialized = serializeFilter(filter);
      const parsed = parseFilter(serialized);
      expect(parsed).toEqual(filter);
    }
  });
});

describe('toURLSearchParams and fromURLSearchParams', () => {
  test('converts simple query params', () => {
    const params: QueryParams = {
      sort: 'desc',
      sortKey: 'createdAt',
      limit: 20,
    };

    const urlParams = toURLSearchParams(params);
    expect(urlParams.get('sort')).toBe('desc');
    expect(urlParams.get('sortKey')).toBe('createdAt');
    expect(urlParams.get('limit')).toBe('20');
  });

  test('converts filters with filter. prefix', () => {
    const params: QueryParams = {
      filter: {
        status: { operator: Operators.EQUAL, value: 'active' },
        count: { operator: Operators.GREATER_THAN, value: 10 },
      },
    };

    const urlParams = toURLSearchParams(params);
    expect(urlParams.get('filter.status')).toBe('eq:active');
    expect(urlParams.get('filter.count')).toBe('gt:10');
  });

  test('round-trips query params', () => {
    const original: QueryParams = {
      filter: {
        status: { operator: Operators.EQUAL, value: 'active' },
        priority: { operator: Operators.IN, values: ['high', 'medium'] },
      },
      sort: 'asc',
      sortKey: 'name',
      after: 'cursor123',
      limit: 50,
    };

    const urlParams = toURLSearchParams(original);
    const parsed = fromURLSearchParams(urlParams);

    expect(parsed).toEqual(original);
  });

  test('handles cursor params', () => {
    const params: QueryParams = {
      after: 'abc123',
      before: 'xyz789',
    };

    const urlParams = toURLSearchParams(params);
    const parsed = fromURLSearchParams(urlParams);

    expect(parsed.after).toBe('abc123');
    expect(parsed.before).toBe('xyz789');
  });

  test('limit=0 is preserved, not dropped', () => {
    const urlParams = new URLSearchParams('limit=0');
    const parsed = fromURLSearchParams(urlParams);
    expect(parsed.limit).toBe(0);
  });

  test('a non-numeric limit is ignored', () => {
    const urlParams = new URLSearchParams('limit=abc');
    const parsed = fromURLSearchParams(urlParams);
    expect(parsed.limit).toBeUndefined();
  });

  test('a negative limit is ignored', () => {
    const urlParams = new URLSearchParams('limit=-5');
    const parsed = fromURLSearchParams(urlParams);
    expect(parsed.limit).toBeUndefined();
  });

  test('a fractional limit is ignored', () => {
    const urlParams = new URLSearchParams('limit=1.5');
    const parsed = fromURLSearchParams(urlParams);
    expect(parsed.limit).toBeUndefined();
  });

  test('a missing limit leaves limit undefined', () => {
    const urlParams = new URLSearchParams('sort=asc');
    const parsed = fromURLSearchParams(urlParams);
    expect(parsed.limit).toBeUndefined();
  });
});

describe('parseQueryParams and serializeQueryParams', () => {
  test('parses serialized filters', () => {
    const serialized = {
      filter: {
        status: 'eq:active',
        count: 'between:10:100',
      },
      sort: 'desc' as const,
      limit: 25,
    };

    const parsed = parseQueryParams(serialized);

    expect(parsed.filter?.status).toEqual({
      operator: Operators.EQUAL,
      value: 'active',
    });
    expect(parsed.filter?.count).toEqual({
      operator: Operators.BETWEEN,
      firstValue: 10,
      secondValue: 100,
    });
    expect(parsed.sort).toBe('desc');
    expect(parsed.limit).toBe(25);
  });

  test('round-trips query params', () => {
    const original: QueryParams = {
      filter: {
        tags: { operator: Operators.ANY_IN, values: ['a', 'b'] },
      },
      sortKey: 'updatedAt',
    };

    const serialized = serializeQueryParams(original);
    const parsed = parseQueryParams(serialized);

    expect(parsed).toEqual(original);
  });
});
