import { Compiler } from '@earendil-works/pi-schema/compiler';
import { Explainer } from '@earendil-works/pi-schema/explain';
import { formats } from '@earendil-works/pi-schema/formats';
import type { Check, ValidationError } from '@earendil-works/pi-schema';
import { DEFS_PREFIX, isSchemaObject, type Schema } from './schema';

/**
 * One registry per isolate. Prepared modules register the definitions they
 * reach when they load; a definition shared by many modules is one module in a
 * bundle and one entry here. Checks compile on first use, through one compiler
 * per mode, so a shared definition compiles once however many validators reach
 * it. The strict (closed-object) copy of a definition exists only once a strict
 * validator reaches it.
 */
type Mode = 'open' | 'strict';

const openDefs: Record<string, Schema> = {};
const strictDefs: Record<string, Schema> = {};
const documents: Record<Mode, { readonly $defs: Record<string, Schema> }> = {
  open: { $defs: openDefs },
  strict: { $defs: strictDefs },
};
const compilers: Partial<Record<Mode, Compiler>> = {};
const explainers: Record<Mode, WeakMap<object, Explainer>> = {
  open: new WeakMap(),
  strict: new WeakMap(),
};
const strictEntries = new WeakMap<object, Schema>();

export function define(defs: Readonly<Record<string, Schema>>): void {
  for (const [id, schema] of Object.entries(defs)) {
    if (!Object.hasOwn(openDefs, id)) openDefs[id] = schema;
  }
}

export function definition(id: string, mode: Mode = 'open'): Schema {
  const defs = mode === 'open' ? openDefs : strictDefs;
  const schema = defs[id];
  if (schema === undefined) {
    throw new Error(
      `Prepared schema definition ${id} is not registered (${mode}).`,
    );
  }
  return schema;
}

export function definitionId(ref: string): string {
  if (!ref.startsWith(DEFS_PREFIX)) {
    throw new Error(
      `Unsupported $ref ${ref}: prepared schemas reference ${DEFS_PREFIX}<id>.`,
    );
  }
  return ref.slice(DEFS_PREFIX.length);
}

function compiler(mode: Mode): Compiler {
  compilers[mode] ??= new Compiler(documents[mode], { formats }, false);
  return compilers[mode];
}

/** The check of an entry schema in `mode`; built on first use and cached by schema object. */
export function check(schema: Schema, mode: Mode): Check {
  const c = compiler(mode);
  return c.check(
    mode === 'strict' ? strictEntry(schema) : schema,
    c.r.rootBase,
  );
}

/** pi-schema's errors for a value `check` rejected. */
export function explain(
  schema: Schema,
  mode: Mode,
  value: unknown,
): ValidationError[] {
  const node = mode === 'strict' ? strictEntry(schema) : schema;
  if (typeof node !== 'object') {
    return node
      ? []
      : [{ path: '', keyword: 'false', message: 'no value is allowed here' }];
  }
  let explainer = explainers[mode].get(node);
  if (explainer === undefined) {
    explainer = new Explainer(compiler(mode), node);
    explainers[mode].set(node, explainer);
  }
  return explainer.errors(value);
}

function strictEntry(schema: Schema): Schema {
  if (typeof schema !== 'object') return schema;
  let strict = strictEntries.get(schema);
  if (strict === undefined) {
    strict = closeObjects(schema);
    strictEntries.set(schema, strict);
  }
  return strict;
}

/**
 * The closed copy of a schema: every object without an index signature rejects
 * undeclared properties. References keep their ids; the strict document holds
 * the closed copy of each definition under the same id, derived here the first
 * time a strict schema reaches it.
 */
function closeObjects(schema: Schema): Schema {
  if (!isSchemaObject(schema)) return schema;
  if (schema.$ref !== undefined) {
    const id = definitionId(schema.$ref);
    if (!Object.hasOwn(strictDefs, id)) {
      strictDefs[id] = true; // placeholder: recursive definitions refer back to themselves
      strictDefs[id] = closeObjects(definition(id));
    }
    return schema;
  }
  const closed =
    schema.type === 'object' &&
    schema.additionalProperties === undefined &&
    schema.patternProperties === undefined;
  return {
    ...schema,
    ...(schema.properties && { properties: mapRecord(schema.properties) }),
    ...(schema.patternProperties && {
      patternProperties: mapRecord(schema.patternProperties),
    }),
    ...(schema.anyOf && { anyOf: schema.anyOf.map(closeObjects) }),
    ...(schema.allOf && { allOf: schema.allOf.map(closeObjects) }),
    ...(schema.prefixItems && {
      prefixItems: schema.prefixItems.map(closeObjects),
    }),
    ...(schema.items !== undefined && { items: closeObjects(schema.items) }),
    ...(schema.additionalProperties !== undefined && {
      additionalProperties: closeObjects(schema.additionalProperties),
    }),
    ...(closed && { additionalProperties: false }),
  };
}

function mapRecord(
  record: Readonly<Record<string, Schema>>,
): Record<string, Schema> {
  return Object.fromEntries(
    Object.entries(record).map(([key, child]) => [key, closeObjects(child)]),
  );
}
