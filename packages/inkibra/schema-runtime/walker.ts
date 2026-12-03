import { check, definition, definitionId } from './registry';
import { isSchemaObject, type Schema, type SchemaObject } from './schema';

/**
 * One generic walk of a value alongside its prepared schema. It replaces
 * Typia's per-type generated clone, prune and equality functions with the
 * same semantics: only declared properties (and keys an index signature
 * accepts) are copied, kept or compared. Object unions route a value to one
 * branch, by a const discriminant when the branches have one, otherwise to the
 * first branch whose check accepts it, as Typia does.
 */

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

/**
 * The structure a value has: its schema past references and tags. A tagged
 * type is `allOf: [base, ...tags]` (prepared schemas emit no other `allOf`),
 * and only its base has structure.
 */
function structureOf(schema: Schema): Schema {
  let node = deref(schema);
  for (
    let depth = 0;
    isSchemaObject(node) && node.allOf !== undefined && node.allOf.length > 0;
    depth++
  ) {
    if (depth > 64) throw new Error('allOf nesting is too deep');
    node = deref(node.allOf[0] ?? true);
  }
  return node;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function branchOf(node: SchemaObject, value: unknown): Schema | undefined {
  const branches = node.anyOf;
  if (branches === undefined) return node;
  const resolved = branches.map(deref);
  // Discriminated union: the branches whose every `const` property the value
  // carries. Branches may share a constant (`kind`) and differ in another
  // (`outcome`), so one shared constant alone does not decide.
  let candidates = branches.map((_, index) => index);
  let sole: number | undefined;
  if (isRecord(value)) {
    const tagged = candidates.filter((index) => {
      const branch = resolved[index];
      if (!isSchemaObject(branch) || branch.properties === undefined)
        return false;
      const constants = Object.entries(branch.properties).filter(
        ([, schema]) => isSchemaObject(schema) && 'const' in schema,
      );
      return (
        constants.length > 0 &&
        constants.every(
          ([key, schema]) =>
            isSchemaObject(schema) && value[key] === schema.const,
        )
      );
    });
    if (tagged.length === 1) sole = tagged[0];
    if (tagged.length > 1) candidates = tagged;
  }
  // A sole constant match is checked first: another branch may be the one
  // that accepts the value (`kind: string` beside `kind: 'person'`).
  if (sole !== undefined) {
    const only = branches[sole];
    if (only !== undefined && check(only, 'open')(value)) return resolved[sole];
  }
  for (const index of candidates) {
    const branch = branches[index];
    if (branch !== undefined && check(branch, 'open')(value))
      return resolved[index];
  }
  // Every branch the constants named rejects it: another branch may still
  // accept it (`kind: string` beside two `kind: 'file'` branches).
  for (const [index, branch] of branches.entries()) {
    if (candidates.includes(index)) continue;
    if (check(branch, 'open')(value)) return resolved[index];
  }
  // Nothing accepts it: the sole match still decides what is declared.
  return sole === undefined ? undefined : resolved[sole];
}

type Keys = {
  declared: Readonly<Record<string, Schema>>;
  dynamic: (key: string) => Schema | undefined;
};

function keysOf(node: SchemaObject): Keys {
  const declared = node.properties ?? {};
  const patterns = Object.entries(node.patternProperties ?? {}).map(
    ([pattern, schema]) => [new RegExp(pattern, 'u'), schema] as const,
  );
  const names = node.propertyNames;
  const additional = node.additionalProperties;
  return {
    declared,
    dynamic: (key) => {
      for (const [pattern, schema] of patterns)
        if (pattern.test(key)) return schema;
      if (additional === undefined || additional === false) return undefined;
      if (names !== undefined && !check(names, 'open')(key)) return undefined;
      return additional;
    },
  };
}

/** A new value holding only what the schema declares. */
export function cloneValue(schema: Schema, value: unknown): unknown {
  const node = structureOf(schema);
  if (!isSchemaObject(node) || value === undefined || value === null)
    return value;
  if (node.anyOf !== undefined) {
    const branch = branchOf(node, value);
    return branch === undefined ? value : cloneValue(branch, value);
  }
  if (Array.isArray(value)) {
    if (node.prefixItems !== undefined) {
      const fixed = node.prefixItems;
      return value.map((item, index) =>
        cloneValue(fixed[index] ?? node.items ?? true, item),
      );
    }
    return value.map((item) => cloneValue(node.items ?? true, item));
  }
  if (!isRecord(value) || node.type !== 'object') return value;
  const { declared, dynamic } = keysOf(node);
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(declared)) {
    if (value[key] !== undefined) out[key] = cloneValue(child, value[key]);
  }
  for (const key of Object.keys(value)) {
    if (Object.hasOwn(declared, key)) continue;
    const child = dynamic(key);
    if (child !== undefined && value[key] !== undefined)
      out[key] = cloneValue(child, value[key]);
  }
  return out;
}

