/**
 * Filter URL DSL - parsing/serialization
 *
 * Filter syntax (URL-friendly), byte-identical to the legacy
 * `@inkibra/query-cache` `query-dsl.ts` wire format:
 * - eq:value          → equals
 * - isNull:           → null or absent
 * - notEq:value       → not equals
 * - gt:value          → greater than
 * - lt:value          → less than
 * - gte:value         → greater than or equal
 * - lte:value         → less than or equal
 * - between:min:max   → between range
 * - in:a,b,c          → in list
 * - notIn:a,b,c       → not in list
 * - anyIn:a,b,c       → array contains any
 * - everyIn:a,b,c     → array contains all
 * - notAnyIn:a,b,c    → array contains none (new)
 * - notEveryIn:a,b,c  → array missing at least one (new)
 * - likeAnd:a,b       → contains all terms
 * - likeOr:a,b        → contains any term
 *
 * The wire token (`between`) and the runtime `Operators.BETWEEN` value
 * (`'bt'`) are independent layers — this DSL never emits or parses `'bt'`.
 */

import { type FilterExpression, type Filters, Operators } from './types';

const FILTER_PREFIX = 'filter.';

// ============================================================================
// Types
// ============================================================================

/** URL DSL operator tokens (the wire vocabulary, not the runtime `Operators` values). */
export type FilterOperator =
  | 'eq'
  | 'isNull'
  | 'notEq'
  | 'gt'
  | 'lt'
  | 'gte'
  | 'lte'
  | 'between'
  | 'in'
  | 'notIn'
  | 'anyIn'
  | 'everyIn'
  | 'notAnyIn'
  | 'notEveryIn'
  | 'likeAnd'
  | 'likeOr';

export type SortDirection = 'asc' | 'desc';

export type QueryParams = {
  /** Filter expressions by field name, with optional recursive groups. */
  filter?: FilterExpression<Record<string, unknown>>;

  /** Sort direction */
  sort?: SortDirection;

  /** Field to sort by */
  sortKey?: string;

  /** Cursor: get items after this value */
  after?: string;

  /** Cursor: get items before this value */
  before?: string;

  /** Maximum items to return */
  limit?: number;
};

export type SerializedQueryParams = {
  filter?: Record<string, string>;
  sort?: SortDirection;
  sortKey?: string;
  after?: string;
  before?: string;
  limit?: number;
};

// ============================================================================
// Parsing
// ============================================================================

/**
 * Parse a value string into its proper type
 */
function parseValue(str: string): string | number | boolean {
  // Boolean
  if (str === 'true') return true;
  if (str === 'false') return false;

  // Number
  const num = Number(str);
  if (!isNaN(num) && str.trim() !== '') return num;

  // String
  return str;
}

/**
 * Parse a filter string into a canonical filter expression.
 * @example parseFilter('eq:active') → { operator: Operators.EQUAL, value: 'active' }
 * @example parseFilter('in:a,b,c') → { operator: Operators.IN, values: ['a', 'b', 'c'] }
 */
export function parseFilter(filterStr: string): Filters {
  const colonIndex = filterStr.indexOf(':');
  if (colonIndex === -1) {
    // Default to eq if no operator
    return { operator: Operators.EQUAL, value: filterStr } as Filters;
  }

  const token = filterStr.slice(0, colonIndex) as FilterOperator;
  const rest = filterStr.slice(colonIndex + 1);

  switch (token) {
    case 'isNull':
      if (rest !== '') throw new Error(`Invalid null filter: ${filterStr}`);
      return { operator: Operators.IS_NULL };
    case 'eq':
      return { operator: Operators.EQUAL, value: parseValue(rest) } as Filters;
    case 'notEq':
      return {
        operator: Operators.NOT_EQUAL,
        value: parseValue(rest),
      } as Filters;

    case 'gt':
      return {
        operator: Operators.GREATER_THAN,
        value: parseValue(rest) as string | number,
      } as Filters;
    case 'lt':
      return {
        operator: Operators.LESS_THAN,
        value: parseValue(rest) as string | number,
      } as Filters;
    case 'gte':
      return {
        operator: Operators.GREATER_THAN_OR_EQUAL,
        value: parseValue(rest) as string | number,
      } as Filters;
    case 'lte':
      return {
        operator: Operators.LESS_THAN_OR_EQUAL,
        value: parseValue(rest) as string | number,
      } as Filters;

    case 'between': {
      const parts = rest.split(':');
      if (
        parts.length !== 2 ||
        parts[0] === undefined ||
        parts[1] === undefined
      ) {
        throw new Error(`Invalid between filter: ${filterStr}`);
      }
      return {
        operator: Operators.BETWEEN,
        firstValue: parseValue(parts[0]) as string | number,
        secondValue: parseValue(parts[1]) as string | number,
      } as Filters;
    }

    case 'in':
      return {
        operator: Operators.IN,
        values: rest.split(',').map(parseValue),
      } as Filters;
    case 'notIn':
      return {
        operator: Operators.NOT_IN,
        values: rest.split(',').map(parseValue),
      } as Filters;
    case 'anyIn':
      return {
        operator: Operators.ANY_IN,
        values: rest.split(',').map(parseValue),
      } as Filters;
    case 'everyIn':
      return {
        operator: Operators.EVERY_IN,
        values: rest.split(',').map(parseValue),
      } as Filters;
    case 'notAnyIn':
      return {
        operator: Operators.NOT_ANY_IN,
        values: rest.split(',').map(parseValue),
      } as Filters;
    case 'notEveryIn':
      return {
        operator: Operators.NOT_EVERY_IN,
        values: rest.split(',').map(parseValue),
      } as Filters;

    case 'likeAnd':
      return {
        operator: Operators.LIKE_AND,
        values: rest.split(','),
      } as Filters;
    case 'likeOr':
      return {
        operator: Operators.LIKE_OR,
        values: rest.split(','),
      } as Filters;

    default:
      throw new Error(`Unknown filter operator: ${token}`);
  }
}

