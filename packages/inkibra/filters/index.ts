/**
 * @inkibra/filters
 *
 * Canonical filter expression vocabulary: operator constants, per-value-type
 * filter unions, in-memory matching, and URL DSL serialization. Consumed
 * directly and re-exported (never copied) by `@inkibra/query-cache`,
 * `@inkibra/observable-cache`, `@inkibra/router`, and `@inkibra/dal-connection`.
 */

export * from './lib/dsl';
export * from './lib/match';
export * from './lib/types';
