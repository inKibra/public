/**
 * Online PostgreSQL schema maintenance around `drizzle-kit push`.
 *
 * Push runs DDL as it is: `CREATE INDEX` blocks writes for the whole build,
 * `DROP INDEX` takes an exclusive lock, and a column drop stops at an
 * interactive confirmation a deploy cannot answer. Given the statements push
 * would run, this plan sends index builds to a phase before the release (built
 * `CONCURRENTLY`), index drops to a phase after it (dropped `CONCURRENTLY`),
 * leaves every other non-destructive statement to push, and refuses any other
 * destructive statement: that needs a person's decision.
 *
 * An index whose definition changes under the same name arrives from
 * drizzle-kit as a drop and a build of one name. Run apart, the build would
 * find the old index and do nothing, and the drop after the release would
 * leave the table without it (#1471). The plan pairs them into one
 * `replace-index`: before the release the new definition is built under a
 * staging name next to the old index; after it, the old index is dropped and
 * the staging index renamed into its place. A unique index never goes
 * unenforced: the staging index enforces it from its build. A swap
 * interrupted between the drop and the rename resumes on the next plan.
 */
import { postgresIndexName } from '../postgres-identifier';

export type SchemaMaintenanceStep =
  | {
      /** Before the release, while the old code runs. */
      readonly kind: 'build-index';
      readonly index: string;
      readonly table: string;
      readonly unique: boolean;
      /** The statement push would run, as `CREATE INDEX CONCURRENTLY IF NOT EXISTS`. */
      readonly statement: string;
    }
  | {
      /** After the release: nothing the new code runs reads it. */
      readonly kind: 'drop-index';
      readonly index: string;
      readonly statement: string;
    }
  | {
      /**
       * A definition change under the same name. Before the release `build`
       * creates the new definition as `staging`; after it, `drop` removes the
       * old index and `rename` moves `staging` into its name.
       */
      readonly kind: 'replace-index';
      readonly index: string;
      readonly table: string;
      readonly unique: boolean;
      readonly staging: string;
      readonly build: string;
      readonly drop: string;
      readonly rename: string;
      /** The new definition, for the plan printout. */
      readonly statement: string;
    }
  | { readonly kind: 'push'; readonly statement: string }
  | {
      readonly kind: 'refused';
      readonly statement: string;
      readonly reason: string;
    };

const IDENTIFIER = '"((?:[^"]|"")+)"';
const QUALIFIED = `(?:${IDENTIFIER}\\.)?${IDENTIFIER}`;
const CREATE_INDEX = new RegExp(
  `^CREATE (UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?${IDENTIFIER} ON (?:ONLY )?${QUALIFIED}(.*)$`,
  'is',
);
const DROP_INDEX = new RegExp(
  `^DROP INDEX (?:CONCURRENTLY )?(?:IF EXISTS )?${QUALIFIED}(?: CASCADE| RESTRICT)?$`,
  'i',
);
const DROP_COLUMN = new RegExp(
  `^ALTER TABLE (?:ONLY )?${QUALIFIED} DROP COLUMN (?:IF EXISTS )?${IDENTIFIER}(?: CASCADE| RESTRICT)?$`,
  'i',
);
const DESTRUCTIVE =
  /^\s*(DROP|TRUNCATE|DELETE)\b|\bDROP\s+(COLUMN|CONSTRAINT|DEFAULT|NOT NULL|EXPRESSION|IDENTITY)\b|\bSET DATA TYPE\b|\bALTER COLUMN\b[^;]*\bTYPE\b|\bRENAME\b/i;

const unquote = (name: string): string => name.replaceAll('""', '"');
const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const qualified = (schema: string | undefined, name: string): string =>
  schema === undefined ? quote(name) : `${quote(schema)}.${quote(name)}`;

/** The name a replacement builds under before it takes the index's name. */
export function stagingIndexName(index: string): string {
  return postgresIndexName(`${index}__next`);
}

