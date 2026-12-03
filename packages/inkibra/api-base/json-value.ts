import { err, ok, type Result } from 'neverthrow';

/** JSON-safe values: what can be stored, sent and compared without loss. */
export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = readonly JsonValue[];
export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = JsonPrimitive | JsonArray | JsonObject;

export type JsonValueParseFailureReason =
  | 'bigint'
  | 'cycle'
  | 'function'
  | 'non-finite-number'
  | 'non-plain-object'
  | 'symbol'
  | 'symbol-key'
  | 'undefined';

export type JsonValueParseFailure = {
  readonly path: string;
  readonly reason: JsonValueParseFailureReason;
};

export namespace JsonValue {
  export function isArray(value: JsonValue): value is JsonArray {
    return Array.isArray(value);
  }
  export function isObject(value: JsonValue): value is JsonObject {
    return value !== null && typeof value === 'object' && !isArray(value);
  }
  export function equals(
    left: JsonValue | undefined,
    right: JsonValue | undefined,
  ): boolean {
    if (left === right) return true;
    if (left === null || right === null) return false;
    if (typeof left !== 'object' || typeof right !== 'object') return false;

    if (JsonValue.isArray(left)) {
      if (!JsonValue.isArray(right) || left.length !== right.length)
        return false;
      for (let index = 0; index < left.length; index += 1) {
        if (!equals(left[index], right[index])) return false;
      }
      return true;
    }
    if (JsonValue.isArray(right)) return false;
    if (!JsonValue.isObject(left) || !JsonValue.isObject(right)) return false;

    let leftKeys = 0;
    for (const key in left) {
      if (!Object.hasOwn(left, key)) continue;
      leftKeys += 1;
      if (!Object.hasOwn(right, key) || !equals(left[key], right[key])) {
        return false;
      }
    }
    let rightKeys = 0;
    for (const key in right) {
      if (Object.hasOwn(right, key)) rightKeys += 1;
    }
    return leftKeys === rightKeys;
  }
  export function parse(
    input: unknown,
  ): Result<JsonValue, JsonValueParseFailure> {
    try {
      return parseValue(input, '$', new WeakSet<object>());
    } catch {
      return err({ path: '$', reason: 'non-plain-object' });
    }
  }

  function parseValue(
    input: unknown,
    path: string,
    ancestors: WeakSet<object>,
  ): Result<JsonValue, JsonValueParseFailure> {
    if (
      input === null ||
      typeof input === 'string' ||
      typeof input === 'boolean'
    ) {
      return ok(input);
    }

    if (typeof input === 'number') {
      return Number.isFinite(input)
        ? ok(input)
        : err({ path, reason: 'non-finite-number' });
    }

    if (typeof input === 'undefined') return err({ path, reason: 'undefined' });
    if (typeof input === 'function') return err({ path, reason: 'function' });
    if (typeof input === 'bigint') return err({ path, reason: 'bigint' });
    if (typeof input === 'symbol') return err({ path, reason: 'symbol' });

    if (Object.getOwnPropertySymbols(input).length > 0) {
      return err({ path, reason: 'symbol-key' });
    }
    if (ancestors.has(input)) return err({ path, reason: 'cycle' });
    ancestors.add(input);

    const result = Array.isArray(input)
      ? parseArray(input, path, ancestors)
      : parseObject(input, path, ancestors);

    ancestors.delete(input);
    return result;
  }

  function isArrayIndex(key: string): boolean {
    if (!/^(0|[1-9]\d*)$/.test(key)) return false;
    const value = Number(key);
    return value < 4_294_967_295 && String(value) === key;
  }

  function parseArray(
    input: readonly unknown[],
    path: string,
    ancestors: WeakSet<object>,
  ): Result<JsonArray, JsonValueParseFailure> {
    for (const key of Object.getOwnPropertyNames(input)) {
      if (key !== 'length' && !isArrayIndex(key)) {
        return err({ path: `${path}.${key}`, reason: 'non-plain-object' });
      }
    }

    const values: JsonValue[] = [];
    for (let index = 0; index < input.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
      if (!descriptor || !('value' in descriptor)) {
        return err({ path: `${path}[${index}]`, reason: 'non-plain-object' });
      }
      const value = parseValue(
        descriptor.value,
        `${path}[${index}]`,
        ancestors,
      );
      if (value.isErr()) return err(value.error);
      values.push(value.value);
    }
    return ok(values);
  }

  function parseObject(
    input: object,
    path: string,
    ancestors: WeakSet<object>,
  ): Result<JsonObject, JsonValueParseFailure> {
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) {
      return err({ path, reason: 'non-plain-object' });
    }
    if (Object.getOwnPropertySymbols(input).length > 0) {
      return err({ path, reason: 'symbol-key' });
    }

    const parsed: JsonObject = {};
    for (const key of Object.getOwnPropertyNames(input)) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !('value' in descriptor)) {
        return err({ path: `${path}.${key}`, reason: 'non-plain-object' });
      }
      const parsedValue = parseValue(
        descriptor.value,
        `${path}.${key}`,
        ancestors,
      );
      if (parsedValue.isErr()) return err(parsedValue.error);
      Object.defineProperty(parsed, key, {
        configurable: true,
        enumerable: true,
        value: parsedValue.value,
        writable: true,
      });
    }
    return ok(parsed);
  }
}
