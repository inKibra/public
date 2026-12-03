/**
 * Tests for matchesFilter/matchesFilters, migrated from
 * `@inkibra/query-cache`'s "Query DSL - Filter Matching" suite and adapted to
 * the canonical `operator:`/`firstValue`/`secondValue`/`values` payload shape.
 */

import { describe, expect, test } from 'bun:test';
import { matchesFilter, matchesFilters } from './match';
import { type FilterExpression, type Filters, Operators } from './types';

type BrandId = string & { readonly __brand: 'BrandId' };
type FilterOwner = {
  status: 'open' | 'closed';
  ownerId: BrandId;
  rank: number;
  labels: readonly ('red' | 'blue')[];
};

describe('matchesFilter', () => {
  test('null presence matches missing and null, not present falsy values', () => {
    for (const value of [null, undefined])
      expect(matchesFilter(value, { operator: Operators.IS_NULL })).toBe(true);
    for (const value of [false, 0, '', [], {}, 'null'])
      expect(matchesFilter(value, { operator: Operators.IS_NULL })).toBe(false);
    expect(
      matchesFilters({}, { optional: { operator: Operators.IS_NULL } }),
    ).toBe(true);
    expect(
      matchesFilters(
        { optional: false },
        { optional: { operator: Operators.IS_NULL } },
      ),
    ).toBe(false);
  });
  test('eq matches exact value', () => {
    expect(
      matchesFilter('active', { operator: Operators.EQUAL, value: 'active' }),
    ).toBe(true);
    expect(
      matchesFilter('inactive', {
        operator: Operators.EQUAL,
        value: 'active',
      }),
    ).toBe(false);
  });

  test('eq matches numbers', () => {
    expect(matchesFilter(42, { operator: Operators.EQUAL, value: 42 })).toBe(
      true,
    );
    expect(matchesFilter(43, { operator: Operators.EQUAL, value: 42 })).toBe(
      false,
    );
  });

  test('eq matches booleans', () => {
    expect(
      matchesFilter(true, { operator: Operators.EQUAL, value: true }),
    ).toBe(true);
    expect(
      matchesFilter(false, { operator: Operators.EQUAL, value: true }),
    ).toBe(false);
  });

  test('notEq matches non-equal values', () => {
    expect(
      matchesFilter('other', {
        operator: Operators.NOT_EQUAL,
        value: 'active',
      }),
    ).toBe(true);
    expect(
      matchesFilter('active', {
        operator: Operators.NOT_EQUAL,
        value: 'active',
      }),
    ).toBe(false);
  });

  test('gt matches greater values', () => {
    expect(
      matchesFilter(101, { operator: Operators.GREATER_THAN, value: 100 }),
    ).toBe(true);
    expect(
      matchesFilter(100, { operator: Operators.GREATER_THAN, value: 100 }),
    ).toBe(false);
    expect(
      matchesFilter(99, { operator: Operators.GREATER_THAN, value: 100 }),
    ).toBe(false);
  });

  test('lt matches lesser values', () => {
    expect(
      matchesFilter(49, { operator: Operators.LESS_THAN, value: 50 }),
    ).toBe(true);
    expect(
      matchesFilter(50, { operator: Operators.LESS_THAN, value: 50 }),
    ).toBe(false);
    expect(
      matchesFilter(51, { operator: Operators.LESS_THAN, value: 50 }),
    ).toBe(false);
  });

  test('gte matches greater or equal values', () => {
    expect(
      matchesFilter(11, {
        operator: Operators.GREATER_THAN_OR_EQUAL,
        value: 10,
      }),
    ).toBe(true);
    expect(
      matchesFilter(10, {
        operator: Operators.GREATER_THAN_OR_EQUAL,
        value: 10,
      }),
    ).toBe(true);
    expect(
      matchesFilter(9, {
        operator: Operators.GREATER_THAN_OR_EQUAL,
        value: 10,
      }),
    ).toBe(false);
  });

  test('lte matches lesser or equal values', () => {
    expect(
      matchesFilter(19, { operator: Operators.LESS_THAN_OR_EQUAL, value: 20 }),
    ).toBe(true);
    expect(
      matchesFilter(20, { operator: Operators.LESS_THAN_OR_EQUAL, value: 20 }),
    ).toBe(true);
    expect(
      matchesFilter(21, { operator: Operators.LESS_THAN_OR_EQUAL, value: 20 }),
    ).toBe(false);
  });

  test('between matches values in range', () => {
    const expr: Filters = {
      operator: Operators.BETWEEN,
      firstValue: 10,
      secondValue: 100,
    };
    expect(matchesFilter(50, expr)).toBe(true);
    expect(matchesFilter(10, expr)).toBe(true);
    expect(matchesFilter(100, expr)).toBe(true);
    expect(matchesFilter(9, expr)).toBe(false);
    expect(matchesFilter(101, expr)).toBe(false);
  });

  test.each([
    { name: 'lower bound', value: '2026-01-01T00:00:00.000Z', expected: true },
    {
      name: 'inside interval',
      value: '2026-01-01T00:00:00.500Z',
      expected: true,
    },
    { name: 'upper bound', value: '2026-01-01T00:00:01.000Z', expected: true },
    {
      name: 'before interval',
      value: '2025-12-31T23:59:59.999Z',
      expected: false,
    },
    {
      name: 'after interval',
      value: '2026-01-01T00:00:01.001Z',
      expected: false,
    },
    { name: 'missing', value: undefined, expected: false },
    { name: 'null', value: null, expected: false },
  ])('string between: $name', ({ value, expected }) => {
    expect(
      matchesFilter(value, {
        operator: Operators.BETWEEN,
        firstValue: '2026-01-01T00:00:00.000Z',
        secondValue: '2026-01-01T00:00:01.000Z',
      }),
    ).toBe(expected);
  });

  test('between rejects mixed value and bound types without numeric coercion', () => {
    expect(
      matchesFilter(15, {
        operator: Operators.BETWEEN,
        firstValue: '10',
        secondValue: '20',
      }),
    ).toBe(false);
    expect(
      matchesFilter('15', {
        operator: Operators.BETWEEN,
        firstValue: 10,
        secondValue: 20,
      }),
    ).toBe(false);
  });

  test('in matches values in list', () => {
    const expr: Filters = { operator: Operators.IN, values: ['a', 'b', 'c'] };
    expect(matchesFilter('a', expr)).toBe(true);
    expect(matchesFilter('d', expr)).toBe(false);
  });

  test('notIn matches values not in list', () => {
    const expr: Filters = {
      operator: Operators.NOT_IN,
      values: ['a', 'b', 'c'],
    };
    expect(matchesFilter('d', expr)).toBe(true);
    expect(matchesFilter('a', expr)).toBe(false);
  });

  test('anyIn matches arrays with any value', () => {
    const expr: Filters = { operator: Operators.ANY_IN, values: ['a', 'b'] };
    expect(matchesFilter(['a', 'x'], expr)).toBe(true);
    expect(matchesFilter(['x', 'y'], expr)).toBe(false);
  });

  test('everyIn matches arrays containing every requested value', () => {
    const expr: Filters = { operator: Operators.EVERY_IN, values: ['a', 'b'] };
    expect(matchesFilter(['a', 'b', 'c'], expr)).toBe(true);
    expect(matchesFilter(['a', 'c'], expr)).toBe(false);
  });

  test('notAnyIn matches arrays containing none of the requested values', () => {
    const expr: Filters = {
      operator: Operators.NOT_ANY_IN,
      values: ['a', 'b'],
    };
    expect(matchesFilter(['x', 'y'], expr)).toBe(true);
    expect(matchesFilter(['a', 'x'], expr)).toBe(false);
  });

  test('notEveryIn matches arrays missing at least one requested value', () => {
    const expr: Filters = {
      operator: Operators.NOT_EVERY_IN,
      values: ['a', 'b'],
    };
    expect(matchesFilter(['a', 'c'], expr)).toBe(true);
    expect(matchesFilter(['a', 'b', 'c'], expr)).toBe(false);
  });

  test('likeAnd matches strings containing all terms', () => {
    const expr: Filters = {
      operator: Operators.LIKE_AND,
      values: ['hello', 'world'],
    };
    expect(matchesFilter('Hello World', expr)).toBe(true);
    expect(matchesFilter('Hello There', expr)).toBe(false);
  });

  test('likeOr matches strings containing any term', () => {
    const expr: Filters = {
      operator: Operators.LIKE_OR,
      values: ['hello', 'world'],
    };
    expect(matchesFilter('Hello There', expr)).toBe(true);
    expect(matchesFilter('Goodbye', expr)).toBe(false);
  });

  describe('edge semantics (canonical corrections)', () => {
    test('missing (undefined) field never matches any operator, including negated ones', () => {
      expect(
        matchesFilter(undefined, { operator: Operators.EQUAL, value: 'x' }),
      ).toBe(false);
      expect(
        matchesFilter(undefined, { operator: Operators.NOT_EQUAL, value: 'x' }),
      ).toBe(false);
      expect(
        matchesFilter(undefined, {
          operator: Operators.IN,
          values: ['x', 'y'],
        }),
      ).toBe(false);
      expect(
        matchesFilter(undefined, {
          operator: Operators.NOT_IN,
          values: ['x', 'y'],
        }),
      ).toBe(false);
      expect(
        matchesFilter(undefined, {
          operator: Operators.LIKE_AND,
          values: ['x'],
        }),
      ).toBe(false);
      expect(
        matchesFilter(undefined, {
          operator: Operators.ANY_IN,
          values: ['x'],
        }),
      ).toBe(false);
    });

    test('null field never matches any operator', () => {
      expect(matchesFilter(null, { operator: Operators.EQUAL, value: 5 })).toBe(
        false,
      );
      expect(
        matchesFilter(null, { operator: Operators.NOT_EQUAL, value: 5 }),
      ).toBe(false);
      expect(
        matchesFilter(null, { operator: Operators.GREATER_THAN, value: 5 }),
      ).toBe(false);
    });

    test('gt/lt compare strings lexicographically', () => {
      expect(
        matchesFilter('banana', {
          operator: Operators.GREATER_THAN,
          value: 'apple',
        }),
      ).toBe(true);
      expect(
        matchesFilter('apple', {
          operator: Operators.GREATER_THAN,
          value: 'banana',
        }),
      ).toBe(false);
      expect(
        matchesFilter('apple', {
          operator: Operators.LESS_THAN,
          value: 'banana',
        }),
      ).toBe(true);
      expect(
        matchesFilter('banana', {
          operator: Operators.LESS_THAN,
          value: 'apple',
        }),
      ).toBe(false);
    });

    test('empty in([])/anyIn([]) match nothing', () => {
      expect(matchesFilter('a', { operator: Operators.IN, values: [] })).toBe(
        false,
      );
      expect(
        matchesFilter(['a'], { operator: Operators.ANY_IN, values: [] }),
      ).toBe(false);
    });

    test('empty notIn([]) matches every row with the field present', () => {
      expect(
        matchesFilter('a', { operator: Operators.NOT_IN, values: [] }),
      ).toBe(true);
      expect(
        matchesFilter(undefined, { operator: Operators.NOT_IN, values: [] }),
      ).toBe(false);
    });

    test('empty everyIn([]) vacuously matches every row with the field present', () => {
      expect(
        matchesFilter(['x', 'y'], { operator: Operators.EVERY_IN, values: [] }),
      ).toBe(true);
      expect(
        matchesFilter([], { operator: Operators.EVERY_IN, values: [] }),
      ).toBe(true);
      expect(
        matchesFilter(undefined, { operator: Operators.EVERY_IN, values: [] }),
      ).toBe(false);
    });

    test('empty notEveryIn([]) matches nothing', () => {
      expect(
        matchesFilter(['x', 'y'], {
          operator: Operators.NOT_EVERY_IN,
          values: [],
        }),
      ).toBe(false);
      expect(
        matchesFilter(undefined, {
          operator: Operators.NOT_EVERY_IN,
          values: [],
        }),
      ).toBe(false);
    });

    test('empty notAnyIn([]) matches every row with the field present', () => {
      expect(
        matchesFilter(['x', 'y'], {
          operator: Operators.NOT_ANY_IN,
          values: [],
        }),
      ).toBe(true);
      expect(
        matchesFilter([], { operator: Operators.NOT_ANY_IN, values: [] }),
      ).toBe(true);
      expect(
        matchesFilter(undefined, {
          operator: Operators.NOT_ANY_IN,
          values: [],
        }),
      ).toBe(false);
    });

    test('likeAnd([]) vacuously matches every row with the field present', () => {
      expect(
        matchesFilter('anything', { operator: Operators.LIKE_AND, values: [] }),
      ).toBe(true);
      expect(
        matchesFilter(undefined, { operator: Operators.LIKE_AND, values: [] }),
      ).toBe(false);
    });

    test('likeOr([]) matches nothing', () => {
      expect(
        matchesFilter('anything', { operator: Operators.LIKE_OR, values: [] }),
      ).toBe(false);
    });

    test('likeAnd/likeOr treat wildcard characters in a term as literals, never patterns', () => {
      const percentTerm: Filters = {
        operator: Operators.LIKE_AND,
        values: ['%'],
      };
      expect(matchesFilter('a%b', percentTerm)).toBe(true);
      expect(matchesFilter('axb', percentTerm)).toBe(false);

      const underscoreTerm: Filters = {
        operator: Operators.LIKE_OR,
        values: ['_'],
      };
      expect(matchesFilter('a_b', underscoreTerm)).toBe(true);
      expect(matchesFilter('axb', underscoreTerm)).toBe(false);
    });

    test('a present non-array value never matches under any array-containment operator', () => {
      const nonArrayValues: unknown[] = ['a-string', { value: 'x' }, 42];
      const operators = [
        Operators.ANY_IN,
        Operators.EVERY_IN,
        Operators.NOT_ANY_IN,
        Operators.NOT_EVERY_IN,
      ] as const;
      for (const value of nonArrayValues) {
        for (const operator of operators) {
          expect(matchesFilter(value, { operator, values: ['x'] })).toBe(false);
        }
      }
    });
  });
});