/** drizzle-kit joins statements with breakpoints and trailing semicolons. */
function normalize(statement: string): string {
  return statement
    .replaceAll('--> statement-breakpoint', '')
    .trim()
    .replace(/;\s*$/, '')
    .trim();
}

type ParsedStep =
  | (Extract<SchemaMaintenanceStep, { kind: 'build-index' }> & {
      readonly schema: string | undefined;
      readonly rest: string;
    })
  | Exclude<SchemaMaintenanceStep, { kind: 'build-index' }>;

function parse(raw: string): ParsedStep {
  const statement = normalize(raw);
  const created = CREATE_INDEX.exec(statement);
  if (created) {
    const [, unique, index, schema, table, rest] = created;
    if (index === undefined || table === undefined || rest === undefined)
      return { kind: 'refused', statement, reason: 'unparsed index build' };
    const tableSchema = schema === undefined ? undefined : unquote(schema);
    return {
      kind: 'build-index',
      index: unquote(index),
      table: unquote(table),
      unique: unique !== undefined,
      schema: tableSchema,
      rest,
      statement: `CREATE ${unique ?? ''}INDEX CONCURRENTLY IF NOT EXISTS ${quote(unquote(index))} ON ${qualified(tableSchema, unquote(table))}${rest}`,
    };
  }
  const dropped = DROP_INDEX.exec(statement);
  if (dropped) {
    const [, schema, index] = dropped;
    if (index === undefined)
      return { kind: 'refused', statement, reason: 'unparsed index drop' };
    return {
      kind: 'drop-index',
      index: unquote(index),
      statement: `DROP INDEX CONCURRENTLY IF EXISTS ${qualified(schema === undefined ? undefined : unquote(schema), unquote(index))}`,
    };
  }
  if (DROP_COLUMN.test(statement))
    return {
      kind: 'refused',
      statement,
      reason: 'drops a column that holds data',
    };
  if (DESTRUCTIVE.test(statement))
    return {
      kind: 'refused',
      statement,
      reason: 'destructive or rewriting change outside the online plan',
    };
  return { kind: 'push', statement };
}

export function planSchemaMaintenance(
  statements: readonly string[],
): SchemaMaintenanceStep[] {
  const parsed = statements.map(parse);
  const dropped = new Set(
    parsed.flatMap((step) => (step.kind === 'drop-index' ? [step.index] : [])),
  );
  // A build and a drop of one name: a definition change in place. A build
  // whose staging index push would drop is the same replacement, interrupted
  // after the old index was dropped and before the rename: replanning finishes
  // it (the build and the drop are no-ops, the rename promotes the staging
  // index) instead of dropping the only index left.
  const replaced = new Set(
    parsed.flatMap((step) =>
      step.kind === 'build-index' &&
      (dropped.has(step.index) || dropped.has(stagingIndexName(step.index)))
        ? [step.index]
        : [],
    ),
  );
  const staging = new Set([...replaced].map(stagingIndexName));
  return parsed.flatMap((step): SchemaMaintenanceStep[] => {
    if (step.kind === 'build-index') {
      const { schema, rest, ...build } = step;
      if (!replaced.has(step.index)) return [build];
      const stagingName = stagingIndexName(step.index);
      return [
        {
          kind: 'replace-index',
          index: step.index,
          table: step.table,
          unique: step.unique,
          staging: stagingName,
          build: `CREATE ${step.unique ? 'UNIQUE ' : ''}INDEX CONCURRENTLY IF NOT EXISTS ${quote(stagingName)} ON ${qualified(schema, step.table)}${rest}`,
          drop: `DROP INDEX CONCURRENTLY IF EXISTS ${qualified(schema, step.index)}`,
          rename: `ALTER INDEX IF EXISTS ${qualified(schema, stagingName)} RENAME TO ${quote(step.index)}`,
          statement: step.statement,
        },
      ];
    }
    // The pair's drop is part of the replacement, and so is the staging
    // index drizzle-kit sees (and would drop) while a replacement is pending.
    if (
      step.kind === 'drop-index' &&
      (replaced.has(step.index) || staging.has(step.index))
    )
      return [];
    return [step];
  });
}
