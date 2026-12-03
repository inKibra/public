/**
 * Transaction Cycle — one transaction lifecycle with staged effects.
 *
 * `transact` serves database work in handlers and workflows; the ai-computer
 * preview/commit engines drive cycles directly through `begin`.
 * Owned here (not @inkibra/router) because the cycle carries a real,
 * typed `Transaction` — the router package stays transaction-illiterate.
 *
 */

import type { ErrorDescriptor } from '@inkibra/error-base';
import type { Result, ResultAsync } from 'neverthrow';
import type { Transaction, TransactionIsolation } from './driver';
import type { DbTransactionError } from './error-codes';

// ---------------------------------------------------------------------------
// Effect Context
// ---------------------------------------------------------------------------

export type EffectIntent = {
  kind: string;
  payload: unknown;
  /** Human-readable preview text shown during preview mode. */
  preview?: string;
};

export type EffectPreview = {
  text: string;
};

export type EffectOutcome =
  | { status: 'succeeded'; kind: string; preview?: string; message: string }
  | { status: 'failed'; kind: string; preview?: string; message: string };

/**
 * Invocation-scoped effect collector.
 * - `call()` is fire-and-forget only — never returns business data.
 * - The no-op preview/testing context records preview text and failed outcomes
 *   without staging.
 * - Staged contexts settle transaction-bound intents before commit and flush
 *   deferred intents only after commit.
 */
export type EffectContext = {
  call(intent: EffectIntent): Promise<void>;
  getPreviews(): EffectPreview[];
  getOutcomes(): EffectOutcome[];
  getStagedIntents(): readonly EffectIntent[];
};

// ---------------------------------------------------------------------------
// Transaction Cycle
// ---------------------------------------------------------------------------

export type TransactionCycleMode = 'preview' | 'commit';

/**
 * One top-level request/invocation lifecycle.
 * Opens a DB transaction, provides a tx-bound driver and effect context.
 */
export type TransactionCycle = {
  /** The open, transaction-bound driver. Real callers instantiate DAL
   * collections against this — never a minted placeholder object. */
  tx: Transaction;
  /** Invocation-scoped staged effects. */
  effects: EffectContext;
  /** Settle transaction-bound intents, commit on success, then flush deferred intents. */
  commit(): Promise<void>;
  /** Rollback the transaction, discard staged effects. */
  rollback(): Promise<void>;
};

/** The portion of a cycle available to transaction participants. */
export type TransactionScope = Pick<TransactionCycle, 'tx' | 'effects'>;

/** A cycle mode that can reach transaction commit. */
export type CommittingTransactionCycleMode = Exclude<
  TransactionCycleMode,
  'preview'
>;

export type TransactOptions = {
  /** Overrides the runtime's default isolation for this call. */
  readonly isolation?: TransactionIsolation;
  /**
   * Attempts for this call, counting the first (default 4). Raise it for work
   * that serializes on a shared row, such as an account balance.
   */
  readonly attempts?: number;
};

/**
 * Opens transaction cycles. Each runtime has one default isolation level.
 */
export type TransactionRuntime = {
  begin(args: {
    mode: TransactionCycleMode;
    isolation?: TransactionIsolation;
  }): Promise<TransactionCycle>;
  /**
   * Runs `work` in a fresh committing cycle per attempt. `Ok` commits; `Err`
   * or a throw rolls back. A serialization failure or deadlock, from the work
   * or at COMMIT, repeats the whole attempt a bounded number of times. Work
   * must not call providers or other effects that cannot roll back.
   */
  transact<T, E extends ErrorDescriptor<string, string, unknown>>(
    options: TransactOptions,
    work: (tx: Transaction) => PromiseLike<Result<T, E>>,
  ): ResultAsync<T, E | DbTransactionError>;
};

/** Cycle access for engines that drive preview and commit themselves. */
export type TransactionCycleFactory = Pick<TransactionRuntime, 'begin'>;

// ---------------------------------------------------------------------------
// In-memory effect context (no real effects — for preview/testing)
// ---------------------------------------------------------------------------

/**
 * Create a no-op effect context that records previews and failed outcomes.
 * Used during preview mode and testing; preview callers read only previews.
 */
export function createNoopEffectContext(): EffectContext {
  const previews: EffectPreview[] = [];
  const outcomes: EffectOutcome[] = [];

  return {
    async call(intent: EffectIntent) {
      if (intent.preview) {
        previews.push({ text: intent.preview });
      }
      outcomes.push({
        status: 'failed',
        kind: intent.kind,
        preview: intent.preview,
        message: `No effect runtime registered for kind "${intent.kind}".`,
      });
    },
    getStagedIntents() {
      return [];
    },
    getPreviews() {
      return [...previews];
    },
    getOutcomes() {
      return [...outcomes];
    },
  };
}
