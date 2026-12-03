/**
 * TransactionRuntime — Bridges dal-connection's Driver.beginTransaction()
 * with this package's TransactionCycle interface.
 *
 * This is the concrete implementation that wraps a DB transaction + effect
 * context into the unified TransactionCycle consumed by both HTTP backends
 * (denzel-bun) and the ai-computer preview/commit engines.
 *
 * See command-computer-spec §11.2a.
 */

import type { ErrorDescriptor } from '@inkibra/error-base';
import type { Logger } from '@inkibra/logger';
import { err, ok, ResultAsync, type Result } from 'neverthrow';
import type { Driver, Transaction, TransactionIsolation } from './driver';
import {
  isRetryableTransactionError,
  type DbTransactionError,
} from './error-codes';
import type {
  CommittingTransactionCycleMode,
  EffectContext,
  EffectIntent,
  EffectOutcome,
  EffectPreview,
  TransactionCycle,
  TransactionCycleMode,
  TransactionRuntime,
  TransactionScope,
} from './transaction-cycle';

// ---------------------------------------------------------------------------
// Effect context implementation
// ---------------------------------------------------------------------------

export type EffectHandler = (
  intent: EffectIntent,
) => EffectOutcome | Promise<EffectOutcome>;

const transactionBoundEffectOutcomeBrand: unique symbol = Symbol(
  'transactionBoundEffectOutcome',
);

export type TransactionBoundEffectOutcome = EffectOutcome & {
  readonly [transactionBoundEffectOutcomeBrand]: true;
};

export function transactionBoundEffectOutcome(
  outcome: EffectOutcome,
): TransactionBoundEffectOutcome {
  return {
    ...outcome,
    [transactionBoundEffectOutcomeBrand]: true,
  };
}

export type TransactionBoundEffectHandler = (
  intent: EffectIntent,
  scope: TransactionScope,
) => Promise<TransactionBoundEffectOutcome>;

export type TransactionCycleSettlementArm = 'committed' | 'rolled-back';
export type FailedEffectOutcome = Extract<EffectOutcome, { status: 'failed' }>;
export type TransactionBoundSettlement =
  | { readonly status: 'settled' }
  | { readonly status: 'aborted'; readonly failure: FailedEffectOutcome };

export type TransactionCycleParticipant = {
  readonly boundEffectHandlers?: Readonly<
    Record<string, TransactionBoundEffectHandler>
  >;
  readonly beforeCommit?: (scope: TransactionScope) => Promise<void>;
  readonly settle: (
    arm: TransactionCycleSettlementArm,
    scope: TransactionScope,
  ) => Promise<void>;
};

export type TransactionCycleParticipantFactory = (input: {
  readonly mode: TransactionCycleMode;
  readonly tx: TransactionScope['tx'];
}) => TransactionCycleParticipant;

export type StagedEffectContext = EffectContext & {
  settleTransactionBound(
    scope: TransactionScope,
  ): Promise<TransactionBoundSettlement>;
  flush(): Promise<void>;
};

/**
 * Creates one staged effect context. Intents are partitioned at stage time:
 * transaction-bound intents are settled against the open transaction, while
 * deferred intents retain the existing post-commit flush behaviour.
 */
