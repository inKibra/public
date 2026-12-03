import type { IValidation } from 'typia/lib/module';
import { toTypiaErrors } from './errors';
import { check, explain } from './registry';
import type { SchemaEntry } from './schema';
import { cloneValue, equalValues, pruneValue } from './walker';
import { DEFS_PREFIX, type Schema } from './schema';

export { define } from './registry';
export type { Schema, SchemaEntry, SchemaObject } from './schema';
export { toTypiaErrors } from './errors';
export { mapReferences } from './walker';

const COMPONENTS_PREFIX = '#/components/schemas/';

/**
 * The registry schema behind a prepared `typia.json.schema<T>()` unit's root.
 * Preparation registers every component the unit names as a definition of
 * the same id, so the root's component references become registry references
 * and the walker can follow them.
 */
export function preparedUnitRoot(root: unknown): Schema {
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(rewrite);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        key === '$ref' &&
        typeof child === 'string' &&
        child.startsWith(COMPONENTS_PREFIX)
          ? `${DEFS_PREFIX}${child.slice(COMPONENTS_PREFIX.length)}`
          : rewrite(child),
      ]),
    );
  };
  const schema = rewrite(root);
  if (typeof schema === 'boolean') return schema;
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema))
    throw new Error('A prepared schema unit root is a schema.');
  // The root came from the prepared generator, which emits only this subset.
  return schema as Schema;
}

type Mode = 'open' | 'strict';

const entries = new WeakMap<object, SchemaEntry>();

/** The prepared entry behind a validator this runtime created (for tooling: samples, docs). */
export function schemaEntryOf(fn: object): SchemaEntry | undefined {
  return entries.get(fn);
}

function remember<F extends object>(fn: F, entry: SchemaEntry): F {
  entries.set(fn, entry);
  return fn;
}

/**
 * A validator over a prepared entry. Its check compiles on the first call;
 * failures are explained in Typia's error shape.
 */
function validator<T>(
  entry: SchemaEntry,
  mode: Mode,
): (input: unknown) => IValidation<T> {
  let compiled: ((value: unknown) => boolean) | undefined;
  return (input) => {
    if (input === undefined) {
      if (entry.acceptsUndefined) return succeed<T>(input);
      return {
        success: false,
        data: input,
        errors: toTypiaErrors(
          [{ path: '', keyword: 'required', message: 'missing' }],
          input,
          entry.schema,
        ),
      };
    }
    compiled ??= check(entry.schema, mode);
    if (compiled(input)) return succeed<T>(input);
    return {
      success: false,
      data: input,
      errors: toTypiaErrors(
        explain(entry.schema, mode, input),
        input,
        entry.schema,
      ),
    };
  };
}

/** The value just passed its compiled check, which is the schema of T. */
function succeed<T>(input: unknown): IValidation.ISuccess<T> {
  // The check above is the proof that `input` is a T.
  return { success: true, data: input as T };
}

function predicate<T>(
  entry: SchemaEntry,
  mode: Mode,
): (input: unknown) => input is T {
  let compiled: ((value: unknown) => boolean) | undefined;
  return (input): input is T => {
    if (input === undefined) return entry.acceptsUndefined;
    compiled ??= check(entry.schema, mode);
    return compiled(input);
  };
}

export function createValidate<T>(
  entry: SchemaEntry,
): (input: unknown) => IValidation<T> {
  return remember(validator<T>(entry, 'open'), entry);
}

export function createValidateEquals<T>(
  entry: SchemaEntry,
): (input: unknown) => IValidation<T> {
  return remember(validator<T>(entry, 'strict'), entry);
}

export function createIs<T>(
  entry: SchemaEntry,
): (input: unknown) => input is T {
  return predicate<T>(entry, 'open');
}

export function createEqualsIs<T>(
  entry: SchemaEntry,
): (input: unknown) => input is T {
  return predicate<T>(entry, 'strict');
}

export function createValidateParse<T>(
  entry: SchemaEntry,
): (input: string) => IValidation<T> {
  const validate = validator<T>(entry, 'open');
  return (input) => validate(JSON.parse(input));
}

export function createIsParse<T>(
  entry: SchemaEntry,
): (input: string) => T | null {
  const is = predicate<T>(entry, 'open');
  return (input) => {
    const parsed: unknown = JSON.parse(input);
    return is(parsed) ? parsed : null;
  };
}

export function createAssertParse<T>(entry: SchemaEntry): (input: string) => T {
  const validate = validator<T>(entry, 'open');
  return (input) => {
    const result = validate(JSON.parse(input));
    if (result.success) return result.data;
    const [first] = result.errors;
    throw new TypeError(
      `Error on json.assertParse(): invalid type on ${first?.path ?? '$input'}, expect to be ${first?.expected ?? 'unknown'}`,
    );
  };
}

export function createStringify<T>(_entry: SchemaEntry): (input: T) => string {
  return (input) => JSON.stringify(input);
}

export function createClone<T>(entry: SchemaEntry): (input: T) => T {
  // cloneValue copies a T to a T, keeping only what T declares.
  return (input) => cloneValue(entry.schema, input) as T;
}

export function createPrune<T>(entry: SchemaEntry): (input: T) => void {
  return (input) => pruneValue(entry.schema, input);
}

export function createEquals<T>(
  entry: SchemaEntry,
): (left: T, right: T) => boolean {
  return (left, right) => equalValues(entry.schema, left, right);
}
