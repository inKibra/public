import { scalarPathSegments } from '../scalar-path';
import {
  partitionIndexFor,
  partitionKeySlots,
  partitionMembersSql,
  sqlitePartitionKey,
} from '../partition-index';
import { seededOrderSql } from '../seeded-order';
/**
 * View-aware data operations over Durable Object SQLite collections.
 *
 * Nonversioned collections store one current row per identity. Versioned
 * collections are version-addressed: every write appends a row keyed by
 * `(id, revision)`, main rows have `branch IS NULL`, and a branch's private
 * rows carry its branch id. Every read resolves the logical winner — the
 * visible row with the highest revision — in SQL before filtering results,
 * ordering, paging, relationships, search, or aggregation.
 */
import { Operators, type Filters } from '@inkibra/filters';
import { sql, type SQL } from 'drizzle-orm';
import type {
  AggregateOperation,
  AggregateResult,
  BulkSelection,
  BulkUpdate,
  Cas,
  CollectionSchema,
  DalFilter,
  FindOptions,
  IndexDeclaration,
  MutationResult,
  PartitionReadOptions,
  PointReadOptions,
  RelationshipQuery,
  RemoveResult,
  ReplaceOptions,
  SearchOptions,
  TypedObjectBase,
  SqliteIndexSelection,
  PurgeDeletedOptions,
  UpsertOptions,
} from '../driver';
import { normalizeOrderBy } from '../driver';
import { normalizeReadLimit } from '../read-safety';
import { decodeProjection } from '../projection';
import {
  validateParseStoredPayload,
  validateStoredRowIdentities,
  validateStoredRows,
  validateWinnerRow,
} from './durable-sqlite-store.schemas';

export type StoredRow = {
  id: string;
  type: string;
  version: number;
  created: string;
  modified: string;
  deleted: string | null;
  data: string;
  cas: number;
};

export type StoredPayload = Record<string, unknown>;
export type WinnerRow = StoredRow & { purged: 0 | 1 };
/** What removing a current row needs of it: never its payload. */
export type StoredRowIdentity = Pick<StoredRow, 'id' | 'created' | 'cas'>;

/** The visibility scope a store resolves logical records in. */
export type View =
  | { readonly kind: 'main' }
  | {
      readonly kind: 'branch';
      readonly branch: string;
      readonly pinned: number;
    };

export type SqlExecutor = {
  all<T>(statement: SQL): T[];
  run(statement: SQL): void;
};

export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const BASE_FIELDS = {
  id: true,
  type: true,
  version: true,
  created: true,
  modified: true,
  deleted: true,
} as const;

export const CAS_ALLOCATOR_TABLE = '_dal_cas';
export const REVISION_TABLE = '_dal_revision';
export const FTS_ANALYZER_TABLE = '_dal_fts_analyzer';

export function identifier(value: string, label: string): string {
  if (!IDENTIFIER.test(value)) {
    throw new Error(`Invalid ${label} identifier: ${value}`);
  }
  return `"${value}"`;
}

export class StoreError extends Error {
  constructor(
    message: string,
    readonly code?: '23505' | 'retired' | 'cas' | 'invalid-query',
  ) {
    super(message);
  }
}

const ROW_COLUMNS = sql.raw(
  '"r"."id", "r"."type", "r"."version", "r"."created", "r"."modified", "r"."deleted", "r"."data", "r"."cas"',
);
/** Every row column but the payload, which reads back as `{}`. */
const IDENTITY_COLUMNS = sql.raw(
  '"r"."id", "r"."type", "r"."version", "r"."created", "r"."modified", "r"."deleted", \'{}\' AS "data", "r"."cas"',
);

/** Persisted-row boundary: SQLite returns untyped rows. */
export function storedRows(executor: SqlExecutor, statement: SQL): StoredRow[] {
  const rows = validateStoredRows(executor.all<unknown>(statement));
  if (!rows.success) {
    throw new Error('Durable SQLite returned an invalid persisted row shape', {
      cause: rows.errors,
    });
  }
  return rows.data;
}

export function decodeRow<T extends TypedObjectBase>(row: StoredRow): T {
  const parsed = validateParseStoredPayload(row.data);
  if (!parsed.success) {
    throw new Error(`Stored row ${row.id} has an invalid JSON payload`, {
      cause: parsed.errors,
    });
  }
  // The DAL owns the persisted model contract; SQL columns own its metadata.
  return {
    ...parsed.data,
    id: row.id,
    type: row.type,
    version: row.version,
    created: row.created,
    modified: row.modified,
    ...(row.deleted === null ? {} : { deleted: row.deleted }),
  } as T;
}

export function encodeRow(value: TypedObjectBase, cas: number): StoredRow {
  const data: Record<string, unknown> = {};
  for (const [key, fieldValue] of Object.entries(value)) {
    if (!Object.hasOwn(BASE_FIELDS, key)) data[key] = fieldValue;
  }
  return {
    id: value.id,
    type: value.type,
    version: value.version ?? 0,
    created: value.created,
    modified: value.modified,
    deleted: value.deleted ?? null,
    data: JSON.stringify(data),
    cas,
  };
}

export function casOf(row: Pick<StoredRow, 'cas'>): Cas {
  return { value: String(row.cas) };
}

function casMatches(
  row: Pick<StoredRow, 'cas'>,
  cas: Cas | undefined,
): boolean {
  return cas === undefined || cas.value === String(row.cas);
}

// ============================================================================
// Relation and visibility
// ============================================================================

/**
 * Predicate making `alias` the visible logical winner in `view`. Nonversioned
 * tables hold exactly the current rows.
 */
function winner(schema: CollectionSchema, alias: string, view: View): SQL {
  if (schema.versioned !== true) return sql`true`;
  const a = sql.raw(`"${alias}"`);
  // Main has a transactionally maintained head. Historical revisions remain
  // available to pinned branches, but must not enter recurring main-view scans.
  if (view.kind === 'main')
    return sql`${a}."is_head" = 1 AND ${a}."purged" = 0`;
  const w = sql.raw(`"${alias}_w"`);
  const visible = (row: SQL) =>
    sql`(${row}."branch" = ${view.branch} OR (${row}."branch" IS NULL AND ${row}."revision" <= ${view.pinned}))`;
  return sql`${visible(a)} AND NOT EXISTS (
    SELECT 1 FROM ${sql.identifier(schema.name)} AS ${w}
    WHERE ${w}."id" = ${a}."id" AND ${w}."revision" > ${a}."revision" AND ${visible(w)}
  ) AND ${a}."purged" = 0`;
}

function field(
  schema: CollectionSchema,
  alias: string,
  name: string,
  array = false,
): SQL {
  if (array) identifier(name, 'field');
  else scalarPathSegments(name);
  const a = sql.raw(`"${alias}"`);
  if (Object.hasOwn(BASE_FIELDS, name))
    return sql`${a}.${sql.identifier(name)}`;
  const dals = schema.dals ?? [];
  if (array) {
    // Only legacy models store a generated array column; declared arrays read the JSON.
    if (
      dals.some(
        (dal) => dal.indexes === undefined && dal.arrayIndexes?.includes(name),
      )
    ) {
      return sql`${a}.${sql.identifier(`arr_${name.toLowerCase()}`)}`;
    }
    return sql.raw(`json_extract("${alias}"."data", '$.${name}')`);
  }
  if (dals.some((dal) => dal.indexes !== undefined)) {
    return sql.raw(`json_extract("${alias}"."data", '$.${name}')`);
  }
  if (
    dals.some(
      (dal) =>
        dal.valueIndexes?.includes(name) || dal.numericIndexes?.includes(name),
    )
  ) {
    return sql`${a}.${sql.identifier(`val_${name.toLowerCase()}`)}`;
  }
  for (const dal of dals) {
    for (const [partition, mapping] of Object.entries(
      dal.partitionMappings ?? {},
    )) {
      if (mapping?.[0] === name) {
        return sql`${a}.${sql.identifier(`part_${partition}`)}`;
      }
    }
  }
  return sql.raw(`json_extract("${alias}"."data", '$.${name}')`);
}