describe('matchesFilters', () => {
  test('matches entity with all filters', () => {
    const entity = { status: 'active', count: 50, name: 'Test Item' };
    const filters: Record<string, Filters> = {
      status: { operator: Operators.EQUAL, value: 'active' },
      count: { operator: Operators.GREATER_THAN_OR_EQUAL, value: 10 },
    };

    expect(matchesFilters(entity, filters)).toBe(true);
  });

  test('fails if any filter fails', () => {
    const entity = { status: 'inactive', count: 50 };
    const filters: Record<string, Filters> = {
      status: { operator: Operators.EQUAL, value: 'active' },
      count: { operator: Operators.GREATER_THAN_OR_EQUAL, value: 10 },
    };

    expect(matchesFilters(entity, filters)).toBe(false);
  });

  test('passes with empty filters', () => {
    const entity = { anything: 'works' };
    expect(matchesFilters(entity, {})).toBe(true);
  });
});

describe('recursive filter expressions', () => {
  test('fields and nested groups compose as AND, with nested OR branches', () => {
    const expression = {
      status: { operator: Operators.EQUAL, value: 'open' },
      $and: [
        {
          $or: [
            { rank: { operator: Operators.GREATER_THAN, value: 10 } },
            { labels: { operator: Operators.ANY_IN, values: ['red'] } },
          ],
        },
      ],
    } satisfies FilterExpression<FilterOwner>;

    expect(
      matchesFilters(
        { status: 'open', rank: 11, labels: ['blue'] },
        expression,
      ),
    ).toBe(true);
    expect(
      matchesFilters(
        { status: 'open', rank: 10, labels: ['blue'] },
        expression,
      ),
    ).toBe(false);
    expect(
      matchesFilters(
        { status: 'closed', rank: 11, labels: ['red'] },
        expression,
      ),
    ).toBe(false);
  });
  test('empty groups retain boolean identities', () => {
    expect(matchesFilters({}, { $and: [] })).toBe(true);
    expect(matchesFilters({}, { $or: [] })).toBe(false);
  });
});

