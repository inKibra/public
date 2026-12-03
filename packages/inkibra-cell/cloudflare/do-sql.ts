// `ctx.storage.sql` as a Durable Object has it, over the cell's SQL
// (../cell/sql-storage.ts), where Workers' behaviour differs from SQLite's
// own (measured by drills/do-conformance.ts):
//
// - `exec` runs every statement of its query, in order, and answers the
//   last one's cursor (bun:sqlite prepares only the first);
// - transaction statements (BEGIN, SAVEPOINT, COMMIT, ROLLBACK, RELEASE,
//   END) are refused: `transactionSync`/`transaction` are the way;
// - bindings must match the statements' parameters in number;
// - an SQLite error's message ends with its offset and its code, as
//   Workers reports them (`near "X": syntax error at offset 0: SQLITE_ERROR`).

import type { CellContext } from '../cell/cell';
import { type CellSqlCursor, sqlStorage } from '../cell/sql-storage';

const TRANSACTION_REFUSED =
  "To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements. The JavaScript API is safer because it will automatically roll back on exceptions, and because it interacts correctly with Durable Objects' automatic atomic write coalescing.";
const TRANSACTION_STATEMENT =
  /^(?:BEGIN|SAVEPOINT|COMMIT|END|ROLLBACK|RELEASE)\b/i;

/** The query's statements, split at semicolons outside strings, comments and trigger bodies. */
export function splitStatements(query: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let index = 0;
  const push = (end: number) => {
    const text = query.slice(start, end).trim();
    if (stripComments(text).trim() !== '') statements.push(text);
  };
  while (index < query.length) {
    const char = query[index]!;
    const next = query[index + 1];
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      const close = char === '[' ? ']' : char;
      index = query.indexOf(close, index + 1);
      if (index === -1) break;
      index += 1;
      continue;
    }
    if (char === '-' && next === '-') {
      const end = query.indexOf('\n', index);
      index = end === -1 ? query.length : end + 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = query.indexOf('*/', index + 2);
      index = end === -1 ? query.length : end + 2;
      continue;
    }
    if (char === ';') {
      const so = stripComments(query.slice(start, index));
      // A trigger's body holds statements of its own: it ends at END.
      if (
        !/^\s*CREATE\s+(?:TEMP\w*\s+)?TRIGGER\b/i.test(so) ||
        /\bEND\s*$/i.test(so)
      ) {
        push(index);
        start = index + 1;
      }
    }
    index += 1;
  }
  push(query.length);
  return statements;
}

const stripComments = (text: string): string =>
  text.replace(/--[^\n]*(\n|$)/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');

/** An SQLite error as Workers reports it: `<message> at offset N: <code> (extended: <code>)`. */
export function workersSqlError(error: unknown): unknown {
  if (!(error instanceof Error) || error.name !== 'SQLiteError') return error;
  const { code, byteOffset } = error as Error & {
    code?: string;
    byteOffset?: number;
  };
  if (code === undefined) return error;
  const base = code.split('_').slice(0, 2).join('_');
  const at =
    byteOffset !== undefined && byteOffset >= 0
      ? ` at offset ${byteOffset}`
      : '';
  const extended = base === code ? '' : ` (extended: ${code})`;
  return new Error(`${error.message}${at}: ${base}${extended}`);
}

export function durableObjectSql(ctx: Pick<CellContext, 'sqlite'>) {
  const base = sqlStorage(ctx);
  const params = (statement: string): number =>
    (ctx.sqlite.query(statement) as unknown as { paramsCount: number })
      .paramsCount;
  return {
    get databaseSize(): number {
      return base.databaseSize;
    },
    exec(query: string, ...bindings: unknown[]): CellSqlCursor {
      const statements = splitStatements(query);
      if (
        statements.some((statement) =>
          TRANSACTION_STATEMENT.test(stripComments(statement).trim()),
        )
      )
        throw new Error(TRANSACTION_REFUSED);
      try {
        const wrong = () =>
          new Error('Wrong number of parameter bindings for SQL query.');
        if (statements.length <= 1) {
          if (
            (statements[0] === undefined ? 0 : params(query)) !==
            bindings.length
          )
            throw wrong();
          return base.exec(query, ...bindings);
        }
        // Each statement is prepared when the ones before it have run (it may use what they made).
        let cursor: CellSqlCursor | undefined;
        let at = 0;
        for (const statement of statements) {
          const count = params(statement);
          if (at + count > bindings.length) throw wrong();
          cursor = base.exec(statement, ...bindings.slice(at, at + count));
          at += count;
        }
        if (at !== bindings.length) throw wrong();
        return cursor!;
      } catch (error) {
        throw workersSqlError(error);
      }
    },
  };
}
