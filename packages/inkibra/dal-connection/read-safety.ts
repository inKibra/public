import { AsyncLocalStorage } from 'node:async_hooks';
import { DALErrors, type DbQueryError } from './error-codes';
import type { tags } from 'typia/lib/module';

/** Host-selected ceilings; result limits never disable these budgets. */
export type ReadBudgetLimits = Readonly<{
  rowsRead: number & tags.Type<'uint32'> & tags.Minimum<1>;
  returnedBytes: number & tags.Type<'uint32'> & tags.Minimum<1>;
  maxPageSize: number &
    tags.Type<'uint32'> &
    tags.Minimum<1> &
    tags.Maximum<10000>;
}>;

/** Per-statement protection when a non-hosted caller has no invocation scope. */
export const STANDALONE_READ_BUDGET: ReadBudgetLimits = {
  rowsRead: 100_000,
  returnedBytes: 16 * 1024 * 1024,
  maxPageSize: 10_000,
};

/** What one statement (by its SQL) read in an invocation. */
export type ReadBudgetStatement = Readonly<{
  operation: string;
  statements: number;
  rowsRead: number;
  rowsReturned: number;
  returnedBytes: number;
}>;

/** Distinct statements tracked per invocation; the rest share one entry. */
const TRACKED_STATEMENTS = 64;
const OTHER_STATEMENTS = '(other statements)';

export type ReadBudgetUsage = Readonly<{
  rowsRead: number;
  rowsReturned: number;
  /** PostgreSQL clients expose results, not SQLite-style scanned-row counters. */
  unmeasuredStatements: number;
  returnedBytes: number;
}>;

/** Host-local evidence; do not expand every application's database-error wire schema. */
export type ReadBudgetViolation = Readonly<{
  error: DbQueryError;
  operation: string;
  usage: ReadBudgetUsage;
  limits: ReadBudgetLimits;
}>;

/** Internal adapter unwind only. Public operations return its owned error. */
export class ReadSafetyFailure extends Error {
  constructor(readonly error: DbQueryError) {
    super(error.message);
  }
}

const scope = new AsyncLocalStorage<ReadBudget>();

/** A latch shared by every query/transaction in one host invocation. */
export class ReadBudget {
  private rowsRead = 0;
  private rowsReturned = 0;
  private unmeasuredStatements = 0;
  private returnedBytes = 0;
  private failure: DbQueryError | undefined;
  private reported = false;
  private readonly statements = new Map<
    string,
    {
      statements: number;
      rowsRead: number;
      rowsReturned: number;
      returnedBytes: number;
    }
  >();