/**
 * Parse serialized query params into QueryParams
 */
export function parseQueryParams(params: SerializedQueryParams): QueryParams {
  const result: QueryParams = {};

  if (params.filter) {
    result.filter = {};
    for (const [key, value] of Object.entries(params.filter)) {
      result.filter[key] = parseFilter(value);
    }
  }

  if (params.sort) result.sort = params.sort;
  if (params.sortKey) result.sortKey = params.sortKey;
  if (params.after) result.after = params.after;
  if (params.before) result.before = params.before;
  if (params.limit !== undefined) result.limit = params.limit;

  return result;
}

// ============================================================================
// Serialization
// ============================================================================

/**
 * Serialize a canonical filter expression to string.
 * @example serializeFilter({ operator: Operators.EQUAL, value: 'active' }) → 'eq:active'
 */
export function serializeFilter(expr: Filters): string {
  switch (expr.operator) {
    case Operators.IS_NULL:
      return 'isNull:';
    case Operators.EQUAL:
      return `eq:${expr.value}`;
    case Operators.NOT_EQUAL:
      return `notEq:${expr.value}`;
    case Operators.GREATER_THAN:
      return `gt:${expr.value}`;
    case Operators.LESS_THAN:
      return `lt:${expr.value}`;
    case Operators.GREATER_THAN_OR_EQUAL:
      return `gte:${expr.value}`;
    case Operators.LESS_THAN_OR_EQUAL:
      return `lte:${expr.value}`;

    case Operators.BETWEEN:
      return `between:${expr.firstValue}:${expr.secondValue}`;

    case Operators.IN:
      return `in:${expr.values.join(',')}`;
    case Operators.NOT_IN:
      return `notIn:${expr.values.join(',')}`;
    case Operators.ANY_IN:
      return `anyIn:${expr.values.join(',')}`;
    case Operators.EVERY_IN:
      return `everyIn:${expr.values.join(',')}`;
    case Operators.NOT_ANY_IN:
      return `notAnyIn:${expr.values.join(',')}`;
    case Operators.NOT_EVERY_IN:
      return `notEveryIn:${expr.values.join(',')}`;

    case Operators.LIKE_AND:
      return `likeAnd:${expr.values.join(',')}`;
    case Operators.LIKE_OR:
      return `likeOr:${expr.values.join(',')}`;
    default: {
      const exhaustiveOperator: never = expr;
      throw new Error(
        `Unsupported filter operator: ${String(exhaustiveOperator)}`,
      );
    }
  }
}

/**
 * Serialize QueryParams to SerializedQueryParams (for URL/API use)
 */
export function serializeQueryParams(
  params: QueryParams,
): SerializedQueryParams {
  const result: SerializedQueryParams = {};

  if (params.filter) {
    result.filter = {};
    for (const [key, expr] of Object.entries(params.filter)) {
      if (
        key === '$and' ||
        key === '$or' ||
        expr === undefined ||
        Array.isArray(expr) ||
        !('operator' in expr)
      ) {
        throw new Error(
          'Nested filter groups are not supported by the flat URL filter DSL',
        );
      }
      result.filter[key] = serializeFilter(expr);
    }
  }

  if (params.sort) result.sort = params.sort;
  if (params.sortKey) result.sortKey = params.sortKey;
  if (params.after) result.after = params.after;
  if (params.before) result.before = params.before;
  if (params.limit !== undefined) result.limit = params.limit;

  return result;
}

// ============================================================================
// URL Helpers
// ============================================================================

/**
 * Convert QueryParams to URLSearchParams
 */
export function toURLSearchParams(params: QueryParams): URLSearchParams {
  const searchParams = new URLSearchParams();
  const serialized = serializeQueryParams(params);

  if (serialized.filter) {
    for (const [key, value] of Object.entries(serialized.filter)) {
      searchParams.set(`${FILTER_PREFIX}${key}`, value);
    }
  }

  if (serialized.sort) searchParams.set('sort', serialized.sort);
  if (serialized.sortKey) searchParams.set('sortKey', serialized.sortKey);
  if (serialized.after) searchParams.set('after', serialized.after);
  if (serialized.before) searchParams.set('before', serialized.before);
  if (serialized.limit !== undefined)
    searchParams.set('limit', String(serialized.limit));

  return searchParams;
}

/**
 * Parse URLSearchParams into QueryParams
 */
export function fromURLSearchParams(
  searchParams: URLSearchParams,
): QueryParams {
  const serialized: SerializedQueryParams = {};

  // Extract filters (filter.fieldName=value)
  const filter: Record<string, string> = {};
  for (const [key, value] of Array.from(searchParams.entries())) {
    if (key.startsWith(FILTER_PREFIX)) {
      filter[key.slice(FILTER_PREFIX.length)] = value;
    }
  }
  if (Object.keys(filter).length > 0) {
    serialized.filter = filter;
  }

  const sort = searchParams.get('sort');
  if (sort === 'asc' || sort === 'desc') serialized.sort = sort;

  const sortKey = searchParams.get('sortKey');
  if (sortKey) serialized.sortKey = sortKey;

  const after = searchParams.get('after');
  if (after) serialized.after = after;

  const before = searchParams.get('before');
  if (before) serialized.before = before;

  const limit = searchParams.get('limit');
  if (limit !== null) {
    const parsedLimit = Number(limit);
    if (Number.isInteger(parsedLimit) && parsedLimit >= 0) {
      serialized.limit = parsedLimit;
    }
  }

  return parseQueryParams(serialized);
}
