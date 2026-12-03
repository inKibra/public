import {
  type BooleanFilter as CanonicalBooleanFilter,
  type FilterExpression as CanonicalFilterExpression,
  type FilterFor as CanonicalFilterFor,
  type Filters as CanonicalFilters,
  type NumberArrayFilter as CanonicalNumberArrayFilter,
  type NumberFilter as CanonicalNumberFilter,
  Operators as CanonicalOperators,
  type StringArrayFilter as CanonicalStringArrayFilter,
  type StringFilter as CanonicalStringFilter,
} from '@inkibra/filters';

/**
 * Canonical recursive filter contracts re-exported for observable-cache
 * consumers. Their source of truth remains `@inkibra/filters`.
 */
export type FilterExpression<TFields extends object> =
  CanonicalFilterExpression<TFields>;
export type FilterFor<TValue> = CanonicalFilterFor<TValue>;

/**
 * A filter map whose fields are restricted to `K` and whose operands retain
 * the exact field types declared by `T`. Boolean groups recurse over the same
 * selected field map and are evaluated as part of the canonical expression.
 */
export type Filter<T, K extends keyof T> = CanonicalFilterExpression<
  Pick<T, K>
>;

export namespace Filter {
  export type Filters = CanonicalFilters;
  export type FilterExpression<TFields extends object> =
    CanonicalFilterExpression<TFields>;
  export type FilterFor<TValue> = CanonicalFilterFor<TValue>;
  export import Operators = CanonicalOperators;

  export type NumberFilter = CanonicalNumberFilter;
  export type StringFilter = CanonicalStringFilter;
  export type BooleanFilter = CanonicalBooleanFilter;
  export type StringArrayFilter = CanonicalStringArrayFilter;
  export type NumberArrayFilter = CanonicalNumberArrayFilter;
}

/**
 * Extract sortable keys from filterable keys.
 * Only string and number types are orderable (can use >, < operators).
 * Boolean and array types are excluded as they don't support ordering.
 */
export type SortableKeys<T, K extends keyof T> = {
  [P in K]: T[P] extends string | number ? P : never;
}[K];

/**
 * Generic cursor page info for cursor-based pagination.
 *
 * @typeParam TItem - The item type (must have an `id` field)
 * @typeParam TFilterableKeys - Keys that are filterable (constrained by DAL indexes)
 * @typeParam TSortKey - The key to sort/cursor by (must be sortable - string or number)
 *
 * @example
 * ```typescript
 * // For messages sorted by 'created' date
 * type MessagePageInfo = CursorPageInfo<Message, 'ownerId' | 'created', 'created'>;
 * ```
 */
export type CursorPageInfo<
  TItem extends { id: string },
  TFilterableKeys extends keyof TItem,
  TSortKey extends SortableKeys<TItem, TFilterableKeys>,
> = {
  /** The field the cursor is based on */
  sortKey: TSortKey;
  /** Cursor boundaries for the returned page */
  cursor: {
    /** Value of sort key for the first item in the page */
    first: TItem[TSortKey];
    /** ID of the first item */
    firstId: TItem['id'];
    /** Value of sort key for the last item in the page */
    last: TItem[TSortKey];
    /** ID of the last item */
    lastId: TItem['id'];
  };
  /** True if more items exist before the first item in this page */
  hasBefore: boolean;
  /** True if more items exist after the last item in this page */
  hasAfter: boolean;
};