function filterCondition(
  schema: CollectionSchema,
  alias: string,
  name: string,
  expression: Filters,
): SQL {
  const column = field(schema, alias, name);
  const comparable = (value: string | number | boolean): string | number => {
    if (typeof value !== 'boolean') return value;
    const bit = Number(value);
    const textColumn =
      !(schema.dals ?? []).some((dal) => dal.indexes !== undefined) &&
      (schema.dals ?? []).some((dal) => dal.valueIndexes?.includes(name)) &&
      !(schema.dals ?? []).some((dal) => dal.numericIndexes?.includes(name));
    return textColumn ? String(bit) : bit;
  };
  const anyOf = (left: SQL, values: readonly (string | number | boolean)[]) =>
    values.length === 0
      ? sql`false`
      : sql`${left} IN (SELECT value FROM json_each(${JSON.stringify(values.map(comparable))}))`;
  switch (expression.operator) {
    case Operators.IS_NULL:
      return sql`(${column} IS NULL) = 1`;
    case Operators.EQUAL:
      return sql`${column} = ${comparable(expression.value)}`;
    case Operators.NOT_EQUAL:
      return sql`${column} != ${comparable(expression.value)}`;
    case Operators.GREATER_THAN:
      return sql`${column} > ${expression.value}`;
    case Operators.GREATER_THAN_OR_EQUAL:
      return sql`${column} >= ${expression.value}`;
    case Operators.LESS_THAN:
      return sql`${column} < ${expression.value}`;
    case Operators.LESS_THAN_OR_EQUAL:
      return sql`${column} <= ${expression.value}`;
    case Operators.BETWEEN:
      return sql`${column} BETWEEN ${expression.firstValue} AND ${expression.secondValue}`;
    case Operators.IN:
      return anyOf(column, expression.values);
    case Operators.NOT_IN:
      return expression.values.length === 0
        ? sql`${column} IS NOT NULL`
        : sql`${column} NOT IN (SELECT value FROM json_each(${JSON.stringify(expression.values.map(comparable))}))`;
    case Operators.LIKE_AND:
    case Operators.LIKE_OR: {
      const fragments = expression.values.map(
        (value) =>
          sql`(${substringCandidate(schema, alias, name, value)} AND LOWER(${column}) LIKE LOWER(${`%${value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`}) ESCAPE '\\')`,
      );
      if (fragments.length === 0) {
        return expression.operator === Operators.LIKE_AND
          ? sql`${column} IS NOT NULL`
          : sql`false`;
      }
      return sql`(${sql.join(fragments, expression.operator === Operators.LIKE_AND ? sql` AND ` : sql` OR `)})`;
    }
    case Operators.ANY_IN:
    case Operators.EVERY_IN:
    case Operators.NOT_ANY_IN:
    case Operators.NOT_EVERY_IN: {
      const array = field(schema, alias, name, true);
      const present = sql`json_type(${array}) = 'array'`;
      const element = sql.raw('"elem"."value"');
      const values: readonly (string | number)[] = expression.values;
      const has = (value: string | number) =>
        sql`EXISTS (SELECT 1 FROM json_each(${array}) AS "elem" WHERE ${element} = ${value})`;
      switch (expression.operator) {
        case Operators.ANY_IN:
          return values.length === 0
            ? sql`false`
            : sql`${present} AND EXISTS (SELECT 1 FROM json_each(${array}) AS "elem" WHERE ${element} IN (SELECT value FROM json_each(${JSON.stringify(values)})))`;
        case Operators.EVERY_IN:
          return values.length === 0
            ? present
            : sql`${present} AND ${sql.join(values.map(has), sql` AND `)}`;
        case Operators.NOT_ANY_IN:
          return values.length === 0
            ? present
            : sql`${present} AND NOT EXISTS (SELECT 1 FROM json_each(${array}) AS "elem" WHERE ${element} IN (SELECT value FROM json_each(${JSON.stringify(values)})))`;
        case Operators.NOT_EVERY_IN:
          return values.length === 0
            ? sql`false`
            : sql`${present} AND (${sql.join(
                values.map((value) => sql`NOT ${has(value)}`),
                sql` OR `,
              )})`;
      }
    }
  }
}

function filterExpression(
  schema: CollectionSchema,
  alias: string,
  filter: DalFilter,
): SQL {
  const parts: SQL[] = [];
  for (const [name, item] of Object.entries(filter)) {
    if (item === undefined) continue;
    if (name === '$and' || name === '$or') {
      const groups: readonly DalFilter[] = filter[name] ?? [];
      if (groups.length === 0) {
        parts.push(name === '$and' ? sql`true` : sql`false`);
        continue;
      }
      const children = groups.map((child) =>
        filterExpression(schema, alias, child),
      );
      parts.push(
        sql`(${sql.join(children, name === '$and' ? sql` AND ` : sql` OR `)})`,
      );
      continue;
    }
    if ('operator' in item) {
      parts.push(filterCondition(schema, alias, name, item));
    } else {
      throw new StoreError(
        `Filter field ${name} is not a field expression`,
        'invalid-query',
      );
    }
  }
  return parts.length === 0 ? sql`true` : sql.join(parts, sql` AND `);
}

function relationshipCondition(
  schema: CollectionSchema,
  outerType: string,
  alias: string,
  relationship: RelationshipQuery,
  view: View,
): SQL {
  const dals = schema.dals ?? [];
  const outer = dals.find((dal) => dal.type === outerType)?.partitionMappings?.[
    relationship.partition
  ];
  const target = dals.find((dal) => dal.type === relationship.model)
    ?.partitionMappings?.[relationship.partition];
  if (!outer || !target || outer.length !== target.length) {
    throw new StoreError(
      `Relationship ${outerType} → ${relationship.model} has no shared partition ${relationship.partition}`,
      'invalid-query',
    );
  }
  const t = `${alias}_rel`;
  // Declared partitions correlate through the partition's own index: one seek
  // per outer row, with the member list in the predicate so the partial index applies.
  const index = partitionIndexFor(schema, relationship.partition);
  const correlations =
    index === undefined
      ? outer.map(
          (outerField, slot) =>
            sql`${field(schema, t, target[slot] ?? outerField)} = ${field(schema, alias, outerField)}`,
        )
      : [
          sql.raw(`"${t}"."type" IN (${partitionMembersSql(index)})`),
          ...outer.map(
            (outerField, slot) =>
              sql`${sql.raw(`(${sqlitePartitionKey(index, slot)})`)} = ${field(schema, alias, outerField)}`,
          ),
        ];
  const pinned =
    index === undefined
      ? sql``
      : sql` INDEXED BY ${sql.identifier(
          schema.versioned === true && view.kind === 'main'
            ? `${index.name}_head`
            : index.name,
        )}`;
  const conditions = [
    sql`${sql.raw(`"${t}"`)}."type" = ${relationship.model}`,
    winner(schema, t, view),
    ...(relationship.includeDeleted === true
      ? []
      : [sql`${sql.raw(`"${t}"`)}."deleted" IS NULL`]),
    ...correlations,
    ...(relationship.filter
      ? [filterExpression(schema, t, relationship.filter)]
      : []),
  ];
  return sql`EXISTS (SELECT 1 FROM ${sql.identifier(schema.name)} AS ${sql.raw(`"${t}"`)}${pinned} WHERE ${sql.join(conditions, sql` AND `)})`;
}

// ============================================================================
// Full-text search (FTS5, native Unicode61 analysis)
// ============================================================================

export type TextIndex = Extract<
  IndexDeclaration,
  { kind: 'fullText' | 'substring' }
> & {
  readonly type: string;
  readonly name: string;
};

export function textIndexTable(collection: string, index: TextIndex): string {
  return identifier(
    `_dal_${index.kind === 'fullText' ? 'fts' : 'trigram'}_${collection}_${index.type}_${index.name}`,
    'text index table',
  );
}

export function textIndexes(schema: CollectionSchema): readonly TextIndex[] {
  return (schema.dals ?? []).flatMap((dal) =>
    Object.entries(dal.indexes ?? {}).flatMap(([name, index]) =>
      index.kind === 'fullText' || index.kind === 'substring'
        ? [{ ...index, type: dal.type, name }]
        : [],
    ),
  );
}

/** FTS5 has no trigrams for fewer than three Unicode characters. */
function substringCandidate(
  schema: CollectionSchema,
  alias: string,
  name: string,
  value: string,
): SQL {
  let characters = 0;
  for (const _ of value) if (++characters === 3) break;
  const candidates: SQL[] = [];
  const row = sql.raw(`"${alias}"`);
  for (const index of textIndexes(schema)) {
    if (index.kind !== 'substring') continue;
    const position = index.fields.indexOf(name);
    if (position < 0) continue;
    if (characters < 3) {
      candidates.push(sql`${row}."type" = ${index.type}`);
      continue;
    }
    const table = sql.raw(textIndexTable(schema.name, index));
    const query = `f${position}_${name} : "${value.replaceAll('"', '""')}"`;
    const identity = schema.versioned
      ? sql`${table}."id" = ${row}."id" AND ${table}."revision" = ${row}."revision"`
      : sql`${table}."id" = ${row}."id"`;
    candidates.push(sql`(${row}."type" = ${index.type} AND EXISTS (
      SELECT 1 FROM ${table} WHERE ${table} MATCH ${query} AND ${identity}
    ))`);
  }
  if (candidates.length === 0)
    throw new StoreError(`Undeclared substring field ${name}`, 'invalid-query');
  return sql`(${sql.join(candidates, sql` OR `)})`;
}

/**
 * Analyze user text with the same Unicode61 tokenizer the index uses, via a
 * scratch FTS5 table and its vocabulary. Tokens are quoted, so user text is
 * never FTS5 query syntax.
 */
function analyzedQuery(executor: SqlExecutor, search: SearchOptions): string {
  executor.run(
    sql`INSERT INTO ${sql.raw(`"${FTS_ANALYZER_TABLE}"`)} ("text") VALUES (${search.text})`,
  );
  let tokens: string[];
  try {
    tokens = executor
      .all<{ term: string }>(
        sql.raw(
          `SELECT "term" FROM "${FTS_ANALYZER_TABLE}_vocab" ORDER BY "offset"`,
        ),
      )
      .map((row) => row.term);
  } finally {
    executor.run(sql.raw(`DELETE FROM "${FTS_ANALYZER_TABLE}"`));
  }
  if (tokens.length === 0) {
    throw new StoreError(
      'Full-text search query contains no searchable tokens',
      'invalid-query',
    );
  }
  const quoted = tokens.map((token) => `"${token.replaceAll('"', '""')}"`);
  switch (search.mode) {
    case 'phrase':
      return `"${tokens.map((token) => token.replaceAll('"', '""')).join(' ')}"`;
    case 'all':
      return quoted.join(' AND ');
    case 'any':
      return quoted.join(' OR ');
  }
}

type SearchParts = { readonly condition: SQL; readonly relevance: SQL };

function searchParts(
  executor: SqlExecutor,
  schema: CollectionSchema,
  type: string,
  alias: string,
  search: SearchOptions,
): SearchParts {
  const declaration = textIndexes(schema).find(
    (item) =>
      item.kind === 'fullText' &&
      item.type === type &&
      item.name === search.index,
  );
  if (!declaration) {
    throw new StoreError(
      `Undeclared full-text index ${search.index}`,
      'invalid-query',
    );
  }
  const table = sql.raw(textIndexTable(schema.name, declaration));
  const query = analyzedQuery(executor, search);
  const a = sql.raw(`"${alias}"`);
  const key =
    schema.versioned === true
      ? sql`${table}."id" = ${a}."id" AND ${table}."revision" = ${a}."revision"`
      : sql`${table}."id" = ${a}."id"`;
  return {
    condition: sql`EXISTS (SELECT 1 FROM ${table} WHERE ${table} MATCH ${query} AND ${key})`,
    // FTS5 bm25 is lower-is-better; ascending order ranks best first.
    relevance: sql`(SELECT bm25(${table}) FROM ${table} WHERE ${table} MATCH ${query} AND ${key})`,
  };
}

// ============================================================================
// Queries
// ============================================================================

type Scope = Pick<
  FindOptions<TypedObjectBase>,
  | 'filter'
  | 'narrowing'
  | 'distinctBy'
  | 'search'
  | 'having'
  | 'lacking'
  | 'includeDeleted'
  | 'sqliteIndexSelection'
>;

/**
 * Resolve a structural access path, not a cost estimate. Model version is an
 * implicit guard; caller predicates and ordering must share one physical path.
 * Keep this aligned with SelectionFits/OrderFits in access.ts.
 */
function declaredReadIndex<T extends TypedObjectBase>(
  schema: CollectionSchema,
  type: string,
  options: FindOptions<T>,
  view: View,
  defaultMode: SqliteIndexSelection,
): string | undefined {
  if ((options.sqliteIndexSelection ?? defaultMode) === 'optimizer')
    return undefined;
  const unsupported = (reason: string): undefined => {
    if (options.sqliteIndexSelection === 'declared')
      throw new StoreError(
        `Declared SQLite access path: ${reason}`,
        'invalid-query',
      );
    return undefined;
  };
  if (options.distinctBy !== undefined)
    return unsupported('representative selection requires optimizer mode');
  if (options.seededOrder !== undefined)
    return unsupported('seeded ordering requires optimizer mode');
  if (
    options.search !== undefined ||
    options.having !== undefined ||
    options.lacking !== undefined
  )
    return unsupported('search and relationships require optimizer mode');
  if (options.orderBy === 'relevance')
    return unsupported('relevance ordering requires optimizer mode');
  if (!schema.dals?.some((dal) => dal.type === type))
    return unsupported(`model ${type} is not declared`);

  const fields = new Set<string>();
  const equalities = new Set<string>(['type']);
  const collect = (filter: DalFilter): boolean => {
    for (const [name, item] of Object.entries(filter)) {
      if (item === undefined) continue;
      if (name === '$or') {
        unsupported('OR requires optimizer mode');
        return false;
      }
      if (name === '$and') {
        for (const child of filter.$and ?? [])
          if (!collect(child)) return false;
        continue;
      }
      if (!('operator' in item)) {
        unsupported(`invalid predicate for ${name}`);
        return false;
      }
      switch (item.operator) {
        case Operators.EQUAL:
          equalities.add(name);
          break;
        case Operators.GREATER_THAN:
        case Operators.GREATER_THAN_OR_EQUAL:
        case Operators.LESS_THAN:
        case Operators.LESS_THAN_OR_EQUAL:
        case Operators.BETWEEN:
          break;
        default:
          unsupported(`operator ${item.operator} requires optimizer mode`);
          return false;
      }
      fields.add(name);
    }
    return true;
  };
  // Refinements test the rows the narrowing filter selects; they neither
  // choose nor disqualify the path.
  const selecting = options.narrowing ?? options.filter;
  if (selecting !== undefined && !collect(selecting)) return undefined;
  fields.delete('type');
  if (equalities.has('version')) fields.delete('version');
  const order =
    options.orderBy === undefined ? [] : normalizeOrderBy(options.orderBy);
  const head = schema.versioned === true && view.kind === 'main';
  let selected: string | undefined;
  let selectedPrefix = -1;
  let selectedWidth = Infinity;
  const consider = (name: string, path: readonly string[]): void => {
    // All scalar predicates must fit one equality prefix plus at most one
    // non-equality field. A field after a range is not an independent seek.
    for (const required of fields) {
      const position = path.indexOf(required);
      if (position < 0) return;
      for (let prefix = 0; prefix < position; prefix++) {
        const field = path[prefix];
        if (field === undefined || !equalities.has(field)) return;
      }
    }
    let position = 0;
    let direction: 'ASC' | 'DESC' | undefined;
    for (const term of order) {
      if (equalities.has(term.field)) continue;
      while (position < path.length) {
        const field = path[position];
        if (field === undefined || !equalities.has(field)) break;
        position++;
      }
      if (path[position] !== term.field) return;
      if (direction !== undefined && direction !== term.direction) return;
      direction = term.direction;
      position++;
    }
    let prefix = 0;
    for (const field of path) {
      if (!equalities.has(field)) break;
      prefix++;
    }
    // Stable structural preference: longest bound prefix, then shortest key,
    // then physical name. Never substitute runtime statistics for the contract.
    if (
      prefix > selectedPrefix ||
      (prefix === selectedPrefix &&
        (path.length < selectedWidth ||
          (path.length === selectedWidth &&
            (selected === undefined || name < selected))))
    ) {
      selected = name;
      selectedPrefix = prefix;
      selectedWidth = path.length;
    }
  };
  for (const index of schema.indexes ?? []) {
    if (
      index.kind !== 'value' ||
      index.physicalFields !== undefined ||
      index.presence !== undefined
    )
      continue;
    if (index.typeFilter !== undefined && index.typeFilter !== type) continue;
    if (
      index.unique &&
      index.uniquenessScope === 'liveRecords' &&
      options.includeDeleted === true
    )
      continue;
    if (
      head &&
      (index.fields.includes('revision') || index.fields.includes('branch'))
    )
      continue;
    const name = index.name ?? `${schema.name}_${index.fields.join('_')}_idx`;
    consider(head ? `${name}_head` : name, index.fields);
  }
  // These base paths are provisioned by this driver, including the implicit
  // primary key. Branch views must never select a current-head-only index.
  const suffix = head ? '_head' : '';
  consider(`${schema.name}_type_version_created_idx${suffix}`, [
    'type',
    'version',
    'created',
  ]);
  // Identity paths narrow an identity predicate, not a model-only listing.
  // Forcing them just to satisfy ordering scans other models in the collection.
  if (fields.has('id')) {
    if (head) consider(`${schema.name}_head_id_idx`, ['id']);
    else if (schema.versioned)
      consider(`${schema.name}_identity_revision_idx`, [
        'id',
        'branch',
        'revision',
      ]);
    else consider(`sqlite_autoindex_${schema.name}_1`, ['id']);
  }
  if (selected === undefined)
    unsupported(
      'selection and ordering have no compatible physical scalar index',
    );
  return selected;
}

function scopeConditions(
  executor: SqlExecutor,
  schema: CollectionSchema,
  type: string,
  scope: Scope,
  view: View,
  literalType = false,
): { conditions: SQL[]; relevance: SQL | undefined } {
  const conditions: SQL[] = [
    literalType
      ? sql`"r"."type" = ${type}`.inlineParams()
      : sql`"r"."type" = ${type}`,
    winner(schema, 'r', view),
  ];
  if (scope.includeDeleted !== true)
    conditions.push(sql`"r"."deleted" IS NULL`);
  if (scope.filter)
    conditions.push(filterExpression(schema, 'r', scope.filter));
  if (scope.distinctBy) {
    const population = scopeConditions(
      executor,
      schema,
      type,
      { filter: scope.distinctBy.within, includeDeleted: scope.includeDeleted },
      view,
      literalType,
    );
    const value = field(schema, 'r', scope.distinctBy.field);
    conditions.push(sql`"r"."id" IN (
      SELECT id FROM (
        SELECT "r"."id" AS id, ROW_NUMBER() OVER (
          PARTITION BY ${value}, CASE WHEN ${value} IS NULL THEN "r"."id" END
          ORDER BY "r"."id"
        ) AS representative_rank
        FROM ${sql.identifier(schema.name)} AS "r"
        WHERE ${sql.join(population.conditions, sql` AND `)}
      ) AS representatives WHERE representative_rank = 1
    )`);
  }
  for (const relationship of scope.having ?? []) {
    conditions.push(
      relationshipCondition(schema, type, 'r', relationship, view),
    );
  }
  for (const relationship of scope.lacking ?? []) {
    conditions.push(
      sql`NOT ${relationshipCondition(schema, type, 'r', relationship, view)}`,
    );
  }
  let relevance: SQL | undefined;
  if (scope.search) {
    const parts = searchParts(executor, schema, type, 'r', scope.search);
    conditions.push(parts.condition);
    relevance = parts.relevance;
  }
  return { conditions, relevance };
}

export function findRows<T extends TypedObjectBase>(
  executor: SqlExecutor,
  schema: CollectionSchema,
  type: string,
  options: FindOptions<T>,
  view: View,
  indexSelection: SqliteIndexSelection = 'optimizer',
): StoredRow[] {
  const index = declaredReadIndex(schema, type, options, view, indexSelection);
  const { conditions, relevance } = scopeConditions(
    executor,
    schema,
    type,
    options,
    view,
    index !== undefined,
  );
  return selectRows(executor, schema, options, conditions, relevance, index);
}

function selectRows<T extends TypedObjectBase>(
  executor: SqlExecutor,
  schema: CollectionSchema,
  options: FindOptions<T>,
  conditions: SQL[],
  relevance: SQL | undefined,
  index?: string,
): StoredRow[] {
  return storedRows(
    executor,
    selectSql(schema, options, conditions, relevance, ROW_COLUMNS, index),
  );
}

function selectSql<T extends TypedObjectBase>(
  schema: CollectionSchema,
  options: FindOptions<T>,
  conditions: SQL[],
  relevance: SQL | undefined,
  columns: SQL,
  index?: string,
): SQL {
  const indexedBy =
    index === undefined ? sql`` : sql` INDEXED BY ${sql.identifier(index)}`;
  let statement = sql`SELECT ${columns} FROM ${sql.identifier(schema.name)} AS "r"${indexedBy} WHERE ${sql.join(conditions, sql` AND `)}`;
  if (options.seededOrder !== undefined) {
    if (options.orderBy !== undefined) {
      throw new StoreError(
        'Choose seeded ordering or field ordering, not both',
        'invalid-query',
      );
    }
    statement = sql`${statement} ORDER BY ${seededOrderSql('sqlite', options.seededOrder.seed, sql`"r"."id"`)}, "r"."id"`;
  } else if (options.orderBy === 'relevance') {
    if (relevance === undefined) {
      throw new StoreError(
        "'relevance' ordering requires a full-text search",
        'invalid-query',
      );
    }
    statement = sql`${statement} ORDER BY ${relevance} ASC, "r"."id" ASC`;
  } else if (options.orderBy !== undefined) {
    const terms = normalizeOrderBy(options.orderBy).map(
      (term) =>
        sql`${field(schema, 'r', term.field)} ${term.direction === 'ASC' ? sql`ASC` : sql`DESC`}`,
    );
    statement = sql`${statement} ORDER BY ${sql.join(terms, sql`, `)}`;
  }
  const limit = normalizeReadLimit(options.limit);
  if (limit !== Infinity) {
    statement = sql`${statement} LIMIT ${limit}`;
    if (options.offset) statement = sql`${statement} OFFSET ${options.offset}`;
  } else if (options.offset) {
    statement = sql`${statement} LIMIT -1 OFFSET ${options.offset}`;
  }
  return statement;
}

function aggregateValue(value: unknown, jsonType: string | null): unknown {
  switch (jsonType) {
    case 'true':
      return true;
    case 'false':
      return false;
    case null:
    case 'null':
      return null;
    default:
      return value;
  }
}

/**
 * Database-native aggregates over the winners matching the scope. Absent or
 * JSON-null fields form one `null` group; array fields aggregate distinct
 * elements per record; empty arrays contribute nothing.
 */
export function aggregateRows(
  executor: SqlExecutor,
  schema: CollectionSchema,
  type: string,
  scope: Scope,
  aggregate: AggregateOperation,
  view: View,
  indexSelection: SqliteIndexSelection = 'optimizer',
): AggregateResult {
  const ordered =
    aggregate.operation === 'range' || aggregate.operation === 'sum';
  if (
    aggregate.operation !== 'count' &&
    !ordered &&
    scope.sqliteIndexSelection === 'declared'
  )
    throw new StoreError(
      'Declared SQLite access paths support only count, range and sum aggregates',
      'invalid-query',
    );
  if (ordered) scalarPathSegments(aggregate.field);
  const isArray =
    aggregate.operation !== 'count' &&
    (schema.dals ?? []).some(
      (dal) =>
        dal.type === type &&
        Object.values(dal.indexes ?? {}).some(
          (index) =>
            index.kind === 'array' && index.fields.includes(aggregate.field),
        ),
    );
  if (ordered && isArray && scope.sqliteIndexSelection === 'declared')
    throw new StoreError(
      'Declared SQLite access paths range only scalar fields',
      'invalid-query',
    );
  // Range and sum walk the index that serves ordering by the field after the
  // scope's equalities: the same path an ordered read of that field takes.
  const index =
    aggregate.operation === 'count'
      ? declaredReadIndex(schema, type, scope, view, indexSelection)
      : ordered && !isArray
        ? declaredReadIndex<TypedObjectBase & Record<string, unknown>>(
            schema,
            type,
            {
              ...scope,
              orderBy: [{ field: aggregate.field, direction: 'ASC' }],
            },
            view,
            indexSelection,
          )
        : undefined;
  const { conditions } = scopeConditions(
    executor,
    schema,
    type,
    scope,
    view,
    index !== undefined,
  );
  const indexedBy =
    index === undefined ? sql`` : sql` INDEXED BY ${sql.identifier(index)}`;
  const from = sql`FROM ${sql.identifier(schema.name)} AS "r"${indexedBy} WHERE ${sql.join(conditions, sql` AND `)}`;
  if (aggregate.operation === 'count') {
    const rows = executor.all<{ value: number }>(
      sql`SELECT COUNT(*) AS "value" ${from}`,
    );
    return { operation: 'count', value: Number(rows[0]?.value ?? 0) };
  }
  if (index !== undefined && ordered) {
    // The indexed expression itself, so SQLite reads it from the pinned index.
    const value = field(schema, 'r', aggregate.field);
    const numeric = sql`typeof(${value}) IN ('integer', 'real')`;
    if (aggregate.operation === 'sum') {
      const rows = executor.all<{ value: number | null }>(
        sql`SELECT SUM(CASE WHEN ${numeric} THEN ${value} END) AS "value" ${from}`,
      );
      return { operation: 'sum', value: Number(rows[0]?.value ?? 0) };
    }
    // One seek from each end; MIN and MAX together would walk the range.
    const end = (direction: SQL) =>
      executor.all<{ value: number }>(
        sql`SELECT ${value} AS "value" ${from} AND ${value} IS NOT NULL AND ${numeric} ORDER BY ${value} ${direction} LIMIT 1`,
      )[0]?.value;
    const min = end(sql`ASC`);
    const max = min === undefined ? undefined : end(sql`DESC`);
    return {
      operation: 'range',
      value:
        min === undefined || max === undefined
          ? null
          : { min: Number(min), max: Number(max) },
    };
  }
  scalarPathSegments(aggregate.field);
  const path = `$.${aggregate.field}`;
  const base = Object.hasOwn(BASE_FIELDS, aggregate.field);
  // Normalize absent/null and integer/real before SQL grouping. A record
  // contributes each distinct array element once, including numeric 1/1.0.
  const jsonType = sql`json_type("r"."data", ${path})`;
  const valueType = sql`CASE WHEN ${jsonType} IN ('integer', 'real') THEN 'number' ELSE COALESCE(${jsonType}, 'null') END`;
  const occurrences =
    aggregate.operation === 'groupCount' &&
    aggregate.arrayMode === 'occurrences';
  const source = isArray
    ? sql`(SELECT ${occurrences ? sql`` : sql`DISTINCT`} "r"."id" AS "record", "e"."value" AS "value",
             CASE WHEN "e"."type" IN ('integer', 'real') THEN 'number' ELSE "e"."type" END AS "json_type"
           FROM ${sql.identifier(schema.name)} AS "r", json_each("r"."data", ${path}) AS "e"
           WHERE ${sql.join(conditions, sql` AND `)} AND ${jsonType} = 'array'
           UNION ALL
           SELECT "r"."id", NULL, 'null' ${from} AND COALESCE(${jsonType}, 'null') = 'null')`
    : base
      ? sql`(SELECT "r"."id" AS "record", ${field(schema, 'r', aggregate.field)} AS "value",
               ${aggregate.field === 'version' ? sql`'number'` : sql`'text'`} AS "json_type" ${from})`
      : sql`(SELECT "r"."id" AS "record", json_extract("r"."data", ${path}) AS "value",
               ${valueType} AS "json_type" ${from})`;
  switch (aggregate.operation) {
    case 'distinct': {
      const rows = executor.all<{ value: unknown; json_type: string | null }>(
        sql`SELECT DISTINCT "value", "json_type" FROM ${source} AS "v" ORDER BY "value"`,
      );
      return {
        operation: 'distinct',
        value: rows.map((row) => aggregateValue(row.value, row.json_type)),
      };
    }
    case 'groupCount': {
      const rows = executor.all<{
        value: unknown;
        json_type: string | null;
        count: number;
      }>(
        sql`SELECT "value", "json_type", ${occurrences ? sql`COUNT(*)` : sql`COUNT(DISTINCT "record")`} AS "count" FROM ${source} AS "v" GROUP BY "value", "json_type" ORDER BY "value"`,
      );
      return {
        operation: 'groupCount',
        value: rows.map((row) => ({
          value: aggregateValue(row.value, row.json_type),
          count: row.count,
        })),
      };
    }
    case 'quartiles': {
      const rows = executor.all<{
        min: number | null;
        lower_quartile: number | null;
        median: number | null;
        upper_quartile: number | null;
        max: number | null;
      }>(sql`
        WITH ranked_values AS (
          SELECT "value", ROW_NUMBER() OVER (ORDER BY "value") AS "rank",
            COUNT(*) OVER () AS "count"
          FROM ${source} AS "v" WHERE "json_type" = 'number'
        )
        SELECT MIN("value") AS min, MAX("value") AS max,
          MAX(CASE WHEN "rank" = ROUND(("count" - 1) * 0.25) + 1 THEN "value" END) AS lower_quartile,
          MAX(CASE WHEN "rank" = ROUND(("count" - 1) * 0.5) + 1 THEN "value" END) AS median,
          MAX(CASE WHEN "rank" = ROUND(("count" - 1) * 0.75) + 1 THEN "value" END) AS upper_quartile
        FROM ranked_values
      `);
      const row = rows[0];
      return {
        operation: 'quartiles',
        value:
          row === undefined || row.min === null
            ? null
            : {
                min: Number(row.min),
                lowerQuartile: Number(row.lower_quartile),
                median: Number(row.median),
                upperQuartile: Number(row.upper_quartile),
                max: Number(row.max),
              },
      };
    }
    case 'sum': {
      const rows = executor.all<{ value: number | null }>(
        sql`SELECT SUM("value") AS "value" FROM ${source} AS "v" WHERE "json_type" = 'number'`,
      );
      return { operation: 'sum', value: Number(rows[0]?.value ?? 0) };
    }
    case 'range': {
      const rows = executor.all<{ min: number | null; max: number | null }>(
        sql`SELECT MIN("value") AS "min", MAX("value") AS "max" FROM ${source} AS "v" WHERE "json_type" = 'number'`,
      );
      const row = rows[0];
      return {
        operation: 'range',
        value:
          row === undefined || row.min === null || row.max === null
            ? null
            : { min: Number(row.min), max: Number(row.max) },
      };
    }
  }
}

export function distinctPartitionValues(
  executor: SqlExecutor,
  schema: CollectionSchema,
  partition: string,
  types: readonly string[] | undefined,
  view: View,
): string[] {
  if (
    !(schema.dals ?? []).some((dal) =>
      dal.partitions?.some((mapping) => mapping.name === partition),
    )
  ) {
    throw new StoreError(`Undeclared partition ${partition}`, 'invalid-query');
  }
  // Declared partitions read the key from their index; legacy ones from the stored column.
  const index = partitionIndexFor(schema, partition);
  if (index !== undefined && partitionKeySlots(index) === 1) {
    const key = sql.raw(`(${sqlitePartitionKey(index, 0)})`);
    const head = schema.versioned === true && view.kind === 'main';
    return executor
      .all<{ value: string }>(
        sql`SELECT DISTINCT ${key} AS "value" FROM ${sql.identifier(schema.name)} AS "r" INDEXED BY ${sql.identifier(head ? `${index.name}_head` : index.name)}
          WHERE ${sql.join(
            [
              sql.raw(`"r"."type" IN (${partitionMembersSql(index)})`),
              winner(schema, 'r', view),
              sql`"r"."deleted" IS NULL`,
              sql`${key} IS NOT NULL`,
              ...(types === undefined
                ? []
                : [
                    types.length === 0
                      ? sql`false`
                      : sql`"r"."type" IN (SELECT value FROM json_each(${JSON.stringify(types)}))`,
                  ]),
            ],
            sql` AND `,
          )} ORDER BY 1`,
      )
      .map((row) => String(row.value));
  }
  const column = sql`"r".${sql.identifier(`part_${identifier(partition, 'partition').slice(1, -1)}`)}`;
  const conditions = [
    winner(schema, 'r', view),
    sql`"r"."deleted" IS NULL`,
    sql`${column} IS NOT NULL`,
    ...(types === undefined
      ? []
      : [
          types.length === 0
            ? sql`false`
            : sql`"r"."type" IN (SELECT value FROM json_each(${JSON.stringify(types)}))`,
        ]),
  ];
  return executor
    .all<{ value: string }>(
      sql`SELECT DISTINCT ${column} AS "value" FROM ${sql.identifier(schema.name)} AS "r" WHERE ${sql.join(conditions, sql` AND `)} ORDER BY 1`,
    )
    .map((row) => String(row.value));
}

// ============================================================================
// Reads by identity
// ============================================================================

/** The logical winner for `id`, including tombstones; purged winners are absent. */
export function readWinner(
  executor: SqlExecutor,
  schema: CollectionSchema,
  id: string,
  view: View,
  /** `payload: false` reads every column but `data`, which comes back `{}`. */
  options: { payload?: boolean } = {},
): StoredRow | undefined {
  const columns = options.payload === false ? IDENTITY_COLUMNS : ROW_COLUMNS;
  const statement =
    schema.versioned === true
      ? view.kind === 'main'
        ? sql`SELECT ${columns}, "r"."purged" AS "purged" FROM ${sql.identifier(schema.name)} AS "r"
              WHERE "r"."id" = ${id} AND "r"."branch" IS NULL ORDER BY "r"."revision" DESC LIMIT 1`
        : sql`SELECT ${columns}, "r"."purged" AS "purged" FROM ${sql.identifier(schema.name)} AS "r"
              WHERE "r"."id" = ${id} AND ("r"."branch" = ${view.branch} OR ("r"."branch" IS NULL AND "r"."revision" <= ${view.pinned}))
              ORDER BY "r"."revision" DESC LIMIT 1`
      : sql`SELECT ${columns}, 0 AS "purged" FROM ${sql.identifier(schema.name)} AS "r" WHERE "r"."id" = ${id}`;
  const rows = executor.all<unknown>(statement);
  const row = rows[0];
  if (row === undefined) return undefined;
  const validated = validateWinnerRow(row);
  if (!validated.success) {
    throw new Error('Durable SQLite returned an invalid persisted winner', {
      cause: validated.errors,
    });
  }
  return validated.data.purged === 1 ? undefined : validated.data;
}

/**
 * A nonversioned row's identity and CAS, without its payload. Removal reads
 * only this, so deleting a row costs the same read budget whatever its size.
 */
function readCurrentIdentity(
  executor: SqlExecutor,
  schema: CollectionSchema,
  id: string,
): StoredRowIdentity | undefined {
  const rows = validateStoredRowIdentities(
    executor.all<unknown>(
      sql`SELECT "r"."id", "r"."created", "r"."cas" FROM ${sql.identifier(schema.name)} AS "r" WHERE "r"."id" = ${id}`,
    ),
  );
  if (!rows.success) {
    throw new Error('Durable SQLite returned an invalid persisted identity', {
      cause: rows.errors,
    });
  }
  return rows.data[0];
}

export function readVisible(
  executor: SqlExecutor,
  schema: CollectionSchema,
  id: string,
  options: PointReadOptions,
  view: View,
): StoredRow | undefined {
  if (options.scope !== undefined) {
    const conditions = [
      sql`"r"."id" = ${id}`,
      winner(schema, 'r', view),
      sql`"r"."type" = ${options.scope.type}`,
      filterExpression(schema, 'r', options.scope.filter),
      ...(options.includeDeleted === true ? [] : [sql`"r"."deleted" IS NULL`]),
    ];
    return storedRows(
      executor,
      sql`SELECT ${ROW_COLUMNS} FROM ${sql.identifier(schema.name)} AS "r" WHERE ${sql.join(conditions, sql` AND `)} LIMIT 1`,
    )[0];
  }
  const row = readWinner(executor, schema, id, view);
  return row && (options.includeDeleted === true || row.deleted === null)
    ? row
    : undefined;
}

// ============================================================================
// Writes
// ============================================================================

/**
 * Current-row writes for nonversioned collections: CAS tokens come from a
 * per-identity floor that survives deletion so tokens are never reused.
 */
export class CurrentRowWriter {
  constructor(
    private readonly executor: SqlExecutor,
    private readonly hooks: StoreHooks,
  ) {}

  nextCas(
    collection: string,
    id: string,
    created: string,
    current?: StoredRow,
  ): { cas: number; created: string } {
    if (current) return { cas: current.cas + 1, created: current.created };
    const [floor] = this.executor.all<{ cas: number; created: string | null }>(
      sql`SELECT "cas", "created" FROM ${sql.raw(`"${CAS_ALLOCATOR_TABLE}"`)} WHERE "collection" = ${collection} AND "id" = ${id}`,
    );
    return { cas: (floor?.cas ?? 0) + 1, created: floor?.created ?? created };
  }

  recordFloor(
    collection: string,
    row: Pick<StoredRow, 'id' | 'cas' | 'created'>,
  ): void {
    this.executor.run(
      sql`INSERT INTO ${sql.raw(`"${CAS_ALLOCATOR_TABLE}"`)} ("collection", "id", "cas", "created")
          VALUES (${collection}, ${row.id}, ${row.cas}, ${row.created})
          ON CONFLICT("collection", "id") DO UPDATE SET "cas" = MAX("cas", excluded."cas"), "created" = COALESCE("created", excluded."created")`,
    );
  }

  write(
    schema: CollectionSchema,
    row: StoredRow,
    current: StoredRow | undefined,
  ): void {
    if (current === undefined) {
      this.executor.run(
        sql`INSERT INTO ${sql.identifier(schema.name)} ("id", "type", "version", "created", "modified", "deleted", "data", "cas")
            VALUES (${row.id}, ${row.type}, ${row.version}, ${row.created}, ${row.modified}, ${row.deleted}, ${row.data}, ${row.cas})`,
      );
    } else {
      this.executor.run(
        sql`UPDATE ${sql.identifier(schema.name)} SET "type" = ${row.type}, "version" = ${row.version}, "created" = ${row.created},
            "modified" = ${row.modified}, "deleted" = ${row.deleted}, "data" = ${row.data}, "cas" = ${row.cas}
            WHERE "id" = ${row.id} AND "cas" = ${current.cas}`,
      );
    }
    this.hooks.syncCurrentTextIndexes(schema, row);
  }

  purge(schema: CollectionSchema, current: StoredRowIdentity): void {
    this.executor.run(
      sql`DELETE FROM ${sql.identifier(schema.name)} WHERE "id" = ${current.id}`,
    );
    this.recordFloor(schema.name, current);
    this.hooks.purgeCurrentTextIndexes(schema, current.id);
  }
}

/** Monotonic revision allocator shared by every versioned collection. */
export function nextRevision(executor: SqlExecutor): number {
  const rows = executor.all<{ revision: number }>(
    sql`UPDATE ${sql.raw(`"${REVISION_TABLE}"`)} SET "revision" = "revision" + 1 WHERE "id" = 1 RETURNING "revision"`,
  );
  const revision = rows[0]?.revision;
  if (revision === undefined)
    throw new Error('Versioned revision allocator is not initialized');
  return Number(revision);
}

export function currentRevision(executor: SqlExecutor): number {
  return Number(
    executor.all<{ revision: number }>(
      sql`SELECT "revision" FROM ${sql.raw(`"${REVISION_TABLE}"`)} WHERE "id" = 1`,
    )[0]?.revision ?? 0,
  );
}

/**
 * Append one version in `view`. Revisions order visibility; per-identity CAS
 * floors preserve migrated tokens and prevent reuse across branches or purges.
 */
export function appendVersion(
  executor: SqlExecutor,
  schema: CollectionSchema,
  row: StoredRow,
  view: View,
  purged: boolean,
  syncTextIndexes: StoreHooks['syncVersionTextIndexes'],
): StoredRow {
  const revision = nextRevision(executor);
  const branch = view.kind === 'branch' ? view.branch : null;
  const [allocated] = executor.all<Pick<StoredRow, 'cas' | 'created'>>(
    sql`INSERT INTO ${sql.raw(`"${CAS_ALLOCATOR_TABLE}"`)} ("collection", "id", "cas", "created")
        VALUES (${schema.name}, ${row.id}, ${row.cas + 1}, ${row.created})
        ON CONFLICT("collection", "id") DO UPDATE
        SET "cas" = MAX("cas", ${row.cas}) + 1,
            "created" = COALESCE("created", excluded."created")
        RETURNING "cas", "created"`,
  );
  if (allocated === undefined)
    throw new Error('Versioned CAS allocator returned no row');
  const written = { ...row, ...allocated, data: purged ? '{}' : row.data };
  if (view.kind === 'main') {
    executor.run(
      sql`UPDATE ${sql.identifier(schema.name)} SET "is_head" = 0 WHERE "id" = ${written.id} AND "is_head" = 1`,
    );
  }
  executor.run(
    sql`INSERT INTO ${sql.identifier(schema.name)} ("id", "revision", "branch", "purged", "is_head", "type", "version", "created", "modified", "deleted", "data", "cas")
        VALUES (${written.id}, ${revision}, ${branch}, ${purged ? 1 : 0}, ${view.kind === 'main' ? 1 : 0}, ${written.type}, ${written.version}, ${written.created}, ${written.modified}, ${written.deleted}, ${written.data}, ${written.cas})`,
  );
  if (!purged) syncTextIndexes(schema, written, revision);
  return written;
}

/**
 * Declared unique value indexes of `row.type`, checked against the logical
 * winners of other identities in `view`. Nonversioned tables rely on their
 * physical unique indexes instead.
 */
export function assertLogicalUniqueness(
  executor: SqlExecutor,
  schema: CollectionSchema,
  row: StoredRow,
  view: View,
): void {
  if (schema.versioned !== true) return;
  for (const index of schema.indexes ?? []) {
    if (
      index.unique !== true ||
      (index.typeFilter !== undefined && index.typeFilter !== row.type)
    )
      continue;
    if (index.uniquenessScope === 'liveRecords' && row.deleted !== null)
      continue;
    const values = index.fields.map((name) =>
      name === 'id' ||
      name === 'type' ||
      name === 'version' ||
      name === 'created' ||
      name === 'modified' ||
      name === 'deleted'
        ? sql`${row[name]}`
        : sql`json_extract(${row.data}, ${`$.${scalarPathSegments(name).join('.')}`})`,
    );
    const conditions = [
      ...(index.typeFilter === undefined
        ? []
        : [sql`"r"."type" = ${row.type}`]),
      sql`"r"."id" != ${row.id}`,
      winner(schema, 'r', view),
      ...(index.uniquenessScope === 'liveRecords'
        ? [sql`"r"."deleted" IS NULL`]
        : []),
      ...index.fields.map(
        (name, position) =>
          sql`${field(schema, 'r', name)} = ${values[position]}`,
      ),
    ];
    const conflict = executor.all<{ id: string }>(
      sql`SELECT "r"."id" AS "id" FROM ${sql.identifier(schema.name)} AS "r" WHERE ${sql.join(conditions, sql` AND `)} LIMIT 1`,
    );
    if (conflict.length > 0) {
      throw new StoreError(
        `UNIQUE constraint failed: ${schema.name}.${index.name ?? index.fields.join('_')}`,
        '23505',
      );
    }
  }
}

// ============================================================================
// Store
// ============================================================================

export type StoreHooks = {
  readonly syncCurrentTextIndexes: (
    schema: CollectionSchema,
    row: StoredRow,
  ) => void;
  readonly purgeCurrentTextIndexes: (
    schema: CollectionSchema,
    id: string,
  ) => void;
  readonly syncVersionTextIndexes: (
    schema: CollectionSchema,
    row: StoredRow,
    revision: number,
  ) => void;
};

/**
 * Synchronous data operations for one view. Callers own atomicity (a
 * `transactionSync` or an admitted platform transaction) and error mapping.
 */
/** A runtime model: its fields are known only as declared names. */
type SelectedRecord = TypedObjectBase & Record<string, unknown>;

/**
 * The ids of the first `limit` rows the conditions select, in order. The id
 * is the final tie-break unless the order names it, so repeated evaluation
 * selects the same rows.
 */
function selectedIds(
  schema: CollectionSchema,
  filter: DalFilter,
  conditions: SQL[],
  selection: BulkSelection,
): SQL {
  const stated = normalizeOrderBy(selection.orderBy);
  // The caller's own id term stands, direction and position included.
  const orderBy = stated.some((term) => term.field === 'id')
    ? stated
    : [...stated, { field: 'id', direction: 'ASC' as const }];
  return selectSql<SelectedRecord>(
    schema,
    { filter, orderBy, limit: selection.limit },
    conditions,
    undefined,
    sql`"r"."id"`,
  );
}

export class SqliteStore {
  private readonly current: CurrentRowWriter;

  constructor(
    private readonly executor: SqlExecutor,
    private readonly schemas: ReadonlyMap<string, CollectionSchema>,
    readonly view: View,
    private readonly hooks: StoreHooks,
    private readonly indexSelection: SqliteIndexSelection = 'optimizer',
  ) {
    this.current = new CurrentRowWriter(executor, hooks);
  }

  schema(collection: string): CollectionSchema {
    identifier(collection, 'collection');
    const schema = this.schemas.get(collection);
    if (schema === undefined)
      throw new Error(`Collection ${collection} is not ensured`);
    if (this.view.kind === 'branch' && schema.versioned !== true) {
      throw new StoreError(
        `Collection ${collection} is not versioned and cannot be read or written through a branch view`,
        'invalid-query',
      );
    }
    return schema;
  }

  get(
    collection: string,
    id: string,
    options: PointReadOptions,
  ): StoredRow | undefined {
    return readVisible(
      this.executor,
      this.schema(collection),
      id,
      options,
      this.view,
    );
  }

  /**
   * One partition value across its member types: a pinned seek on the
   * partition's `(key, created, id)` index (its head copy on main), walked in
   * order and stopped at the limit. The index's full member list stays in the
   * predicate so SQLite can prove the partial index applies.
   */
  findPartition(
    collection: string,
    partition: string,
    key: readonly string[],
    options: PartitionReadOptions,
  ): StoredRow[] {
    const schema = this.schema(collection);
    const index = partitionIndexFor(schema, partition);
    if (index === undefined)
      throw new StoreError(
        `Partition ${partition} has no partition index on ${collection}`,
        'invalid-query',
      );
    if (key.length !== partitionKeySlots(index))
      throw new StoreError(
        `Partition ${partition} key requires ${partitionKeySlots(index)} values`,
        'invalid-query',
      );
    const direction = options.direction === 'DESC' ? 'DESC' : 'ASC';
    const conditions: SQL[] = [
      sql.raw(`"r"."type" IN (${partitionMembersSql(index)})`),
      winner(schema, 'r', this.view),
    ];
    if (options.includeDeleted !== true)
      conditions.push(sql`"r"."deleted" IS NULL`);
    for (const [slot, value] of key.entries())
      conditions.push(
        sql`${sql.raw(`(${sqlitePartitionKey(index, slot)})`)} = ${value}`,
      );
    if (options.types !== undefined)
      conditions.push(
        options.types.length === 0
          ? sql`false`
          : sql`"r"."type" IN (${sql.join(
              options.types.map((type) => sql`${type}`),
              sql`, `,
            )})`,
      );
    if (options.after !== undefined)
      conditions.push(
        direction === 'DESC'
          ? sql`("r"."created", "r"."id") < (${options.after.created}, ${options.after.id})`
          : sql`("r"."created", "r"."id") > (${options.after.created}, ${options.after.id})`,
      );
    const head = schema.versioned === true && this.view.kind === 'main';
    return selectRows(
      this.executor,
      schema,
      {
        orderBy: [
          { field: 'created', direction },
          { field: 'id', direction },
        ],
        limit: options.limit ?? Infinity,
      },
      conditions,
      undefined,
      head ? `${index.name}_head` : index.name,
    );
  }

  find<T extends TypedObjectBase>(
    collection: string,
    type: string,
    options: FindOptions<T>,
  ): StoredRow[] {
    return findRows(
      this.executor,
      this.schema(collection),
      type,
      options,
      this.view,
      this.indexSelection,
    );
  }

  select<T extends TypedObjectBase, K extends keyof T & string>(
    collection: string,
    type: string,
    fields: readonly K[],
    options: FindOptions<T>,
  ): Pick<T, K>[] {
    if (fields.length === 0)
      throw new StoreError('Select requires fields', 'invalid-query');
    const schema = this.schema(collection);
    const index = declaredReadIndex(
      schema,
      type,
      options,
      this.view,
      this.indexSelection,
    );
    const { conditions, relevance } = scopeConditions(
      this.executor,
      schema,
      type,
      options,
      this.view,
      index !== undefined,
    );
    const columns = fields.map((key, index) => {
      const value = Object.hasOwn(BASE_FIELDS, key)
        ? key === 'deleted'
          ? sql`CASE WHEN "r"."deleted" IS NULL THEN NULL ELSE json_quote("r"."deleted") END`
          : sql`json_quote(${sql.identifier('r')}.${sql.identifier(key)})`
        : sql`"r"."data" -> ${`$.${JSON.stringify(key)}`}`;
      return sql`${value} AS ${sql.identifier(`f${index}`)}`;
    });
    return this.executor
      .all<Record<string, unknown>>(
        selectSql(
          schema,
          options,
          conditions,
          relevance,
          sql.join(columns, sql`, `),
          index,
        ),
      )
      .map((row) => decodeProjection<T, K>(row, fields));
  }

  aggregate(
    collection: string,
    type: string,
    scope: Scope,
    aggregate: AggregateOperation,
  ): AggregateResult {
    return aggregateRows(
      this.executor,
      this.schema(collection),
      type,
      scope,
      aggregate,
      this.view,
      this.indexSelection,
    );
  }

  findByPartition<T extends TypedObjectBase>(
    collection: string,
    partition: string,
    value: string,
    types: readonly string[] | undefined,
    options: FindOptions<T>,
  ): StoredRow[] {
    if (options.sqliteIndexSelection === 'declared')
      throw new StoreError(
        'Partition reads require optimizer mode',
        'invalid-query',
      );
    const schema = this.schema(collection);
    const participants = (schema.dals ?? []).flatMap((dal) => {
      const mapping =
        dal.partitionMappings?.[partition] ??
        dal.partitions
          ?.filter((item) => item.name === partition)
          .map((item) => item.valueField);
      return mapping && mapping.length > 0 ? [{ dal, mapping }] : [];
    });
    if (participants.length === 0)
      throw new StoreError(
        `Undeclared partition ${partition}`,
        'invalid-query',
      );
    const alternatives: SQL[] = [];
    const ranks: SQL[] = [];
    for (const { dal, mapping } of participants) {
      if (types && types.length > 0 && !types.includes(dal.type)) continue;
      if (mapping.length !== 1 || mapping[0] === undefined) {
        throw new StoreError(
          `Partition ${partition} requires a tuple key`,
          'invalid-query',
        );
      }
      const { conditions, relevance } = scopeConditions(
        this.executor,
        schema,
        dal.type,
        options,
        this.view,
      );
      conditions.push(sql`${field(schema, 'r', mapping[0])} = ${value}`);
      alternatives.push(sql`(${sql.join(conditions, sql` AND `)})`);
      if (relevance)
        ranks.push(sql`WHEN "r"."type" = ${dal.type} THEN ${relevance}`);
    }
    if (alternatives.length === 0) return [];
    return selectRows(
      this.executor,
      schema,
      options,
      [sql`(${sql.join(alternatives, sql` OR `)})`],
      ranks.length === 0 ? undefined : sql`CASE ${sql.join(ranks, sql` `)} END`,
    );
  }

  count(collection: string, type: string, filter: DalFilter): number {
    const result = this.aggregate(
      collection,
      type,
      { filter },
      { operation: 'count' },
    );
    return result.operation === 'count' ? result.value : 0;
  }

  distinctPartitionValues(
    collection: string,
    partition: string,
    types: readonly string[] | undefined,
  ): string[] {
    return distinctPartitionValues(
      this.executor,
      this.schema(collection),
      partition,
      types,
      this.view,
    );
  }

  private write(
    schema: CollectionSchema,
    value: TypedObjectBase,
    current: StoredRow | undefined,
  ): StoredRow {
    if (schema.versioned === true) {
      const row = encodeRow(
        { ...value, created: current?.created ?? value.created },
        current?.cas ?? 0,
      );
      assertLogicalUniqueness(this.executor, schema, row, this.view);
      return appendVersion(
        this.executor,
        schema,
        row,
        this.view,
        false,
        this.hooks.syncVersionTextIndexes,
      );
    }
    const allocated = this.current.nextCas(
      schema.name,
      value.id,
      value.created,
      current,
    );
    const row = encodeRow(
      { ...value, created: allocated.created },
      allocated.cas,
    );
    this.current.write(schema, row, current);
    return row;
  }

  insert(collection: string, value: TypedObjectBase): MutationResult {
    const schema = this.schema(collection);
    if (readWinner(this.executor, schema, value.id, this.view) !== undefined) {
      throw new StoreError(
        `UNIQUE constraint failed: ${collection}.id`,
        '23505',
      );
    }
    return { cas: casOf(this.write(schema, value, undefined)) };
  }

  upsert(
    collection: string,
    value: TypedObjectBase,
    options: UpsertOptions,
  ): MutationResult {
    const schema = this.schema(collection);
    const current = readWinner(this.executor, schema, value.id, this.view);
    // A tombstone keeps its identity occupied: writes never resurrect it.
    if (current?.deleted !== null && current !== undefined) {
      throw new StoreError(
        `UNIQUE constraint failed: ${collection}.id`,
        '23505',
      );
    }
    if (current !== undefined && !casMatches(current, options.cas)) {
      throw new StoreError(`CAS mismatch for ${collection}/${value.id}`, 'cas');
    }
    return { cas: casOf(this.write(schema, value, current)) };
  }

  replace(
    collection: string,
    cas: Cas | undefined,
    value: TypedObjectBase,
    options?: ReplaceOptions,
  ): MutationResult {
    const schema = this.schema(collection);
    const current = readWinner(this.executor, schema, value.id, this.view);
    if (
      !current ||
      (current.deleted !== null && options?.includeDeleted !== true) ||
      !casMatches(current, cas)
    ) {
      throw new StoreError(`CAS mismatch for ${collection}/${value.id}`, 'cas');
    }
    return { cas: casOf(this.write(schema, value, current)) };
  }

  softRemove(
    collection: string,
    type: string,
    id: string,
    cas: Cas | undefined,
    timestamp?: TypedObjectBase['modified'],
  ): RemoveResult {
    const schema = this.schema(collection);
    const current = readWinner(this.executor, schema, id, this.view);
    if (!current) {
      if (cas)
        throw new StoreError(`CAS mismatch for ${collection}/${id}`, 'cas');
      return { removed: false, cas: { value: '0' } };
    }
    if (current.type !== type)
      throw new StoreError(
        `Type mismatch for ${collection}/${id}`,
        'invalid-query',
      );
    if (current.deleted !== null) {
      if (cas)
        throw new StoreError(`CAS mismatch for ${collection}/${id}`, 'cas');
      return { removed: false, cas: casOf(current) };
    }
    if (!casMatches(current, cas))
      throw new StoreError(`CAS mismatch for ${collection}/${id}`, 'cas');
    const modified = timestamp ?? new Date().toISOString();
    const written = this.write(
      schema,
      { ...decodeRow(current), deleted: modified, modified },
      current,
    );
    return { removed: true, cas: casOf(written) };
  }

  restore(
    collection: string,
    type: string,
    id: string,
    cas: Cas | undefined,
    modified?: TypedObjectBase['modified'],
  ): MutationResult {
    const schema = this.schema(collection);
    const current = readWinner(this.executor, schema, id, this.view);
    if (
      !current ||
      current.type !== type ||
      current.deleted === null ||
      !casMatches(current, cas)
    ) {
      throw new StoreError(`CAS mismatch for ${collection}/${id}`, 'cas');
    }
    const { deleted: _deleted, ...restored } =
      decodeRow<TypedObjectBase>(current);
    return {
      cas: casOf(
        this.write(
          schema,
          { ...restored, modified: modified ?? new Date().toISOString() },
          current,
        ),
      ),
    };
  }

  /** Maintenance purge: the identity becomes absent in this view. */
  remove(collection: string, id: string, cas: Cas | undefined): RemoveResult {
    const schema = this.schema(collection);
    if (schema.versioned !== true) {
      const current = readCurrentIdentity(this.executor, schema, id);
      if (!current) {
        if (cas)
          throw new StoreError(`CAS mismatch for ${collection}/${id}`, 'cas');
        return { removed: false, cas: { value: '0' } };
      }
      if (!casMatches(current, cas))
        throw new StoreError(`CAS mismatch for ${collection}/${id}`, 'cas');
      this.current.purge(schema, current);
      return { removed: true, cas: casOf(current) };
    }
    // The tombstone carries no payload, so the winner is read without one.
    const current = readWinner(this.executor, schema, id, this.view, {
      payload: false,
    });
    if (!current) {
      if (cas)
        throw new StoreError(`CAS mismatch for ${collection}/${id}`, 'cas');
      return { removed: false, cas: { value: '0' } };
    }
    if (!casMatches(current, cas))
      throw new StoreError(`CAS mismatch for ${collection}/${id}`, 'cas');
    const written = appendVersion(
      this.executor,
      schema,
      current,
      this.view,
      true,
      this.hooks.syncVersionTextIndexes,
    );
    return { removed: true, cas: casOf(written) };
  }

  bulkUpdate<T extends TypedObjectBase>(
    collection: string,
    type: string,
    filter: DalFilter,
    updates: BulkUpdate<T>,
    selection?: BulkSelection,
  ): number {
    if (Object.keys(filter).length === 0) return 0;
    const changes = Object.entries(updates).filter(
      ([key, value]) =>
        key !== 'id' &&
        key !== 'created' &&
        (!Object.hasOwn(BASE_FIELDS, key) || value !== undefined),
    );
    if (changes.length === 0) return 0;
    const schema = this.schema(collection);
    if (schema.versioned !== true && textIndexes(schema).length === 0) {
      const { conditions } = scopeConditions(
        this.executor,
        schema,
        type,
        { filter },
        this.view,
      );
      const assignments: SQL[] = [];
      let data = sql`"r"."data"`;
      let dataChanged = false;
      for (const [key, value] of changes) {
        if (Object.hasOwn(BASE_FIELDS, key)) {
          assignments.push(sql`${sql.identifier(key)} = ${value}`);
        } else {
          const path = `$.${JSON.stringify(key)}`;
          data =
            value === undefined
              ? sql`json_remove(${data}, ${path})`
              : sql`json_set(${data}, ${path}, json(${JSON.stringify(value)}))`;
          dataChanged = true;
        }
      }
      if (dataChanged) assignments.push(sql`"data" = ${data}`);
      assignments.push(sql`"cas" = "r"."cas" + 1`);
      // A bounded update selects its rows in one subquery along the order.
      const where =
        selection === undefined
          ? sql.join(conditions, sql` AND `)
          : sql`"r"."id" IN (${selectedIds(schema, filter, conditions, selection)})`;
      this.executor.run(sql`UPDATE ${sql.identifier(collection)} AS "r"
        SET ${sql.join(assignments, sql`, `)}
        WHERE ${where}`);
      const [result] = this.executor.all<{ affected: number }>(
        sql`SELECT changes() AS "affected"`,
      );
      if (result === undefined)
        throw new Error('SQLite update count is missing');
      return result.affected;
    }
    const rows = findRows<SelectedRecord>(
      this.executor,
      schema,
      type,
      selection === undefined
        ? { filter, limit: Infinity }
        : { filter, orderBy: selection.orderBy, limit: selection.limit },
      this.view,
    );
    for (const current of rows) {
      const value = decodeRow<TypedObjectBase>(current);
      this.write(
        schema,
        {
          ...value,
          ...updates,
          id: value.id,
          type: updates.type ?? value.type,
          version: updates.version ?? value.version,
          created: updates.created ?? value.created,
          modified: updates.modified ?? value.modified,
          deleted: updates.deleted ?? value.deleted,
        },
        current,
      );
    }
    return rows.length;
  }

  /** See `Driver.purgeDeleted`. */
  purgeDeleted(
    collection: string,
    type: string,
    options: PurgeDeletedOptions,
  ): number {
    const schema = this.schema(collection);
    if (schema.versioned === true)
      throw new StoreError(
        `Collection ${collection} is versioned: purge its tombstones with purgeSupersededRevisions`,
        'invalid-query',
      );
    const { conditions } = scopeConditions(
      this.executor,
      schema,
      type,
      { filter: options.filter, includeDeleted: true },
      this.view,
    );
    conditions.push(
      sql`"r"."deleted" IS NOT NULL`,
      sql`"r"."deleted" < ${options.deletedBefore}`,
    );
    const ids = selectedIds(schema, options.filter, conditions, options);
    if (textIndexes(schema).length > 0) {
      const rows = storedRows(
        this.executor,
        sql`SELECT ${IDENTITY_COLUMNS} FROM ${sql.identifier(collection)} AS "r" WHERE "r"."id" IN (${ids})`,
      );
      for (const row of rows) this.current.purge(schema, row);
      return rows.length;
    }
    // Each identity keeps its CAS floor, as a single purge records it.
    this.executor.run(
      sql`INSERT INTO ${sql.raw(`"${CAS_ALLOCATOR_TABLE}"`)} ("collection", "id", "cas", "created")
          SELECT ${collection}, "f"."id", "f"."cas", "f"."created" FROM ${sql.identifier(collection)} AS "f"
          WHERE "f"."id" IN (${ids})
          ON CONFLICT("collection", "id") DO UPDATE SET "cas" = MAX("cas", excluded."cas"), "created" = COALESCE("created", excluded."created")`,
    );
    this.executor.run(
      sql`DELETE FROM ${sql.identifier(collection)} WHERE "id" IN (${ids})`,
    );
    const [result] = this.executor.all<{ removed: number }>(
      sql`SELECT changes() AS "removed"`,
    );
    if (result === undefined) throw new Error('SQLite delete count is missing');
    return result.removed;
  }
}