function filterOwnershipProofs(brandedOwnerId: BrandId) {
  const expression: FilterExpression<FilterOwner> = {
    status: { operator: Operators.IN, values: ['open'] },
    ownerId: { operator: Operators.EQUAL, value: brandedOwnerId },
    rank: { operator: Operators.BETWEEN, firstValue: 1, secondValue: 3 },
    labels: { operator: Operators.EVERY_IN, values: ['red'] },
  };
  void expression;
  const badStatus: FilterExpression<FilterOwner> = {
    // @ts-expect-error status only admits its literal union
    status: { operator: Operators.EQUAL, value: 'pending' },
  };
  void badStatus;
  const badRank: FilterExpression<FilterOwner> = {
    // @ts-expect-error rank does not admit string operands
    rank: { operator: Operators.GREATER_THAN, value: '3' },
  };
  void badRank;
  const badLabels: FilterExpression<FilterOwner> = {
    // @ts-expect-error readonly string-array elements stay string literals
    labels: { operator: Operators.ANY_IN, values: [1] },
  };
  void badLabels;
  const extraVariable: FilterExpression<FilterOwner> = {
    // @ts-expect-error arbitrary field names are not part of FilterOwner
    tenantId: { operator: Operators.EQUAL, value: 'tenant-1' },
  };
  void extraVariable;
  const unsupportedGroup: FilterExpression<FilterOwner> = {
    // @ts-expect-error only $and and $or are reserved group keys
    $not: [],
  };
  void unsupportedGroup;
}
void filterOwnershipProofs;
