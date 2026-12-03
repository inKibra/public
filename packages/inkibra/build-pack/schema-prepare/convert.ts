import type { Schema, SchemaObject } from '@inkibra/schema-runtime';
import { type Node, SyntaxKind } from 'tsrs/ast';
import {
  type API,
  type Checker,
  type Program,
  type NodeHandle,
  ElementFlags,
  ObjectFlags,
  type Symbol as TsSymbol,
  SymbolFlags,
  type TemplateLiteralType,
  type Type,
  TypeFlags,
  TypeFormatFlags,
} from 'tsrs/sync';

/** Declarations whose type text can name an alias the checker types hide. */
const WALKED = new Set<number>([
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.PropertySignature,
  SyntaxKind.PropertyDeclaration,
  SyntaxKind.Parameter,
]);

/**
 * Converts checker types into JSON Schema 2020-12. Every named type (alias,
 * interface, enum) becomes one `$defs` entry keyed by its declaration and
 * instantiation, so each type is converted once per run and appears once per
 * bundle. Anything without a faithful JSON Schema is refused with its
 * location, never approximated.
 */

export type Refusal = { where: string; message: string };
export type Warning = { where: string; message: string };

export type ValueSchema = { schema: Schema; admitsUndefined: boolean };

type Definition = {
  id: string;
  schema: Schema;
  deps: Set<string>;
  refs: Set<string>;
  /** Declarations whose named aliases are dependencies too (see `resolveDeclarationDeps`). */
  roots: Set<string>;
};

type Collector = { deps: Set<string>; refs: Set<string>; roots: Set<string> };
const newCollector = (): Collector => ({
  deps: new Set(),
  refs: new Set(),
  roots: new Set(),
});

const BUILTIN_OBJECTS = new Set([
  'Date',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Uint8Array',
  'ArrayBuffer',
  'Blob',
  'File',
  'FormData',
  'RegExp',
  'Promise',
  'Error',
  'URL',
  'Headers',
  'Request',
  'Response',
  'ReadableStream',
  'Buffer',
  'DataView',
]);

const NUMBER_PATTERN = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?';

/** Typia's numeric `Type` tag bounds that its `schema` field leaves out. */
const TYPE_TAG_BOUNDS: Record<string, { minimum?: number; maximum?: number }> =
  {
    int8: { minimum: -128, maximum: 127 },
    uint8: { minimum: 0, maximum: 255 },
    int16: { minimum: -32768, maximum: 32767 },
    uint16: { minimum: 0, maximum: 65535 },
    int32: { minimum: -2147483648, maximum: 2147483647 },
    uint32: { minimum: 0, maximum: 4294967295 },
    uint64: { minimum: 0 },
  };

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function stripAnchors(pattern: string): string {
  return pattern.replace(/^\^/, '').replace(/\$$/, '');
}

function sanitize(name: string): string {
  return (
    name
      .replace(/[^A-Za-z0-9_.]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80) || 'Anonymous'
  );
}

function hash(text: string): string {
  return Bun.hash(text).toString(36).padStart(8, '0').slice(-8);
}

/**
 * The file object tsrs returns, which `NodeHandle.resolve` uses to find a node
 * by its handle's index; not part of the public `SourceFile` type.
 */
type IndexedSourceFile = { getOrCreateNodeAtIndex(index: number): Node };

/** Identifiers that name a type inside `node` (`Foo`, `Foo<T>`, the `Name` of `Ns.Name`). */
function typeNames(node: Node): Node[] {
  const names: Node[] = [];
  const visit = (child: Node): void => {
    const parent = child.parent;
    if (
      child.kind === SyntaxKind.Identifier &&
      parent !== undefined &&
      (parent.kind === SyntaxKind.TypeReference ||
        parent.kind === SyntaxKind.ExpressionWithTypeArguments ||
        (parent.kind === SyntaxKind.QualifiedName &&
          (parent as Node & { right: Node }).right === child))
    )
      names.push(child);
    child.forEachChild(visit);
  };
  node.forEachChild(visit);
  return names;
}

export class SchemaConverter {
  readonly definitions = new Map<string, Definition>();
  readonly refusals: Refusal[] = [];
  readonly warnings: Warning[] = [];
  private readonly defIdByType = new Map<number, string>();
  /** Anonymous structured types being converted: re-entering one makes it a definition. */
  private readonly anonymous = new Map<
    number,
    { id: string; recursive: boolean }
  >();
  private depth = 0;
  private readonly anonymousCache = new Map<
    number,
    { schema: Schema } & Collector
  >();
  private readonly tagCache = new Map<number, boolean>();
  private readonly brandCache = new Map<number, boolean>();
  private readonly fragmentCache = new Map<
    number,
    Record<string, unknown> | undefined
  >();
  private collector: Collector = newCollector();
  /** Declarations by key, for the batched dependency pass. */
  private readonly handles = new Map<string, NodeHandle>();
  /** Entry type arguments whose named types are roots of their collector. */
  private readonly entryNames: { names: Node[]; roots: Set<string> }[] = [];