export function createStagedEffectContext(
  handlers?: Record<string, EffectHandler>,
  boundHandlers?: Readonly<Record<string, TransactionBoundEffectHandler>>,
): StagedEffectContext {
  if (handlers !== undefined && boundHandlers !== undefined) {
    const overlapping = Object.keys(boundHandlers).filter(
      (kind) => kind in handlers,
    );
    if (overlapping.length > 0) {
      throw new TypeError(
        `Effect kinds registered as both deferred and transaction-bound: ${overlapping.join(', ')}.`,
      );
    }
  }
  const staged: EffectIntent[] = [];
  const boundStaged: Array<{
    readonly intent: EffectIntent;
    readonly handler: TransactionBoundEffectHandler;
  }> = [];
  const previews: EffectPreview[] = [];
  const outcomes: EffectOutcome[] = [];

  return {
    async call(intent: EffectIntent) {
      if (intent.preview) previews.push({ text: intent.preview });
      const handler = boundHandlers?.[intent.kind];
      if (handler === undefined) {
        staged.push(intent);
      } else {
        boundStaged.push({ intent, handler });
      }
    },
    getPreviews() {
      return [...previews];
    },
    getStagedIntents() {
      return [...staged, ...boundStaged.map(({ intent }) => intent)];
    },
    getOutcomes() {
      return [...outcomes];
    },
    async settleTransactionBound(scope) {
      while (boundStaged.length > 0) {
        const pending = boundStaged.splice(0);
        for (const { intent, handler } of pending) {
          const outcome = await handler(intent, scope);
          outcomes.push(outcome);
          if (outcome.status === 'failed') {
            return { status: 'aborted', failure: outcome };
          }
        }
      }
      return { status: 'settled' };
    },
    async flush() {
      const deferred = staged.splice(0);
      for (const intent of deferred) {
        const handler = handlers?.[intent.kind];
        if (!handler) {
          outcomes.push({
            status: 'failed',
            kind: intent.kind,
            preview: intent.preview,
            message: `No effect handler registered for kind "${intent.kind}".`,
          });
          continue;
        }
        try {
          outcomes.push(await handler(intent));
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          outcomes.push({
            status: 'failed',
            kind: intent.kind,
            preview: intent.preview,
            message: `Effect handler for kind "${intent.kind}" failed: ${message}`,
          });
          console.error(
            `[effect-flush] Error flushing effect kind=${intent.kind}:`,
            message,
          );
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// TransactionRuntime implementation
// ---------------------------------------------------------------------------

export type TransactionRuntimeConfig = {
  driver: Driver;
  logger: Logger;
  /** Default isolation for every cycle; `transact` may override it per call. */
  isolation?: TransactionIsolation;
  /** Effect handlers by kind (e.g., { 'workflow.start': handler }) */
  effectHandlers?: Record<string, EffectHandler>;
  participant?: TransactionCycleParticipantFactory;
};

function aggregateFailures(
  message: string,
  failures: readonly unknown[],
): void {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, message);
}

/** Default attempts per `transact` call, counting the first. */
const TRANSACT_ATTEMPTS = 4;
/** First retry waits up to this long; each later retry doubles it, up to the cap. */
const RETRY_BASE_MS = 20;
const RETRY_CAP_MS = 1_000;

/**
 * Full-jitter exponential backoff. Conflicting transactions that retry at once
 * collide again; spreading them lets each find a window.
 */
function retryDelayMs(failedAttempts: number): number {
  const ceiling = Math.min(
    RETRY_CAP_MS,
    RETRY_BASE_MS * 2 ** Math.max(0, failedAttempts - 1),
  );
  return Math.random() * ceiling;
}

type OpenedCycle = {
  readonly cycle: TransactionCycle;
  /** Commit with the database failure as a value; participant failures throw. */
  readonly commit: () => Promise<Result<void, DbTransactionError>>;
};

/**
 * Create a TransactionRuntime backed by a dal-connection Driver.
 */
export function createDriverTransactionRuntime(
  config: TransactionRuntimeConfig,
): TransactionRuntime {
  const open = async (
    mode: TransactionCycleMode,
    isolation: TransactionIsolation | undefined,
  ): Promise<OpenedCycle> => {
    const tx = await config.driver.beginTransaction(
      isolation === undefined ? undefined : { isolation },
    );
    try {
      const committingMode: CommittingTransactionCycleMode | undefined =
        mode === 'preview' ? undefined : mode;
      const participant = config.participant?.({ mode, tx });
      const effects = createStagedEffectContext(
        config.effectHandlers,
        committingMode === undefined
          ? undefined
          : participant?.boundEffectHandlers,
      );
      const scope: TransactionScope = { tx, effects };
      let settlementArm: TransactionCycleSettlementArm | undefined;
      let rolledBack = false;

      const settle = async (
        arm: TransactionCycleSettlementArm,
      ): Promise<void> => {
        if (settlementArm !== undefined) return;
        settlementArm = arm;
        if (participant !== undefined) await participant.settle(arm, scope);
      };

      const rollbackAndSettle = async (): Promise<void> => {
        if (settlementArm === 'committed' || rolledBack) return;
        rolledBack = true;
        const failures: unknown[] = [];
        const result = await tx.rollback();
        if (result.isErr()) {
          config.logger.warn('Transaction rollback failed', {
            error: result.error.message,
          });
        }
        try {
          await settle('rolled-back');
        } catch (error) {
          failures.push(error);
        }
        aggregateFailures('Transaction rollback settlement failed.', failures);
      };

      const commit = async (): Promise<Result<void, DbTransactionError>> => {
        if (committingMode === undefined) {
          await rollbackAndSettle();
          return ok(undefined);
        }
        let committed: Result<void, DbTransactionError>;
        try {
          if (participant !== undefined)
            await participant.beforeCommit?.(scope);
          const boundSettlement = await effects.settleTransactionBound(scope);
          if (boundSettlement.status === 'aborted') {
            throw new Error(
              `Transaction-bound effect "${boundSettlement.failure.kind}" failed: ${boundSettlement.failure.message}`,
            );
          }
          const result = await tx.commit();
          committed = result.isErr() ? err(result.error) : ok(undefined);
        } catch (error) {
          const failures: unknown[] = [error];
          try {
            await rollbackAndSettle();
          } catch (rollbackError) {
            failures.push(rollbackError);
          }
          aggregateFailures('Transaction commit failed.', failures);
          return ok(undefined);
        }
        if (committed.isErr()) {
          // The failed COMMIT ended the database transaction.
          rolledBack = true;
          await settle('rolled-back');
          return committed;
        }

        const failures: unknown[] = [];
        try {
          await settle('committed');
        } catch (error) {
          failures.push(error);
        }
        try {
          await effects.flush();
        } catch (error) {
          failures.push(error);
        }
        aggregateFailures('Post-commit settlement failed.', failures);
        return committed;
      };

      return {
        commit,
        cycle: {
          tx,
          effects,
          async commit() {
            const committed = await commit();
            if (committed.isErr())
              throw new Error(
                `Transaction commit failed: ${committed.error.message}`,
                { cause: committed.error },
              );
          },
          async rollback() {
            await rollbackAndSettle();
          },
        },
      };
    } catch (error) {
      const rollback = await tx.rollback();
      if (rollback.isErr()) {
        throw new AggregateError(
          [error, rollback.error],
          'Transaction setup rollback failed.',
        );
      }
      throw error;
    }
  };

  const attempt = async <T, E extends ErrorDescriptor<string, string, unknown>>(
    isolation: TransactionIsolation | undefined,
    work: (tx: Transaction) => PromiseLike<Result<T, E>>,
  ): Promise<Result<T, E | DbTransactionError>> => {
    const { cycle, commit } = await open('commit', isolation);
    // A rollback settlement that fails must not hide why the attempt ended.
    const rollbackAfter = async (failure: unknown) => {
      try {
        await cycle.rollback();
      } catch (rollbackError) {
        throw new AggregateError(
          [failure, rollbackError],
          'Transaction rollback failed after the work failed.',
        );
      }
    };
    let outcome: Result<T, E>;
    try {
      outcome = await work(cycle.tx);
    } catch (error) {
      await rollbackAfter(error);
      throw error;
    }
    if (outcome.isErr()) {
      await rollbackAfter(outcome.error);
      return outcome;
    }
    const committed = await commit();
    return committed.isErr() ? err(committed.error) : outcome;
  };

  return {
    async begin(args) {
      const opened = await open(args.mode, args.isolation ?? config.isolation);
      return opened.cycle;
    },
    transact(options, work) {
      const isolation = options.isolation ?? config.isolation;
      return new ResultAsync(
        (async () => {
          const maxAttempts = options.attempts ?? TRANSACT_ATTEMPTS;
          for (let attempts = 1; ; attempts += 1) {
            const result = await attempt(isolation, work);
            if (
              result.isOk() ||
              attempts >= maxAttempts ||
              !isRetryableTransactionError(result.error)
            )
              return result;
            config.logger.info('Retrying transaction after a conflict', {
              attempt: attempts,
              code: result.error.code,
            });
            await new Promise((resolve) =>
              setTimeout(resolve, retryDelayMs(attempts)),
            );
          }
        })(),
      );
    },
  };
}
