/**
 * Canonical filter expression vocabulary — operator constants and the
 * per-value-type filter unions every filter consumer (client cache matcher,
 * URL DSL, SQL driver) evaluates.
 *
 * `Operators` is a RUNTIME export, not types-only: `@inkibra/observable-cache`
 * re-exports it as `Filter.Operators`, and callers across the repo evaluate
 * `Filter.Operators.EQUAL` etc. at runtime. Its member VALUES are byte-equal
 * to the historical `@inkibra/observable-cache` `Filter.Operators` enum
 * values — do not change them without updating every SQL driver switch that
 * already speaks these strings.
 */
export enum Operators {
  GREATER_THAN = 'gt',
  GREATER_THAN_OR_EQUAL = 'gte',
  LESS_THAN = 'lt',
  LESS_THAN_OR_EQUAL = 'lte',
  BETWEEN = 'bt',
  EQUAL = 'eq',
  IS_NULL = 'isNull',
  LIKE_AND = 'likeAnd',
  LIKE_OR = 'likeOr',
  NOT_EQUAL = 'notEq',
  IN = 'in',
  NOT_IN = 'notIn',
  ANY_IN = 'anyIn',
  EVERY_IN = 'everyIn',
  NOT_ANY_IN = 'notAnyIn',
  NOT_EVERY_IN = 'notEveryIn',
}

/** Matches both explicit null and an absent field, never falsy present values. */
export type NullFilter = { operator: Operators.IS_NULL };

export type NumberFilter<TValue extends number = number> =
  | NullFilter
  | {
      operator:
        | Operators.EQUAL
        | Operators.NOT_EQUAL
        | Operators.GREATER_THAN
        | Operators.LESS_THAN
        | Operators.GREATER_THAN_OR_EQUAL
        | Operators.LESS_THAN_OR_EQUAL;
      value: TValue;
    }
  | {
      operator: Operators.IN | Operators.NOT_IN;
      values: readonly TValue[];
    }
  | {
      operator: Operators.BETWEEN;
      firstValue: TValue;
      secondValue: TValue;
    };

export type StringFilter<TValue extends string = string> =
  | NullFilter
  | {
      operator:
        | Operators.EQUAL
        | Operators.NOT_EQUAL
        | Operators.GREATER_THAN
        | Operators.LESS_THAN;
      value: TValue;
    }
  | {
      operator: Operators.BETWEEN;
      firstValue: TValue;
      secondValue: TValue;
    }
  | {
      operator: Operators.IN | Operators.NOT_IN;
      values: readonly TValue[];
    }
  | {
      operator: Operators.LIKE_AND | Operators.LIKE_OR;
      values: readonly string[];
    };

export type BooleanFilter<TValue extends boolean = boolean> =
  | NullFilter
  | {
      operator: Operators.EQUAL | Operators.NOT_EQUAL;
      value: TValue;
    };

export type StringArrayFilter<TValue extends string = string> = {
  operator:
    | Operators.ANY_IN
    | Operators.EVERY_IN
    | Operators.NOT_ANY_IN
    | Operators.NOT_EVERY_IN;
  values: readonly TValue[];
};

export type NumberArrayFilter<TValue extends number = number> = {
  operator:
    | Operators.ANY_IN
    | Operators.EVERY_IN
    | Operators.NOT_ANY_IN
    | Operators.NOT_EVERY_IN;
  values: readonly TValue[];
};

/** Every field-level filter expression shape, discriminated on `operator`. */
export type Filters =
  | StringFilter
  | NumberFilter
  | BooleanFilter
  | StringArrayFilter
  | NumberArrayFilter;

/**
 * Derive a canonical field filter from an owner-declared field type.
 *
 * Equality, range, membership, and array operands retain branded values,
 * enums, and literal unions. Substring operands are fragments, not complete
 * field values, so they accept arbitrary strings.
 */
export type FilterFor<TValue> = [NonNullable<TValue>] extends [never]
  ? never
  : unknown extends TValue
    ? Filters
    : [NonNullable<TValue>] extends [number]
      ? NumberFilter<Extract<NonNullable<TValue>, number>>
      : [NonNullable<TValue>] extends [string]
        ? StringFilter<Extract<NonNullable<TValue>, string>>
        : [NonNullable<TValue>] extends [boolean]
          ? BooleanFilter<Extract<NonNullable<TValue>, boolean>>
          : NonNullable<TValue> extends readonly (infer TElement)[]
            ? [TElement] extends [number]
              ? NumberArrayFilter<Extract<TElement, number>>
              : [TElement] extends [string]
                ? StringArrayFilter<Extract<TElement, string>>
                : never
            : never;

/** Canonical boolean composition over an owner's permitted field predicates. */
export type ComposedFilter<TPredicates extends object> = {
  [K in Exclude<keyof TPredicates, '$and' | '$or'>]?: TPredicates[K];
} & {
  readonly $and?: readonly ComposedFilter<TPredicates>[];
  readonly $or?: readonly ComposedFilter<TPredicates>[];
};

/**
 * A recursively composable filter map.
 *
 * Ordinary fields and groups are implicitly ANDed. `$and` and `$or` contain
 * expressions over the same field map. The dynamic index-signature branch is
 * used by untyped query/URL consumers and keeps their field expressions
 * canonical while allowing the reserved group keys.
 */
type DynamicFilterExpression = {
  [field: string]: Filters | readonly DynamicFilterExpression[] | undefined;
  readonly $and?: readonly DynamicFilterExpression[];
  readonly $or?: readonly DynamicFilterExpression[];
};

export type FilterExpression<TFields extends object> =
  string extends keyof TFields
    ? DynamicFilterExpression
    : ComposedFilter<{
        [K in Exclude<keyof TFields, '$and' | '$or'>]: FilterFor<TFields[K]>;
      }>;
