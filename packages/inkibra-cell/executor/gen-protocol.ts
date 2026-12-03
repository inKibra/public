// Generates `protocol.gen.ts`, the Bun side's protocol types, from
// `protocol.schema.json`, which `src/protocol.rs` generates (inKibra/core#1479):
// the protocol has one definition, in Rust, and this side never writes it
// by hand.
//
//   bun executor/gen-protocol.ts            write protocol.gen.ts
//   bun executor/gen-protocol.ts --check    fail if it is stale
//
// The schema is what `schemars` emits for serde types: `$defs`, objects with
// `properties` and `required`, `oneOf`/`anyOf` unions (internally tagged
// enums carry a `t` const; flattened ones merge their properties), nullable
// types as `["T", "null"]`, tuples as `prefixItems`.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Schema = {
  $ref?: string;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  prefixItems?: Schema[];
  oneOf?: Schema[];
  anyOf?: Schema[];
  $defs?: Record<string, Schema>;
  'x-nullable'?: boolean;
};

/** The schema without its `null` alternative. */
function withoutNull(schema: Schema): Schema {
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t) => t !== 'null');
    return { ...schema, type: types.length === 1 ? types[0] : types };
  }
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants !== undefined && schema.properties === undefined) {
    const kept = variants.filter((v) => v.type !== 'null');
    if (kept.length === 1 && kept[0] !== undefined)
      return { ...kept[0], description: schema.description };
    return { ...schema, anyOf: kept, oneOf: undefined };
  }
  return schema;
}

const SCHEMA = join(import.meta.dir, 'protocol.schema.json');
const OUT = join(import.meta.dir, 'protocol.gen.ts');

const doc = (text: string | undefined, indent: string): string => {
  if (text === undefined || text.trim() === '') return '';
  const lines = text.trim().split('\n');
  if (lines.length === 1) return `${indent}/** ${lines[0]} */\n`;
  return `${indent}/**\n${lines.map((line) => `${indent} *${line === '' ? '' : ` ${line}`}`).join('\n')}\n${indent} */\n`;
};

const key = (name: string) =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);

function scalar(type: string): string {
  switch (type) {
    case 'string':
      return 'string';
    case 'integer':
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array':
      return 'unknown[]';
    case 'object':
      return 'Record<string, unknown>';
    default:
      throw new Error(`unknown schema type ${type}`);
  }
}

function union(parts: string[]): string {
  const unique = [...new Set(parts)];
  return unique.length === 1
    ? (unique[0] ?? 'never')
    : unique.map((p) => (p.includes('=>') ? `(${p})` : p)).join(' | ');
}

/** The TypeScript type a schema describes. */
function type(schema: Schema, indent: string): string {
  if (schema.$ref !== undefined) return schema.$ref.replace('#/$defs/', '');
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum !== undefined)
    return union(schema.enum.map((value) => JSON.stringify(value)));
  const variants = schema.oneOf ?? schema.anyOf;
  if (schema.properties !== undefined || variants !== undefined) {
    const base =
      schema.properties === undefined ? undefined : object(schema, indent);
    if (variants === undefined) return base ?? 'Record<string, never>';
    const alternatives = union(
      variants.map((variant) => type(variant, `${indent}  `)),
    );
    if (base === undefined)
      return variants.length <= 3
        ? alternatives
        : `\n${indent}  | ${variants.map((v) => type(v, `${indent}  `)).join(`\n${indent}  | `)}`;
    return `${base} & (${alternatives})`;
  }
  const types =
    schema.type === undefined
      ? []
      : Array.isArray(schema.type)
        ? schema.type
        : [schema.type];
  if (types.length === 0) return 'unknown';
  return union(
    types.map((t) => {
      if (t === 'array') {
        if (schema.prefixItems !== undefined)
          return `[${schema.prefixItems.map((item) => type(item, indent)).join(', ')}]`;
        return schema.items === undefined
          ? 'unknown[]'
          : `${wrap(type(schema.items, indent))}[]`;
      }
      if (t === 'object') {
        if (typeof schema.additionalProperties === 'object')
          return `Record<string, ${type(schema.additionalProperties, indent)}>`;
        return 'Record<string, unknown>';
      }
      return scalar(t);
    }),
  );
}

const wrap = (t: string) =>
  /[|&\s]/.test(t) && !t.startsWith('{') ? `(${t})` : t;

/** An object type: its properties, with `required` ones not optional. */
function object(schema: Schema, indent: string): string {
  const required = new Set(schema.required ?? []);
  const inner = `${indent}  `;
  const lines = Object.entries(schema.properties ?? {}).map(
    ([name, property]) => {
      // An optional field the host omits when absent is `?: T`; one the Bun side
      // also sends as `null` is marked `x-nullable` in the Rust source.
      const optional = !required.has(name);
      const shown =
        optional && property['x-nullable'] !== true
          ? withoutNull(property)
          : property;
      return `${doc(property.description, inner)}${inner}${key(name)}${optional ? '?' : ''}: ${type(shown, inner)};`;
    },
  );
  if (schema.additionalProperties === true)
    lines.push(`${inner}[key: string]: unknown;`);
  return `{\n${lines.join('\n')}\n${indent}}`;
}

export function generate(schema: Schema): string {
  const version = (schema as { 'x-protocol-version'?: number })[
    'x-protocol-version'
  ];
  const defs = Object.entries(schema.$defs ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const out = [
    '// GENERATED by executor/gen-protocol.ts from protocol.schema.json, which',
    "// executor/src/protocol.rs generates: the host<->Bun wire protocol's only",
    '// definition is in Rust (inKibra/core#1479). Do not edit this file.',
    '',
    `/** The protocol version this build speaks; it names it in \`ready\`. */`,
    `export const PROTOCOL_VERSION = ${version};`,
    '',
  ];
  for (const [name, def] of defs)
    out.push(
      `${doc(def.description, '')}export type ${name} = ${type(def, '')};`,
      '',
    );
  return `${out.join('\n').trimEnd()}\n`;
}

if (import.meta.main) {
  const generated = generate(
    JSON.parse(readFileSync(SCHEMA, 'utf8')) as Schema,
  );
  if (process.argv.includes('--check')) {
    const current = readFileSync(OUT, 'utf8');
    if (current !== generated) {
      console.error(
        'executor/protocol.gen.ts is stale: run `bun executor/gen-protocol.ts`',
      );
      process.exit(1);
    }
  } else writeFileSync(OUT, generated);
}
