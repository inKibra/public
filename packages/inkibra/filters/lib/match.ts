import { type FilterExpression, type Filters, Operators } from './types';

/**
 * Check if a value matches a filter expression.
 *
 * Semantics moved verbatim from `@inkibra/query-cache`'s `matchesFilter`
 * (only the payload shape changed: `operator:`/`firstValue`/`secondValue`/
 * `values` instead of `op:`/`min`/`max`/`terms`). `everyIn` means "column
 * contains every requested value" (`expr.values.every(v => value.includes(v))`).
 * `notAnyIn`/`notEveryIn` are the natural negation of `anyIn`/`everyIn` — new
 * operators absent from the legacy DSL, matching the SQL driver's existing
 * `NOT ANY`/`NOT EVERY` semantics.
 *
 * Canonical edge semantics, corrected to agree with the SQL
 * driver's WHERE translation:
 * - Only `isNull` matches a missing (`undefined`) or `null` value.
 *   Comparisons still mirror SQL's NULL-predicate exclusion (`col = x`,
 *   `col != x`, `col > x`, ... never evaluate true for NULL in WHERE).
 * - `gt`/`lt` compare lexicographically for strings and numerically for
 *   numbers — SQL compares the (always-text) value-index columns as text.
 * - Empty operand arrays: `in([])`/`anyIn([])` match nothing; `notIn([])`
 *   matches every row with the field present (falls out of the top-level
 *   guard plus `![].includes(x)` being unconditionally true); `everyIn([])`
 *   vacuously matches every row with the field present; `notEveryIn([])`
 *   matches nothing. `notAnyIn([])` matches every row with the field
 *   present via the general `Array.isArray` guard below — no `values.length`
 *   special case needed, mirroring the SQL driver's explicit field-presence
 *   guard on the same operator.
 */
function unreachableOperator(_operator: never): false {
  return false;
}

export function matchesFilter(value: unknown, expr: Filters): boolean {
  if (expr.operator === Operators.IS_NULL)
    return value === null || value === undefined;
  if (value === null || value === undefined) return false;

  switch (expr.operator) {
    case Operators.EQUAL:
      return value === expr.value;

    case Operators.NOT_EQUAL:
      return value !== expr.value;

    case Operators.GREATER_THAN:
      return (
        (typeof value === 'number' &&
          typeof expr.value === 'number' &&
          value > expr.value) ||
        (typeof value === 'string' &&
          typeof expr.value === 'string' &&
          value > expr.value)
      );

    case Operators.LESS_THAN:
      return (
        (typeof value === 'number' &&
          typeof expr.value === 'number' &&
          value < expr.value) ||
        (typeof value === 'string' &&
          typeof expr.value === 'string' &&
          value < expr.value)
      );

    case Operators.GREATER_THAN_OR_EQUAL:
      return typeof value === 'number' && value >= expr.value;

    case Operators.LESS_THAN_OR_EQUAL:
      return typeof value === 'number' && value <= expr.value;

    case Operators.BETWEEN:
      return (
        (typeof value === 'number' &&
          typeof expr.firstValue === 'number' &&
          typeof expr.secondValue === 'number' &&
          value >= expr.firstValue &&
          value <= expr.secondValue) ||
        (typeof value === 'string' &&
          typeof expr.firstValue === 'string' &&
          typeof expr.secondValue === 'string' &&
          value >= expr.firstValue &&
          value <= expr.secondValue)
      );

    case Operators.IN:
      return (expr.values as Array<string | number>).includes(
        value as string | number,
      );

    case Operators.NOT_IN:
      return !(expr.values as Array<string | number>).includes(
        value as string | number,
      );

    case Operators.ANY_IN:
      return Array.isArray(value) && expr.values.some((v) => value.includes(v));

    case Operators.EVERY_IN:
      return (
        Array.isArray(value) && expr.values.every((v) => value.includes(v))
      );

    case Operators.NOT_ANY_IN:
      return (
        Array.isArray(value) && !expr.values.some((v) => value.includes(v))
      );

    case Operators.NOT_EVERY_IN:
      return (
        Array.isArray(value) && !expr.values.every((v) => value.includes(v))
      );

    case Operators.LIKE_AND: {
      const str = String(value).toLowerCase();
      return expr.values.every((term) => str.includes(term.toLowerCase()));
    }

    case Operators.LIKE_OR: {
      const str = String(value).toLowerCase();
      return expr.values.some((term) => str.includes(term.toLowerCase()));
    }

    default:
      return unreachableOperator(expr);
  }
}

/**
 * Check if an entity matches a recursively composed filter expression.
 *
 * Fields and groups at the same level are implicitly ANDed. `$and` requires
 * every nested expression and `$or` requires at least one. Group keys are
 * control syntax, never entity fields.
 */
export function matchesFilters(
  entity: Record<string, unknown>,
  filter: FilterExpression<Record<string, unknown>>,
): boolean {
  if (
    filter.$and !== undefined &&
    !filter.$and.every((branch) => matchesFilters(entity, branch))
  ) {
    return false;
  }

  if (
    filter.$or !== undefined &&
    !filter.$or.some((branch) => matchesFilters(entity, branch))
  ) {
    return false;
  }

  for (const [key, expr] of Object.entries(filter)) {
    if (key === '$and' || key === '$or') continue;
    if (expr === undefined || !('operator' in expr)) return false;
    if (!matchesFilter(entity[key], expr)) return false;
  }

  return true;
}