  constructor(private readonly checker: Checker) {}

  /** Converts an entry type; returns its schema and the files and definitions it depends on. */
  entry(
    type: Type,
    where: string,
    /** The type argument as written; the declarations it names are dependencies. */
    node?: Node,
  ): ValueSchema & Collector {
    const previous = this.collector;
    this.collector = newCollector();
    try {
      if (node !== undefined) {
        const names = typeNames(node);
        if (names.length > 0)
          this.entryNames.push({ names, roots: this.collector.roots });
      }
      const value = this.value(type, where);
      return { ...value, ...this.collector };
    } finally {
      this.collector = previous;
    }
  }

  /** Every definition reachable from `refs`. */
  closure(refs: Iterable<string>): Set<string> {
    const out = new Set<string>();
    const stack = [...refs];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (out.has(id)) continue;
      out.add(id);
      for (const next of this.definitions.get(id)?.refs ?? []) stack.push(next);
    }
    return out;
  }

  private refuse(where: string, message: string): Schema {
    this.refusals.push({ where, message });
    return false;
  }

  private noteSymbol(symbol: TsSymbol | undefined): void {
    for (const declaration of symbol?.declarations ?? []) {
      this.collector.deps.add(String(declaration.path));
      this.collector.roots.add(this.remember(declaration));
    }
  }

  private remember(declaration: NodeHandle): string {
    const key = `${declaration.path}#${declaration.index}`;
    if (!this.handles.has(key)) this.handles.set(key, declaration);
    return key;
  }

  /**
   * Adds to each collector's files those of the aliases its declarations'
   * type text names, transitively. Primitive and template-literal aliases
   * (`type Id = \`id-${string}\``) reduce to structural schemas with no
   * symbol of their own, so the checker types alone never reach their files.
   * Only type-alias bodies and member or parameter annotations are read:
   * interfaces, classes and enums contribute their file, and their members
   * are noted one by one as they are converted.
   *
   * Runs once after conversion and walks the declaration graph level by
   * level; each level costs a few batched round trips to tsrs, not a few per
   * declaration, and each source file is fetched once (a `NodeHandle.resolve`
   * per declaration fetches its whole file again). Returns the files for a
   * set of roots.
   */
  resolveDeclarationDeps(
    api: API,
    program: Program,
  ): (roots: Iterable<string>) => Set<string> {
    // Entry type arguments: their named declarations become roots.
    const entryNames = this.entryNames.flatMap((e) => e.names);
    const entrySymbols = this.symbolsAt(api, entryNames);
    let at = 0;
    for (const entry of this.entryNames)
      for (let i = 0; i < entry.names.length; i++)
        for (const declaration of entrySymbols[at++]?.declarations ?? [])
          entry.roots.add(this.remember(declaration));

    const files = new Map<string, IndexedSourceFile | undefined>();
    const edges = new Map<string, string[]>();
    let frontier = [...this.handles.keys()];
    while (frontier.length > 0) {
      const walk: string[] = [];
      for (const key of frontier) {
        if (edges.has(key)) continue;
        const handle = this.handles.get(key)!;
        edges.set(key, []);
        // Library and dependency types change only with the lockfile.
        if (
          !String(handle.path).includes('/node_modules/') &&
          WALKED.has(handle.kind)
        )
          walk.push(key);
      }
      const missing = [
        ...new Set(walk.map((key) => this.handles.get(key)!.path)),
      ].filter((path) => !files.has(String(path)));
      const fetched = api.batch(
        ...missing.map((path) => program.getSourceFileByPath.gen(path)),
      );
      missing.forEach((path, i) => {
        files.set(String(path), fetched[i] as IndexedSourceFile | undefined);
      });
      const nodes = walk.map((key) => {
        const handle = this.handles.get(key)!;
        return files
          .get(String(handle.path))
          ?.getOrCreateNodeAtIndex(handle.index);
      });
      const names = nodes.map((node) =>
        node === undefined ? [] : typeNames(node),
      );
      const symbols = this.symbolsAt(api, names.flat());
      const next: string[] = [];
      let index = 0;
      walk.forEach((key, i) => {
        const children = edges.get(key)!;
        for (let n = 0; n < names[i]!.length; n++)
          for (const declaration of symbols[index++]?.declarations ?? []) {
            const child = this.remember(declaration);
            children.push(child);
            if (!edges.has(child)) next.push(child);
          }
      });
      frontier = next;
    }

    const memo = new Map<string, ReadonlySet<string>>();
    const filesOf = (root: string): ReadonlySet<string> => {
      const known = memo.get(root);
      if (known !== undefined) return known;
      const files = new Set<string>();
      const seen = new Set<string>();
      const pending = [root];
      while (pending.length > 0) {
        const key = pending.pop()!;
        if (seen.has(key)) continue;
        seen.add(key);
        const done = memo.get(key);
        if (done !== undefined) {
          for (const file of done) files.add(file);
          continue;
        }
        files.add(String(this.handles.get(key)!.path));
        pending.push(...(edges.get(key) ?? []));
      }
      memo.set(root, files);
      return files;
    };
    const resolve = (roots: Iterable<string>) => {
      const files = new Set<string>();
      for (const root of roots)
        for (const file of filesOf(root)) files.add(file);
      return files;
    };
    for (const definition of this.definitions.values())
      for (const file of resolve(definition.roots)) definition.deps.add(file);
    return resolve;
  }

  /** The symbols at `names` (one result per name), imports resolved, in two batched round trips. */
  private symbolsAt(
    api: API,
    names: readonly Node[],
  ): (TsSymbol | undefined)[] {
    if (names.length === 0) return [];
    const symbols = this.checker.getSymbolAtLocation(names);
    const aliased = symbols.flatMap((symbol, i) =>
      symbol !== undefined && symbol.flags & SymbolFlags.Alias ? [i] : [],
    );
    const targets = api.batch(
      ...aliased.map((i) => this.checker.getAliasedSymbol.gen(symbols[i]!)),
    );
    aliased.forEach((i, n) => {
      symbols[i] = targets[n];
    });
    return symbols;
  }

  /** A property or entry value: `undefined` is not a JSON value and becomes optionality. */
  value(type: Type, where: string): ValueSchema {
    const f = type.flags;
    if (f & (TypeFlags.Any | TypeFlags.Unknown))
      return { schema: true, admitsUndefined: true };
    if (f & (TypeFlags.Undefined | TypeFlags.Void))
      return { schema: false, admitsUndefined: true };
    if (type.isUnionType()) {
      const members = type.getTypes();
      const defined = members.filter(
        (m) => !(m.flags & (TypeFlags.Undefined | TypeFlags.Void)),
      );
      if (defined.length !== members.length) {
        if (
          defined.some((m) => m.flags & (TypeFlags.Any | TypeFlags.Unknown))
        ) {
          return { schema: true, admitsUndefined: true };
        }
        return { schema: this.members(defined, where), admitsUndefined: true };
      }
    }
    return { schema: this.convert(type, where), admitsUndefined: false };
  }

  private definitionName(
    type: Type,
  ): { name: string; identity: string; symbol: TsSymbol } | undefined {
    const alias = type.getAliasSymbol();
    const symbol = alias ?? type.getSymbol();
    if (symbol === undefined) return undefined;
    if (alias === undefined) {
      if (
        !(
          symbol.flags &
          (SymbolFlags.Interface |
            SymbolFlags.Class |
            SymbolFlags.RegularEnum |
            SymbolFlags.ConstEnum)
        )
      ) {
        return undefined;
      }
      if (this.checker.isArrayType(type) || this.checker.isTupleType(type))
        return undefined;
    }
    const declaration = symbol.declarations[0];
    if (declaration === undefined) return undefined;
    const name = this.checker.typeToString(
      type,
      undefined,
      TypeFormatFlags.NoTruncation,
    );
    const generic = name.includes('<');
    const qualified = generic
      ? this.checker.typeToString(
          type,
          undefined,
          TypeFormatFlags.NoTruncation | TypeFormatFlags.UseFullyQualifiedType,
        )
      : symbol.name;
    return {
      name,
      identity: `${declaration.path}#${declaration.index}|${qualified}`,
      symbol,
    };
  }

  convert(type: Type, where: string): Schema {
    const f = type.flags;
    if (f & (TypeFlags.Any | TypeFlags.Unknown)) return true;
    if (f & TypeFlags.Never) return false;
    if (f & (TypeFlags.Undefined | TypeFlags.Void)) {
      return this.refuse(
        where,
        'undefined in a position JSON Schema cannot express (array element or union inside an array)',
      );
    }
    if (f & TypeFlags.Null) return { type: 'null' };
    if (f & TypeFlags.TypeParameter)
      return this.refuse(
        where,
        `unresolved type parameter ${this.checker.typeToString(type)}`,
      );
    if (
      f &
      (TypeFlags.Conditional |
        TypeFlags.Index |
        TypeFlags.IndexedAccess |
        TypeFlags.Substitution)
    ) {
      return this.refuse(
        where,
        `deferred generic type ${this.checker.typeToString(type)}`,
      );
    }
    if (f & TypeFlags.ESSymbolLike) return this.refuse(where, 'symbol');
    if (f & TypeFlags.BigIntLike)
      return this.refuse(where, 'bigint has no JSON representation');
    if (f & TypeFlags.StringMapping)
      return this.refuse(where, 'string mapping type (Uppercase<…>, …)');

    const named =
      (f & (TypeFlags.Object | TypeFlags.Union | TypeFlags.Intersection)) !== 0
        ? this.definitionName(type)
        : undefined;
    if (named !== undefined) return this.reference(type, named, where);
    if (!(f & (TypeFlags.Object | TypeFlags.Union | TypeFlags.Intersection)))
      return this.structure(type, where);
    const cached = this.anonymousCache.get(type.id);
    if (cached !== undefined) {
      for (const dep of cached.deps) this.collector.deps.add(dep);
      for (const ref of cached.refs) this.collector.refs.add(ref);
      for (const root of cached.roots) this.collector.roots.add(root);
      return cached.schema;
    }
    const pending = this.anonymous.get(type.id);
    if (pending !== undefined) {
      if (pending.id === '') {
        const text = this.checker.typeToString(
          type,
          undefined,
          TypeFormatFlags.NoTruncation | TypeFormatFlags.UseFullyQualifiedType,
        );
        pending.id = `Anonymous__${hash(text)}`;
      }
      pending.recursive = true;
      this.collector.refs.add(pending.id);
      return { $ref: `#/$defs/${pending.id}` };
    }
    if (this.depth > 200)
      return this.refuse(where, 'type nesting deeper than 200 levels');
    const marker = { id: '', recursive: false };
    this.anonymous.set(type.id, marker);
    const outer = this.collector;
    this.collector = newCollector();
    this.depth++;
    try {
      const schema = this.structure(type, where);
      const own = this.collector;
      let result: Schema = schema;
      if (marker.recursive) {
        this.definitions.set(marker.id, {
          id: marker.id,
          schema,
          deps: new Set(own.deps),
          refs: new Set(own.refs),
          roots: new Set(own.roots),
        });
        own.refs = new Set([marker.id]);
        result = { $ref: `#/$defs/${marker.id}` };
      }
      this.anonymousCache.set(type.id, {
        schema: result,
        deps: own.deps,
        refs: own.refs,
        roots: own.roots,
      });
      for (const dep of own.deps) outer.deps.add(dep);
      for (const ref of own.refs) outer.refs.add(ref);
      for (const root of own.roots) outer.roots.add(root);
      return result;
    } finally {
      this.collector = outer;
      this.depth--;
      this.anonymous.delete(type.id);
    }
  }

  private reference(
    type: Type,
    named: { name: string; identity: string; symbol: TsSymbol },
    where: string,
  ): Schema {
    let id = this.defIdByType.get(type.id);
    if (id === undefined) {
      id = `${sanitize(named.name)}__${hash(named.identity)}`;
      this.defIdByType.set(type.id, id);
      if (!this.definitions.has(id)) {
        const definition: Definition = {
          id,
          schema: true,
          deps: new Set(),
          refs: new Set(),
          roots: new Set(),
        };
        this.definitions.set(id, definition);
        const previous = this.collector;
        this.collector = {
          deps: definition.deps,
          refs: definition.refs,
          roots: definition.roots,
        };
        try {
          this.noteSymbol(named.symbol);
          definition.schema = this.structure(type, `${where} (${named.name})`);
        } finally {
          this.collector = previous;
        }
      }
    }
    this.collector.refs.add(id);
    return { $ref: `#/$defs/${id}` };
  }

  private structure(type: Type, where: string): Schema {
    const f = type.flags;
    if (f & TypeFlags.Null) return { type: 'null' };
    if (f & TypeFlags.StringLiteral || f & TypeFlags.NumberLiteral) {
      return { const: type.isLiteralType() ? type.value : undefined };
    }
    if (f & TypeFlags.BooleanLiteral)
      return { const: this.checker.typeToString(type) === 'true' };
    if (f & TypeFlags.String) return { type: 'string' };
    if (f & TypeFlags.Number) return { type: 'number' };
    if (f & TypeFlags.Boolean && !type.isUnionType())
      return { type: 'boolean' };
    if (f & TypeFlags.TemplateLiteral) {
      const pattern = this.templatePattern(type as TemplateLiteralType, where);
      return pattern === undefined
        ? false
        : { type: 'string', pattern: `^${pattern}$` };
    }
    if (type.isUnionType()) return this.members(type.getTypes(), where);
    if (type.isIntersectionType())
      return this.intersection(type.getTypes(), type, where);
    if (f & TypeFlags.Object) return this.object(type, where);
    return this.refuse(
      where,
      `unhandled type ${this.checker.typeToString(type)} (flags ${f})`,
    );
  }

  /** A union: literals collapse into `enum`, `true | false` into boolean, the rest into `anyOf`. */
  members(members: readonly Type[], where: string): Schema {
    const literals: unknown[] = [];
    const others: Schema[] = [];
    const hasTrue = members.some(
      (m) =>
        m.flags & TypeFlags.BooleanLiteral &&
        this.checker.typeToString(m) === 'true',
    );
    const hasFalse = members.some(
      (m) =>
        m.flags & TypeFlags.BooleanLiteral &&
        this.checker.typeToString(m) === 'false',
    );
    const excluded = this.specializingKeys(members);
    for (const member of members) {
      if (member.flags & TypeFlags.BooleanLiteral && hasTrue && hasFalse)
        continue;
      if (member.flags & (TypeFlags.StringLiteral | TypeFlags.NumberLiteral)) {
        literals.push(member.isLiteralType() ? member.value : undefined);
      } else if (member.flags & TypeFlags.BooleanLiteral) {
        literals.push(this.checker.typeToString(member) === 'true');
      } else {
        const schema = this.convert(member, where);
        if (schema === false) continue;
        const keys = excluded.get(member);
        if (keys === undefined || keys.length === 0) {
          others.push(schema);
          continue;
        }
        // Beside the member's own keywords (2020-12 allows them next to
        // `$ref`), so value walkers still see the member's shape.
        const not: Schema = {
          anyOf: keys.map((key) => ({ required: [key] })),
        };
        others.push(
          schema === true
            ? { not }
            : schema.not === undefined
              ? { ...schema, not }
              : { allOf: [schema, { not }] },
        );
      }
    }
    if (hasTrue && hasFalse) others.unshift({ type: 'boolean' });
    if (literals.length === 1) others.unshift({ const: literals[0] });
    else if (literals.length > 1) others.unshift({ enum: literals });
    if (others.length === 0) return false;
    if (others.length === 1) return others[0]!;
    return { anyOf: others };
  }

  /**
   * Typia chooses an object union member by a literal discriminant when every
   * member has one; otherwise by its distinguishing properties: an input
   * carrying a key that only other members require is not this member, even
   * when its own properties match. For the latter, each member maps to the
   * keys it must not carry (required by another member, undeclared here).
   */
  private specializingKeys(members: readonly Type[]): Map<Type, string[]> {
    const isList = (t: Type) =>
      this.checker.isArrayType(t) || this.checker.isTupleType(t);
    const objects = members.filter(
      (m) =>
        m.flags & TypeFlags.Object &&
        !isList(m) &&
        this.checker.getSignaturesOfType(m, 0).length === 0,
    );
    const result = new Map<Type, string[]>();
    if (objects.length < 2) return result;
    const shape = objects.map((member) => {
      const properties = this.checker
        .getPropertiesOfType(member)
        .filter((p) => !this.isPhantomKey(p));
      return {
        member,
        declared: new Set(properties.map((p) => p.name)),
        required: properties
          .filter((p) => (p.flags & SymbolFlags.Optional) === 0)
          .map((p) => p.name),
        literal: new Map(
          properties.flatMap((p) => {
            const type = this.checker.getTypeOfSymbol(p);
            return type.isLiteralType()
              ? [[p.name, JSON.stringify(type.value)] as const]
              : [];
          }),
        ),
      };
    });
    const discriminated = [...shape[0]!.literal.keys()].some((key) => {
      const values = shape.map((s) => s.literal.get(key));
      return (
        values.every((v) => v !== undefined) &&
        new Set(values).size === values.length
      );
    });
    if (discriminated) return result;
    for (const own of shape) {
      const keys = new Set<string>();
      for (const other of shape)
        if (other !== own)
          for (const key of other.required)
            if (!own.declared.has(key)) keys.add(key);
      result.set(own.member, [...keys].sort());
    }
    return result;
  }

  private isTag(type: Type): boolean {
    if (!(type.flags & TypeFlags.Object)) return false;
    let tag = this.tagCache.get(type.id);
    if (tag === undefined) {
      tag = this.checker.getPropertyOfType(type, 'typia.tag') !== undefined;
      this.tagCache.set(type.id, tag);
    }
    return tag;
  }

  private isPhantomKey(symbol: TsSymbol): boolean {
    return (
      String(symbol.escapedName).startsWith('__@') ||
      symbol.name === 'typia.tag'
    );
  }

  /** A brand: an object whose members are all optional or keyed by a unique symbol. */
  private isBrand(type: Type): boolean {
    let brand = this.brandCache.get(type.id);
    if (brand === undefined) {
      brand = this.checker
        .getPropertiesOfType(type)
        .every(
          (p) => (p.flags & SymbolFlags.Optional) !== 0 || this.isPhantomKey(p),
        );
      this.brandCache.set(type.id, brand);
    }
    return brand;
  }

  private intersection(
    parts: readonly Type[],
    whole: Type,
    where: string,
  ): Schema {
    const tags = parts.filter((p) => this.isTag(p));
    const rest = parts.filter((p) => !this.isTag(p));
    const isList = (p: Type) =>
      this.checker.isArrayType(p) || this.checker.isTupleType(p);
    const primitives = rest.filter(
      (p) => !(p.flags & TypeFlags.Object) || isList(p),
    );
    const objects = rest.filter(
      (p) => p.flags & TypeFlags.Object && !isList(p),
    );
    if (primitives.length > 0) {
      const real = objects.filter((o) => !this.isBrand(o));
      if (real.length > 0) {
        this.warnings.push({
          where,
          message: `uninhabitable intersection ${this.checker.typeToString(whole)}: a primitive cannot have the required members of ${real.map((o) => this.checker.typeToString(o)).join(', ')}; treated as never`,
        });
        return false;
      }
      if (primitives.length > 1) {
        this.warnings.push({
          where,
          message: `uninhabitable intersection ${this.checker.typeToString(whole)}: no value is several of ${primitives.map((p) => this.checker.typeToString(p)).join(', ')}; treated as never`,
        });
        return false;
      }
      return this.applyTags(this.convert(primitives[0]!, where), tags, where);
    }
    if (tags.length > 0 && objects.length <= 1) {
      return objects.length === 0
        ? this.refuse(where, 'a tag without a base type')
        : this.applyTags(this.convert(objects[0]!, where), tags, where);
    }
    return this.object(whole, where);
  }

  /** Merges each tag's `schema` fragment (and Typia's numeric `Type` bounds) into the base schema. */
  private applyTags(
    base: Schema,
    tags: readonly Type[],
    where: string,
  ): Schema {
    if (tags.length === 0) return base;
    const fragments: Record<string, unknown>[] = [];
    for (const tag of tags) {
      if (this.fragmentCache.has(tag.id)) {
        const cachedFragment = this.fragmentCache.get(tag.id);
        if (cachedFragment !== undefined) fragments.push(cachedFragment);
        continue;
      }
      const fragment = this.tagFragment(tag, where);
      this.fragmentCache.set(tag.id, fragment);
      if (fragment !== undefined) fragments.push(fragment);
    }
    return this.mergeFragments(base, fragments);
  }

  private tagFragment(
    tag: Type,
    where: string,
  ): Record<string, unknown> | undefined {
    {
      const info = this.checker.getNonNullableType(
        this.checker.getTypeOfSymbol(
          this.checker.getPropertyOfType(tag, 'typia.tag')!,
        ),
      );
      const schemaSymbol = this.checker.getPropertyOfType(info, 'schema');
      const kindSymbol = this.checker.getPropertyOfType(info, 'kind');
      const kind =
        kindSymbol === undefined
          ? undefined
          : this.literal(this.checker.getTypeOfSymbol(kindSymbol));
      if (schemaSymbol === undefined) {
        this.refuse(
          where,
          `tag ${String(kind)} has no schema fragment; its JavaScript validate string cannot run without Typia`,
        );
        return undefined;
      }
      const fragment = this.json(
        this.checker.getNonNullableType(
          this.checker.getTypeOfSymbol(schemaSymbol),
        ),
        where,
      );
      if (
        typeof fragment !== 'object' ||
        fragment === null ||
        Array.isArray(fragment)
      ) {
        this.refuse(where, `tag ${String(kind)} schema is not an object`);
        return undefined;
      }
      const record: Record<string, unknown> = { ...fragment };
      if (kind === 'type') {
        const valueSymbol = this.checker.getPropertyOfType(info, 'value');
        const value =
          valueSymbol === undefined
            ? undefined
            : this.literal(this.checker.getTypeOfSymbol(valueSymbol));
        Object.assign(record, TYPE_TAG_BOUNDS[String(value)] ?? {});
      }
      return record;
    }
  }

  private mergeFragments(
    base: Schema,
    fragments: readonly Record<string, unknown>[],
  ): Schema {
    if (fragments.length === 0) return base;
    if (
      typeof base !== 'object' ||
      base.$ref !== undefined ||
      base.anyOf !== undefined
    ) {
      return { allOf: [base, ...fragments.map((f) => f as SchemaObject)] };
    }
    const merged: Record<string, unknown> = { ...base };
    const extra: SchemaObject[] = [];
    for (const fragment of fragments) {
      for (const [keyword, value] of Object.entries(fragment)) {
        if (
          keyword === 'type' &&
          value === 'integer' &&
          merged.type === 'number'
        )
          merged.type = 'integer';
        else if (merged[keyword] === undefined) merged[keyword] = value;
        else if (merged[keyword] !== value)
          extra.push({ [keyword]: value } as SchemaObject);
      }
    }
    const schema = merged as SchemaObject;
    return extra.length === 0 ? schema : { allOf: [schema, ...extra] };
  }

  private literal(type: Type): unknown {
    if (type.flags & (TypeFlags.StringLiteral | TypeFlags.NumberLiteral))
      return type.isLiteralType() ? type.value : undefined;
    if (type.flags & TypeFlags.BooleanLiteral)
      return this.checker.typeToString(type) === 'true';
    return undefined;
  }

  /** A literal type (a tag's `schema` member) as the JSON value it spells. */
  private json(type: Type, where: string): unknown {
    const literal = this.literal(type);
    if (literal !== undefined) return literal;
    if (
      (this.checker.isTupleType(type) || this.checker.isArrayType(type)) &&
      type.isTypeReference()
    ) {
      return this.checker
        .getTypeArguments(type)
        .map((t) => this.json(t, where));
    }
    if (type.flags & TypeFlags.Object) {
      const out: Record<string, unknown> = {};
      for (const p of this.checker.getPropertiesOfType(type)) {
        const v = this.json(
          this.checker.getNonNullableType(this.checker.getTypeOfSymbol(p)),
          where,
        );
        if (v !== undefined) out[p.name] = v;
      }
      return out;
    }
    if (type.flags & (TypeFlags.Undefined | TypeFlags.Never)) return undefined;
    this.refuse(
      where,
      `tag schema member ${this.checker.typeToString(type)} is not a literal`,
    );
    return undefined;
  }

  /** The regex body (unanchored) a template literal type spells; tagged holes splice their own pattern. */
  private templatePattern(
    type: TemplateLiteralType,
    where: string,
  ): string | undefined {
    let pattern = escapeRegex(type.texts[0] ?? '');
    const holes = type.getTypes();
    for (let index = 0; index < holes.length; index++) {
      const hole = this.hole(holes[index]!, where);
      if (hole === undefined) return undefined;
      pattern += hole + escapeRegex(type.texts[index + 1] ?? '');
    }
    return pattern;
  }

  private hole(type: Type, where: string): string | undefined {
    const f = type.flags;
    if (f & TypeFlags.String) return '.*';
    if (f & TypeFlags.Number) return NUMBER_PATTERN;
    if (f & TypeFlags.BigInt) return '-?\\d+';
    if (f & (TypeFlags.StringLiteral | TypeFlags.NumberLiteral))
      return escapeRegex(String(type.isLiteralType() ? type.value : undefined));
    if (f & TypeFlags.BooleanLiteral) return this.checker.typeToString(type);
    if (f & TypeFlags.TemplateLiteral)
      return this.templatePattern(type as TemplateLiteralType, where);
    if (type.isUnionType()) {
      const parts = type.getTypes().map((m) => this.hole(m, where));
      return parts.some((p) => p === undefined)
        ? undefined
        : `(?:${parts.join('|')})`;
    }
    if (type.isIntersectionType()) {
      const parts = type.getTypes();
      const base = parts.find(
        (p) => !this.isTag(p) && !(p.flags & TypeFlags.Object),
      );
      if (base === undefined) {
        this.refuse(
          where,
          `template hole ${this.checker.typeToString(type)} has no base type`,
        );
        return undefined;
      }
      for (const tag of parts.filter((p) => this.isTag(p))) {
        const info = this.checker.getNonNullableType(
          this.checker.getTypeOfSymbol(
            this.checker.getPropertyOfType(tag, 'typia.tag')!,
          ),
        );
        const kindSymbol = this.checker.getPropertyOfType(info, 'kind');
        const valueSymbol = this.checker.getPropertyOfType(info, 'value');
        const kind =
          kindSymbol && this.literal(this.checker.getTypeOfSymbol(kindSymbol));
        const value =
          valueSymbol &&
          this.literal(this.checker.getTypeOfSymbol(valueSymbol));
        if (kind === 'pattern' && typeof value === 'string')
          return `(?:${stripAnchors(value)})`;
      }
      return this.hole(base, where);
    }
    this.refuse(
      where,
      `template literal hole ${this.checker.typeToString(type)}`,
    );
    return undefined;
  }

  private object(type: Type, where: string): Schema {
    const checker = this.checker;
    if (checker.isTupleType(type)) return this.tuple(type, where);
    if (checker.isArrayType(type) && type.isTypeReference()) {
      const [element] = checker.getTypeArguments(type);
      return {
        type: 'array',
        items:
          element === undefined ? true : this.convert(element, `${where}[]`),
      };
    }
    const symbol = type.getSymbol();
    // Only the standard library's Date, Error, Map…: a user interface may share the name (OpenAI's `Error`).
    const isLibraryBuiltin =
      symbol !== undefined &&
      BUILTIN_OBJECTS.has(symbol.name) &&
      symbol.declarations.some((declaration) =>
        /(?:^|\/)lib\.[^/]*\.d\.ts$/.test(declaration.path),
      );
    if (symbol !== undefined && isLibraryBuiltin) {
      return this.refuse(where, `${symbol.name} has no JSON representation`);
    }
    if (checker.getSignaturesOfType(type, 0).length > 0)
      return this.refuse(where, 'function type');
    if (
      'objectFlags' in type &&
      typeof type.objectFlags === 'number' &&
      type.objectFlags & ObjectFlags.Class
    ) {
      return this.refuse(where, `class instance ${checker.typeToString(type)}`);
    }

    const properties: Record<string, Schema> = {};
    const required: string[] = [];
    for (const property of checker.getPropertiesOfType(type)) {
      if (this.isPhantomKey(property)) continue;
      if (property.flags & SymbolFlags.Method) {
        this.refuse(`${where}.${property.name}`, 'method member');
        continue;
      }
      this.noteSymbol(property);
      const value = this.value(
        checker.getTypeOfSymbol(property),
        `${where}.${property.name}`,
      );
      properties[property.name] = value.schema;
      if (!(property.flags & SymbolFlags.Optional) && !value.admitsUndefined)
        required.push(property.name);
    }
    const schema: Record<string, unknown> = { type: 'object' };
    if (Object.keys(properties).length > 0) schema.properties = properties;
    if (required.length > 0) schema.required = required;
    // `Record<A | B, V>` has an index signature per key type: each one's keys
    // (and values) are admitted, so they combine rather than replace.
    const keyNames: Schema[] = [];
    const keyValues: Schema[] = [];
    let anyStringKey = false;
    for (const info of checker.getIndexInfosOfType(type)) {
      const key = info.keyType;
      const value = this.value(info.valueType, `${where}[*]`);
      if (key.flags & TypeFlags.Number) {
        schema.patternProperties = { [`^${NUMBER_PATTERN}$`]: value.schema };
        continue;
      }
      keyValues.push(value.schema);
      if (key.flags & TypeFlags.String) {
        anyStringKey = true;
        continue;
      }
      const names = this.convert(key, `${where}[key]`);
      if (
        typeof names === 'object' &&
        (names.type === 'string' ||
          names.$ref !== undefined ||
          names.allOf !== undefined ||
          names.anyOf !== undefined)
      ) {
        keyNames.push(names);
      } else if (names === true) {
        anyStringKey = true;
      } else {
        this.refuse(where, `index signature key ${checker.typeToString(key)}`);
      }
    }
    if (keyValues.length > 0) {
      const values = uniqueSchemas(keyValues);
      schema.additionalProperties =
        values.length === 1 ? values[0] : { anyOf: values };
      if (!anyStringKey && keyNames.length > 0) {
        const names = uniqueSchemas(keyNames);
        schema.propertyNames = names.length === 1 ? names[0] : { anyOf: names };
      }
    }
    return schema as SchemaObject;
  }

  private tuple(type: Type, where: string): Schema {
    if (!type.isTupleType()) return this.refuse(where, 'not a tuple');
    const target = type.getTarget();
    const elements = this.checker.getTypeArguments(type);
    const prefixItems: Schema[] = [];
    let minItems = 0;
    let rest: Schema | undefined;
    elements.forEach((element, index) => {
      const flags = target.elementFlags[index] ?? ElementFlags.Required;
      if (flags & ElementFlags.Rest) {
        rest = this.convert(element, `${where}[${index}...]`);
        return;
      }
      if (flags & ElementFlags.Variadic) {
        rest = this.refuse(where, 'variadic tuple element');
        return;
      }
      const value = this.value(element, `${where}[${index}]`);
      prefixItems.push(value.schema);
      if (flags & ElementFlags.Required && !value.admitsUndefined)
        minItems = index + 1;
    });
    const schema: SchemaObject = {
      type: 'array',
      prefixItems,
      ...(minItems > 0 && { minItems }),
      ...(rest === undefined
        ? { items: false, maxItems: prefixItems.length }
        : { items: rest }),
    };
    return schema;
  }
}

/** Schemas without repeats, in their first order. */
function uniqueSchemas(schemas: Schema[]): Schema[] {
  const seen = new Set<string>();
  return schemas.filter((schema) => {
    const key = JSON.stringify(schema);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