/** The `x-reference` kind a node carries itself or through a tag it intersects. */
function referenceKindOf(node: SchemaObject): string | undefined {
  if (node['x-reference'] !== undefined) return node['x-reference'];
  for (const part of node.allOf ?? [])
    if (isSchemaObject(part) && part['x-reference'] !== undefined)
      return part['x-reference'];
  return undefined;
}

/**
 * A copy holding only what the schema declares, as {@link cloneValue}, in
 * which each value at a position marked `x-reference` is replaced by
 * `replace(kind, value)`. A tagged type is `allOf: [base, ...tags]`: its
 * mark comes from the tags and its structure from the base.
 */
export function mapReferences(
  schema: Schema,
  value: unknown,
  replace: (kind: string, value: unknown) => unknown,
): unknown {
  const node = deref(schema);
  if (!isSchemaObject(node) || value === undefined || value === null)
    return value;
  const kind = referenceKindOf(node);
  if (kind !== undefined) return replace(kind, value);
  if (node.allOf !== undefined) {
    const [base] = node.allOf;
    return base === undefined ? value : mapReferences(base, value, replace);
  }
  if (node.anyOf !== undefined) {
    const branch = branchOf(node, value);
    return branch === undefined ? value : mapReferences(branch, value, replace);
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      mapReferences(
        node.prefixItems?.[index] ?? node.items ?? true,
        item,
        replace,
      ),
    );
  }
  if (!isRecord(value) || node.type !== 'object') return value;
  const { declared, dynamic } = keysOf(node);
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(declared)) {
    if (value[key] !== undefined)
      out[key] = mapReferences(child, value[key], replace);
  }
  for (const key of Object.keys(value)) {
    if (Object.hasOwn(declared, key)) continue;
    const child = dynamic(key);
    if (child !== undefined && value[key] !== undefined)
      out[key] = mapReferences(child, value[key], replace);
  }
  return out;
}

/** Deletes, in place, every property the schema does not declare. */
export function pruneValue(schema: Schema, value: unknown): void {
  const node = structureOf(schema);
  if (!isSchemaObject(node) || value === undefined || value === null) return;
  if (node.anyOf !== undefined) {
    const branch = branchOf(node, value);
    if (branch !== undefined) pruneValue(branch, value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      pruneValue(node.prefixItems?.[index] ?? node.items ?? true, item),
    );
    return;
  }
  if (!isRecord(value) || node.type !== 'object') return;
  const { declared, dynamic } = keysOf(node);
  for (const key of Object.keys(value)) {
    const child = Object.hasOwn(declared, key) ? declared[key] : dynamic(key);
    if (child === undefined) Reflect.deleteProperty(value, key);
    else pruneValue(child, value[key]);
  }
}

/** Equality over declared properties only, as Typia's compare.equals. */
export function equalValues(
  schema: Schema,
  left: unknown,
  right: unknown,
): boolean {
  if (left === right) return true;
  const node = structureOf(schema);
  if (
    node === true ||
    (isSchemaObject(node) && Object.keys(node).length === 0)
  ) {
    return jsonEqual(left, right);
  }
  if (
    !isSchemaObject(node) ||
    left === undefined ||
    right === undefined ||
    left === null ||
    right === null
  ) {
    return false;
  }
  if (node.anyOf !== undefined) {
    const branch = branchOf(node, left);
    return (
      branch !== undefined &&
      branchOf(node, right) === branch &&
      equalValues(branch, left, right)
    );
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (
      !Array.isArray(left) ||
      !Array.isArray(right) ||
      left.length !== right.length
    )
      return false;
    return left.every((item, index) =>
      equalValues(
        node.prefixItems?.[index] ?? node.items ?? true,
        item,
        right[index],
      ),
    );
  }
  if (!isRecord(left) || !isRecord(right) || node.type !== 'object')
    return false;
  const { declared, dynamic } = keysOf(node);
  for (const [key, child] of Object.entries(declared)) {
    if (!equalValues(child, left[key], right[key])) return false;
  }
  const dynamicKeys = new Set(
    [...Object.keys(left), ...Object.keys(right)].filter(
      (key) => !Object.hasOwn(declared, key),
    ),
  );
  for (const key of dynamicKeys) {
    const child = dynamic(key);
    if (child !== undefined && !equalValues(child, left[key], right[key]))
      return false;
  }
  return true;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((v, i) => jsonEqual(v, right[i]))
    );
  }
  if (isRecord(left) && isRecord(right)) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) if (!jsonEqual(left[key], right[key])) return false;
    return true;
  }
  return false;
}
