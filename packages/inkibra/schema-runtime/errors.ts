import type { ValidationError } from '@earendil-works/pi-schema';
import type { IValidation } from 'typia/lib/module';
import { definition, definitionId } from './registry';
import { isSchemaObject, type Schema, type SchemaObject } from './schema';

/**
 * Converts pi-schema errors (JSON Pointer paths, keyword, message) into
 * Typia's shape: `$input.a[0]["odd-key"]` paths, the failing value, and an
 * `expected` text derived from the schema node at the path.
 */
export function toTypiaErrors(
  errors: readonly ValidationError[],
  input: unknown,
  root: Schema,
): IValidation.IError[] {
  const out: IValidation.IError[] = [];
  const seen = new Set<string>();
  for (const error of errors) {
    const segments = parsePointer(error.path);
    const path = typiaPath(segments, input);
    const value = valueAt(input, segments);
    const expected =
      error.keyword === 'additionalProperties' || error.keyword === 'false'
        ? 'undefined'
        : describe(schemaAt(root, segments, input));
    const key = `${path}\u0000${expected}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path, expected, value });
  }
  return out;
}

export function parsePointer(pointer: string): string[] {
  if (pointer === '') return [];
  return pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function typiaPath(segments: readonly string[], input: unknown): string {
  let path = '$input';
  let value = input;
  for (const segment of segments) {
    if (Array.isArray(value) && /^\d+$/.test(segment)) {
      path += `[${segment}]`;
    } else if (IDENTIFIER.test(segment)) {
      path += `.${segment}`;
    } else {
      path += `[${JSON.stringify(segment)}]`;
    }
    value = child(value, segment);
  }
  return path;
}

function child(value: unknown, segment: string): unknown {
  if (Array.isArray(value)) return value[Number(segment)];
  if (
    typeof value === 'object' &&
    value !== null &&
    Object.hasOwn(value, segment)
  ) {
    return Reflect.get(value, segment);
  }
  return undefined;
}

function valueAt(input: unknown, segments: readonly string[]): unknown {
  let value = input;
  for (const segment of segments) value = child(value, segment);
  return value;
}

function deref(schema: Schema): Schema {
  let node = schema;
  for (
    let depth = 0;
    isSchemaObject(node) && node.$ref !== undefined;
    depth++
  ) {
    if (depth > 64) throw new Error(`Reference cycle at ${node.$ref}`);
    node = definition(definitionId(node.$ref));
  }
  return node;
}

/** The schema that describes the value at `segments`, following the value through unions. */
export function schemaAt(
  root: Schema,
  segments: readonly string[],
  input: unknown,
): Schema | undefined {
  let node: Schema | undefined = root;
  let value = input;
  for (const segment of segments) {
    if (node === undefined) return undefined;
    const resolved = branchFor(deref(node), value, segment);
    if (!isSchemaObject(resolved)) return resolved ? true : undefined;
    node = childSchema(resolved, segment, value);
    value = child(value, segment);
  }
  return node;
}

function childSchema(
  node: SchemaObject,
  segment: string,
  value: unknown,
): Schema | undefined {
  if (Array.isArray(value) || node.type === 'array') {
    const index = Number(segment);
    return node.prefixItems?.[index] ?? node.items;
  }
  const declared = node.properties?.[segment];
  if (declared !== undefined) return declared;
  for (const [pattern, schema] of Object.entries(
    node.patternProperties ?? {},
  )) {
    if (new RegExp(pattern, 'u').test(segment)) return schema;
  }
  return node.additionalProperties;
}

/** For a union, the branch the value belongs to: by a const discriminant, else the branch declaring the next key. */
function branchFor(node: Schema, value: unknown, nextSegment?: string): Schema {
  if (!isSchemaObject(node) || node.anyOf === undefined) return node;
  const branches = node.anyOf.map(deref);
  const tagged = branches.find(
    (branch) =>
      isSchemaObject(branch) &&
      Object.entries(branch.properties ?? {}).some(
        ([key, schema]) =>
          isSchemaObject(schema) &&
          'const' in schema &&
          typeof value === 'object' &&
          value !== null &&
          Reflect.get(value, key) === schema.const,
      ),
  );
  if (tagged !== undefined) return branchFor(tagged, value, nextSegment);
  if (nextSegment !== undefined) {
    const declaring = branches.find(
      (branch) =>
        isSchemaObject(branch) &&
        (branch.properties?.[nextSegment] !== undefined ||
          (Array.isArray(value) &&
            (branch.type === 'array' || branch.items !== undefined))),
    );
    if (declaring !== undefined)
      return branchFor(declaring, value, nextSegment);
  }
  return node;
}

/** Display name of a definition id `<Name>__<hash>`. */
export function displayName(id: string): string {
  return id.replace(/__[0-9a-z]{6,}$/, '');
}

/** A readable TypeScript-like description of a schema, in Typia's notation where it has one. */
export function describe(schema: Schema | undefined): string {
  if (schema === undefined) return 'undefined';
  if (schema === true) return 'unknown';
  if (schema === false) return 'never';
  if (schema.$ref !== undefined) return displayName(definitionId(schema.$ref));
  if ('const' in schema) return JSON.stringify(schema.const);
  if (schema.enum !== undefined)
    return schema.enum.map((v) => JSON.stringify(v)).join(' | ');
  if (schema.anyOf !== undefined)
    return `(${schema.anyOf.map(describe).join(' | ')})`;
  const tags: string[] = [];
  let base: string;
  switch (schema.type) {
    case 'string':
      base = 'string';
      if (schema.format !== undefined)
        tags.push(`Format<${JSON.stringify(schema.format)}>`);
      if (schema.pattern !== undefined)
        tags.push(`Pattern<${JSON.stringify(schema.pattern)}>`);
      if (schema.minLength !== undefined)
        tags.push(`MinLength<${schema.minLength}>`);
      if (schema.maxLength !== undefined)
        tags.push(`MaxLength<${schema.maxLength}>`);
      break;
    case 'integer':
    case 'number': {
      base = 'number';
      let { minimum, maximum } = schema;
      if (schema.type === 'integer') {
        const type =
          minimum === 0 && maximum === 4294967295
            ? 'uint32'
            : minimum === -2147483648 && maximum === 2147483647
              ? 'int32'
              : minimum === 0
                ? 'uint64'
                : 'int64';
        tags.push(`Type<${JSON.stringify(type)}>`);
        if (type !== 'int64') minimum = undefined;
        if (type === 'uint32' || type === 'int32') maximum = undefined;
      }
      if (minimum !== undefined) tags.push(`Minimum<${minimum}>`);
      if (maximum !== undefined) tags.push(`Maximum<${maximum}>`);
      if (schema.exclusiveMinimum !== undefined)
        tags.push(`ExclusiveMinimum<${schema.exclusiveMinimum}>`);
      if (schema.exclusiveMaximum !== undefined)
        tags.push(`ExclusiveMaximum<${schema.exclusiveMaximum}>`);
      if (schema.multipleOf !== undefined)
        tags.push(`MultipleOf<${schema.multipleOf}>`);
      break;
    }
    case 'boolean':
    case 'null':
      base = schema.type;
      break;
    case 'array':
      base =
        schema.prefixItems !== undefined
          ? `[${schema.prefixItems.map(describe).join(', ')}]`
          : `Array<${describe(schema.items ?? true)}>`;
      if (schema.minItems !== undefined && schema.prefixItems === undefined)
        tags.push(`MinItems<${schema.minItems}>`);
      if (schema.maxItems !== undefined && schema.prefixItems === undefined)
        tags.push(`MaxItems<${schema.maxItems}>`);
      break;
    case 'object':
      base = 'object';
      break;
    default:
      return Object.keys(schema).length === 0 ? 'unknown' : 'object';
  }
  return tags.length === 0 ? base : `(${[base, ...tags].join(' & ')})`;
}
