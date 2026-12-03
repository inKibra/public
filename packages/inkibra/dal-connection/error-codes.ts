import {
  defineError,
  type ErrorDescriptor,
  type ErrorDescriptorType,
} from '@inkibra/error-base';

// ============================================================================
// Database Error Descriptors
// ============================================================================

export const DbQueryErrorDescriptor = defineError<
  'DB_QUERY',
  {
    kind:
      | 'database'
      | 'invalid-query'
      | 'retired-view'
      | 'cas-conflict'
      | 'read-only'
      | 'read-budget-exceeded';
    reason?: string;
    pgCode?: string;
    pgDetail?: string;
  }
>('DB_QUERY').message<`Database query failed: ${string}`>();
export type DbQueryError = ErrorDescriptorType<typeof DbQueryErrorDescriptor>;

/** Recognizes conflict reasons emitted by the PostgreSQL DAL's CAS-guarded writes. */
export function isDbCasConflict(error: DbQueryError): boolean {
  return (
    error.data.kind === 'cas-conflict' ||
    error.data.reason ===
      'CAS mismatch - document was modified by another process' ||
    error.data.reason === 'transaction CAS mismatch' ||
    error.data.reason === 'transaction CAS mismatch or record not found'
  );
}

export const DbConnectionErrorDescriptor = defineError<
  'DB_CONN',
  { host?: string }
>('DB_CONN').message<'Database connection failed'>();
export type DbConnectionError = ErrorDescriptorType<
  typeof DbConnectionErrorDescriptor
>;

// ============================================================================
// Transaction Error Descriptors
// ============================================================================

export const TxNotActiveErrorDescriptor = defineError<
  'TX_NOT_ACTIVE',
  undefined
>('TX_NOT_ACTIVE').message<'Transaction is no longer active'>();
export type TxNotActiveError = ErrorDescriptorType<
  typeof TxNotActiveErrorDescriptor
>;

export const TxAlreadyCompletedErrorDescriptor = defineError<
  'TX_ALREADY_COMPLETED',
  undefined
>('TX_ALREADY_COMPLETED').message<'Transaction already completed'>();
export type TxAlreadyCompletedError = ErrorDescriptorType<
  typeof TxAlreadyCompletedErrorDescriptor
>;

export const TxCommitFailedErrorDescriptor = defineError<
  'TX_COMMIT_FAILED',
  { cause?: string; pgCode?: string; pgDetail?: string }
>('TX_COMMIT_FAILED').message<`Transaction commit failed: ${string}`>();
export type TxCommitFailedError = ErrorDescriptorType<
  typeof TxCommitFailedErrorDescriptor
>;

export const TxRollbackFailedErrorDescriptor = defineError<
  'TX_ROLLBACK_FAILED',
  { cause?: string }
>('TX_ROLLBACK_FAILED').message<`Transaction rollback failed: ${string}`>();
export type TxRollbackFailedError = ErrorDescriptorType<
  typeof TxRollbackFailedErrorDescriptor
>;

/**
 * `beginTransaction()` did not get a pool connection and begin within the
 * driver's `acquireTimeoutMs`: every connection is held, or lost without the
 * client noticing.
 */
export const TxBeginTimeoutErrorDescriptor = defineError<
  'TX_BEGIN_TIMEOUT',
  { timeoutMs: number }
>('TX_BEGIN_TIMEOUT').message('Transaction did not begin in time');
export type TxBeginTimeoutError = ErrorDescriptorType<
  typeof TxBeginTimeoutErrorDescriptor
>;

// ============================================================================
// Union Types
// ============================================================================

export type DbError = DbQueryError | DbConnectionError;

/** All transaction-related errors */
export type DbTransactionError =
  | TxNotActiveError
  | TxAlreadyCompletedError
  | TxCommitFailedError
  | TxRollbackFailedError;

/**
 * Serialization failures (40001) and deadlocks (40P01), whether raised by a
 * statement or at COMMIT. Only a fresh attempt of the whole transaction may
 * follow them.
 */
export function isRetryableTransactionError(
  error: ErrorDescriptor<string, string, unknown>,
): boolean {
  return (
    (DbQueryErrorDescriptor.is(error) ||
      TxCommitFailedErrorDescriptor.is(error)) &&
    (error.data.pgCode === '40001' || error.data.pgCode === '40P01')
  );
}

// ============================================================================
// Error Factories
// ============================================================================

export const DALErrors = {
  // Database errors
  dbReadBudget: (reason: string): DbQueryError =>
    DbQueryErrorDescriptor.create(
      `Database query failed: read budget exceeded: ${reason}`,
      { kind: 'read-budget-exceeded', reason },
    ),
  dbQuery: (
    reason: string,
    pgInfo?: { code?: string; detail?: string },
    kind: DbQueryError['data']['kind'] = 'database',
  ): DbQueryError =>
    DbQueryErrorDescriptor.create(`Database query failed: ${reason}`, {
      kind,
      reason,
      pgCode: pgInfo?.code,
      pgDetail: pgInfo?.detail,
    }),

  dbConnection: (host?: string): DbConnectionError =>
    DbConnectionErrorDescriptor.create('Database connection failed', { host }),

  // Transaction errors
  txNotActive: (): TxNotActiveError =>
    TxNotActiveErrorDescriptor.create(
      'Transaction is no longer active',
      undefined,
    ),

  txAlreadyCompleted: (): TxAlreadyCompletedError =>
    TxAlreadyCompletedErrorDescriptor.create(
      'Transaction already completed',
      undefined,
    ),

  txCommitFailed: (
    reason: string,
    pgInfo?: { code?: string; detail?: string },
    causedBy?: unknown,
  ): TxCommitFailedError =>
    TxCommitFailedErrorDescriptor.create(
      `Transaction commit failed: ${reason}`,
      { cause: reason, pgCode: pgInfo?.code, pgDetail: pgInfo?.detail },
      causedBy,
    ),

  txRollbackFailed: (cause: string): TxRollbackFailedError =>
    TxRollbackFailedErrorDescriptor.create(
      `Transaction rollback failed: ${cause}`,
      { cause },
    ),
};

// ============================================================================
// Legacy exports (deprecated, for backward compatibility)
// ============================================================================

/** @deprecated Use DALErrors instead */
export { DALErrors as DALConnectionErrorCodes };
