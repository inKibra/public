/**
 * The JSON Schema (2020-12) subset the prepared-schema generator emits. Every
 * named TypeScript type becomes one entry of the shared `$defs` registry and is
 * referenced as `{ $ref: '#/$defs/<id>' }`.
 */
export type Schema = boolean | SchemaObject;

export type SchemaObject = {
  readonly $ref?: string;
  readonly type?:
    'string' | 'number' | 'integer' | 'boolean' | 'null' | 'object' | 'array';
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly anyOf?: readonly Schema[];
  readonly allOf?: readonly Schema[];
  /** Union specialization: the keys another member requires, which this one must not carry. */
  readonly not?: Schema;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: Schema;
  readonly patternProperties?: Readonly<Record<string, Schema>>;
  readonly propertyNames?: Schema;
  readonly items?: Schema;
  readonly prefixItems?: readonly Schema[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly format?: string;
  readonly pattern?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
  readonly description?: string;
  /** A model reference position (`ModelReference<kind>` in api-base); validation ignores it. */
  readonly 'x-reference'?: string;
};

/**
 * One validated type. JSON Schema cannot express `undefined`, so a type that
 * admits it at the top level (`T | undefined`, `undefined`, `void`) carries
 * `acceptsUndefined` and its schema describes the remaining members.
 */
export type SchemaEntry = {
  readonly schema: Schema;
  readonly acceptsUndefined: boolean;
};

export const DEFS_PREFIX = '#/$defs/';

export function isSchemaObject(
  schema: Schema | undefined,
): schema is SchemaObject {
  return typeof schema === 'object';
}