  constructor(
    readonly limits: ReadBudgetLimits,
    private readonly onExceeded?: (violation: ReadBudgetViolation) => void,
    private readonly policy: 'enforce' | 'diagnostic' = 'enforce',
  ) {
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(
          `Invalid read budget ${name}: expected a positive safe integer`,
        );
      }
    }
  }

  get usage(): ReadBudgetUsage {
    return {
      rowsRead: this.rowsRead,
      rowsReturned: this.rowsReturned,
      unmeasuredStatements: this.unmeasuredStatements,
      returnedBytes: this.returnedBytes,
    };
  }

  get exceeded(): DbQueryError | undefined {
    return this.failure;
  }

  /**
   * The statements that read the most bytes so far, largest first: which
   * reads fill a budget, not only the one that crossed it.
   */
  topStatements(count = 5): ReadBudgetStatement[] {
    return [...this.statements]
      .map(([operation, usage]) => ({ operation, ...usage }))
      .sort(
        (left, right) =>
          right.returnedBytes - left.returnedBytes ||
          right.rowsRead - left.rowsRead,
      )
      .slice(0, count);
  }

  /** Called once per statement, before its rows are charged. */
  countStatement(operation: string): void {
    this.statementUsage(operation).statements += 1;
  }

  private statementUsage(operation: string) {
    const identity = operation.slice(0, 512);
    const key =
      this.statements.has(identity) ||
      this.statements.size < TRACKED_STATEMENTS - 1
        ? identity
        : OTHER_STATEMENTS;
    let usage = this.statements.get(key);
    if (usage === undefined) {
      usage = { statements: 0, rowsRead: 0, rowsReturned: 0, returnedBytes: 0 };
      this.statements.set(key, usage);
    }
    return usage;
  }

  assertAvailable(): void {
    if (this.failure) throw new ReadSafetyFailure(this.failure);
  }

  charge(
    operation: string,
    rowsRead: number,
    returnedBytes: number,
    rowsReturned = 0,
  ): void {
    this.assertAvailable();
    this.rowsRead += rowsRead;
    this.rowsReturned += rowsReturned;
    this.returnedBytes += returnedBytes;
    const statement = this.statementUsage(operation);
    statement.rowsRead += rowsRead;
    statement.rowsReturned += rowsReturned;
    statement.returnedBytes += returnedBytes;
    if (this.reported) return;
    if (
      this.rowsRead <= this.limits.rowsRead &&
      this.rowsReturned <= this.limits.rowsRead &&
      this.returnedBytes <= this.limits.returnedBytes
    )
      return;
    const identity = operation.slice(0, 512);
    const usage = this.usage;
    this.reported = true;
    const error = DALErrors.dbReadBudget(
      `${identity}; scanned=${usage.rowsRead}, returned=${usage.rowsReturned}, bytes=${usage.returnedBytes}`,
    );
    if (this.policy === 'enforce') this.failure = error;
    this.onExceeded?.({
      error,
      operation: identity,
      usage,
      limits: this.limits,
    });
    if (this.failure) throw new ReadSafetyFailure(this.failure);
  }

  /** Result-only backends must not misreport returned rows as scanned rows. */
  chargeReturned(operation: string, rows: readonly unknown[]): void {
    this.assertAvailable();
    this.unmeasuredStatements++;
    this.countStatement(operation);
    this.charge(operation, 0, 0, rows.length);
    for (const row of rows) {
      this.charge(operation, 0, returnedValueBytes(row));
    }
  }

  /** Nested DAL work must inherit, not reset, the caller's accounting. */
  run<T>(work: () => T): T {
    const parent = scope.getStore();
    if (parent) {
      parent.assertAvailable();
      return work();
    }
    this.assertAvailable();
    return scope.run(this, work);
  }

  /** Host entrypoints only: a new event must not inherit its registration context.
   * DAL operations and transactions use run(), so nested work cannot reset a budget. */
  runInvocation<T>(work: () => T): T {
    this.assertAvailable();
    return scope.run(this, work);
  }
}

export function currentReadBudget(): ReadBudget | undefined {
  return scope.getStore();
}

/** Ordinary finite requests are bounded even outside a host budget scope. */
export const MAX_FINITE_READ_LIMIT = 10_000;

export function normalizeReadLimit(
  requested: number | null | undefined,
  defaultLimit = 100,
): number {
  currentReadBudget()?.assertAvailable();
  const limit = requested ?? defaultLimit;
  if (limit === Infinity) return limit;
  const maximum = Math.min(
    currentReadBudget()?.limits.maxPageSize ?? MAX_FINITE_READ_LIMIT,
    MAX_FINITE_READ_LIMIT,
  );
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > maximum) {
    throw new ReadSafetyFailure(
      DALErrors.dbQuery(
        `Read limit must be a nonnegative safe integer no greater than ${maximum}, or Infinity`,
        undefined,
        'invalid-query',
      ),
    );
  }
  return limit;
}

/** UTF-8 payload size without allocating a second encoded copy. */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 &&
      value.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index++;
    } else bytes += 3;
  }
  return bytes;
}

function returnedValueBytes(value: unknown): number {
  if (typeof value === 'string') return utf8ByteLength(value);
  if (value === null || value === undefined) return 0;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (Array.isArray(value)) {
    let bytes = 0;
    for (const item of value) bytes += returnedValueBytes(item);
    return bytes;
  }
  if (typeof value === 'object') {
    if (value instanceof Date) return 8;
    let bytes = 0;
    for (const [key, item] of Object.entries(value)) {
      bytes += utf8ByteLength(key) + returnedValueBytes(item);
    }
    return bytes;
  }
  return 8;
}
