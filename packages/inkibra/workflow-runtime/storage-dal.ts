import { outputReadiness } from './storage-output-readiness';
import type { Result } from 'neverthrow';
import type { WorkflowAdmissionDocument } from './type-workflow-admission-storage';
import type {
  WorkflowAdmissionEventId,
  WorkflowEventToken,
  WorkflowPendingAdmission,
} from '@inkibra/workflow-api';
import { WorkflowPendingAdmissionsError } from '@inkibra/workflow-api';
import type {
  Driver,
  EnsureCollectionOptions,
  PageCursor,
  Transaction,
} from '@inkibra/dal-connection';
import { isDbCasConflict } from '@inkibra/dal-connection';
import type { Logger } from '@inkibra/logger';
import { Filter } from '@inkibra/observable-cache';
import {
  validateWorkflowAdmissionDocument,
  validateWorkflowEvent,
  validateWorkflowInstance,
  validateWorkflowOutput,
  validateWorkflowOutputConsumerCheckpoint,
} from './storage-dal.schemas';
import {
  WORKFLOW_CHECKPOINT_TYPE,
  WORKFLOW_COLLECTION,
  WORKFLOW_EVENT_MODEL_VERSION,
  WORKFLOW_EVENT_TYPE,
  WORKFLOW_INSTANCE_MODEL_VERSION,
  WORKFLOW_INSTANCE_TYPE,
  WORKFLOW_OUTPUT_MODEL_VERSION,
  WORKFLOW_OUTPUT_TYPE,
} from './storage-dal.table';
import {
  workflowRuntimeCollection,
  type WorkflowRuntimeCollectionHandles,
} from './storage-dal.collection';
import type {
  WorkflowCheckpointDocumentWire as WorkflowCheckpointDocument,
  WorkflowEventDocumentWire as WorkflowEventDocument,
  WorkflowInstanceDocumentWire as WorkflowInstanceDocument,
  WorkflowOutputDocumentWire as WorkflowOutputDocument,
} from './storage-dal.types';
import {
  createWorkflowDeliveryClaimId,
  createWorkflowOutputId,
  encodeWorkflowIdentityComponent,
  type WorkflowActionableOutput,
  type WorkflowActionableOutputInput,
  type WorkflowClaimedOutput,
  type WorkflowDeadLetterOutput,
  type WorkflowDeliveredOutput,
  type WorkflowEvent,
  type WorkflowEventType,
  type WorkflowFailedOutput,
  type WorkflowInitialInstance,
  type WorkflowInstance,
  type WorkflowOpenOutputAttempt,
  type WorkflowOutput,
  type WorkflowOutputAttemptFailed,
  type WorkflowOutputAttemptSucceeded,
  type WorkflowOutputClaim,
  type WorkflowOutputClaimCandidate,
  type WorkflowOutputClaimParams,
  type WorkflowOutputClaimRef,
  type WorkflowOutputConsumerCheckpoint,
  type WorkflowOutputConsumerCheckpointInput,
  type WorkflowOutputDeliveredParams,
  type WorkflowOutputDeliveryFailureParams,
  type WorkflowOutputInput,
  type WorkflowOutputListPendingParams,
  type WorkflowPendingActionableOutput,
  type WorkflowPendingOutput,
  type WorkflowPendingTerminalOutput,
  type WorkflowStatus,
  type WorkflowStorage,
  type WorkflowTerminalOutput,
  type WorkflowTerminalOutputInput,
  type WorkflowTransitionCommit,
  type WorkflowTransitionCommitResult,
  WorkflowTransitionConflictError,
  type WorkflowTransitionEventInput,
} from '@inkibra/workflow-api/type-workflow';
import { JsonValue } from '@inkibra/api-base/json-value';

/**
 * Rows the retention sweep reads per query: below the hosts' 1,000-row page
 * maximum, which a cell's read budget enforces. The sweep's row budget spans
 * many such pages and many sweeps.
 */
const RETENTION_SWEEP_PAGE = 500;

type DalWorkflowStorageOptions = {
  ensureCollectionOptions?: EnsureCollectionOptions;
  beforeMutation?: (tx: Transaction) => Promise<void>;
};

/**
 * Discriminates the constructor's join source. `Transaction` and `Driver`
 * are structurally close (both expose `get`/`insert`/`replace`/`find`/
 * `remove`) but only `Transaction` has `commit`/`rollback`/`isActive`.
 */
function isTransactionSource(
  source: Driver | Transaction,
): source is Transaction {
  return 'commit' in source;
}

type CommitAttempt =
  | { kind: 'committed'; result: WorkflowTransitionCommitResult }
  | { kind: 'conflict' };

/**
 * The output predicates, as pure functions over an output list.
 *
 * The class methods fetch matching rows and use these predicates to preserve
 * the domain union narrowing. Callers with an existing output list use the
 * same predicates directly.
 */
export function pickPendingActionableOutputs(
  outputs: WorkflowOutput[],
): WorkflowPendingActionableOutput[] {
  return outputs.filter(
    (output): output is WorkflowPendingActionableOutput =>
      output.kind === 'actionable' && output.status === 'pending',
  );
}

export function pickTerminalOutputsBySequence(
  outputs: WorkflowOutput[],
  params: { afterSequence?: number } = {},
): WorkflowTerminalOutput[] {
  return outputs
    .filter(
      (output): output is WorkflowTerminalOutput =>
        output.kind === 'terminal' &&
        (params.afterSequence === undefined ||
          output.sequence > params.afterSequence),
    )
    .sort(
      (left, right) =>
        left.sequence - right.sequence || left.id.localeCompare(right.id),
    );
}

/**
 * Document order, deliberately: `.find` over the caller's list rather than a
 * re-sort. Safe because `iterateOutputsForInstance` orders by the numeric
 * `sequence` column — ordering by `id` would sort 10 before 2.
 */
export function pickFirstTerminalOutputAfterSequence(
  outputs: WorkflowOutput[],
  afterSequence: number,
): WorkflowTerminalOutput | undefined {
  return outputs.find(
    (output): output is WorkflowTerminalOutput =>
      output.kind === 'terminal' && output.sequence > afterSequence,
  );
}

export function pickActionableOutputsAfterSequence(
  outputs: WorkflowOutput[],
  afterSequence: number,
): WorkflowActionableOutput[] {
  return outputs
    .filter(
      (output): output is WorkflowActionableOutput =>
        output.kind === 'actionable' && output.sequence > afterSequence,
    )
    .sort(
      (left, right) =>
        left.sequence - right.sequence || left.id.localeCompare(right.id),
    );
}

/**
 * Only a serialization failure earns a commit retry. Postgres reports those as
 * SQLSTATE 40001 (`could not serialize access`) and 40P01 (deadlock detected);
 * anything else is a real failure and must surface.
 *
 * Deliberately does NOT treat a CAS mismatch as retryable here: a CAS miss is
 * detected at the `replace`, never at `commit`. Including it would let a commit
 * failure that merely mentions the phrase be retried and then reported as
 * contention.
 */
function isRetryableCommitFailure(error: {
  code: string;
  message: string;
}): boolean {
  const message = error.message.toLowerCase();
  return (
    message.includes('could not serialize') ||
    message.includes('deadlock detected') ||
    message.includes('40001') ||
    message.includes('40p01')
  );
}

export class DalWorkflowStorage implements WorkflowStorage {
  private readonly driver?: Driver;
  private readonly tx?: Transaction;
  private readonly collection: WorkflowRuntimeCollectionHandles;
  private readonly logger: Logger;
  private readonly options: DalWorkflowStorageOptions;

  /**
   * `driver` constructs an ambient instance: each multi-row commit opens and
   * manages its own `serializable` transaction. Passing an already-open
   * `Transaction` (from `driver.beginTransaction()`) instead JOINS this
   * instance to it — construction is the only join point
   * (`dal-connection/collection-builder.ts:292`: "binding at construction is
   * the only way to join a transaction ... there is no per-call `tx`
   * option"). Every write a joined instance performs runs through the
   * caller's transaction; the caller — never this instance — commits or
   * rolls it back. See `DalWorkflowStorage.joinTransaction` for the
   * ergonomic entry point.
   */
  constructor(
    source: Driver | Transaction,
    logger: Logger,
    options: DalWorkflowStorageOptions = {},
  ) {
    if (isTransactionSource(source)) {
      this.tx = source;
      this.collection = workflowRuntimeCollection.bind(source).models;
    } else {
      this.driver = source;
      this.collection = workflowRuntimeCollection.bind(source).models;
    }
    this.logger = logger.child({ component: 'workflow-storage-dal' });
    this.options = options;
  }

  /**
   * Construct a storage instance joined to a caller's already-open
   * transaction. Named entry point for `new DalWorkflowStorage(tx, logger)`
   * so the join reads as intentional at call sites.
   */
  static joinTransaction(
    tx: Transaction,
    logger: Logger,
    options: DalWorkflowStorageOptions = {},
  ): DalWorkflowStorage {
    return new DalWorkflowStorage(tx, logger, options);
  }

  async initialize(): Promise<void> {
    if (!this.driver) {
      throw new Error(
        'DalWorkflowStorage joined to a transaction cannot initialize the collection; initialize an ambient instance first.',
      );
    }
    const isDev = process.env.NODE_ENV === 'development';
    await workflowRuntimeCollection.initialize(this.logger, this.driver, {
      createIfNotExists:
        this.options.ensureCollectionOptions?.createIfNotExists ?? isDev,
      strict: this.options.ensureCollectionOptions?.strict ?? true,
    });
  }

  async getAdmission(
    instanceId: string,
    eventId: WorkflowAdmissionEventId,
  ): Promise<WorkflowAdmissionDocument | null> {
    // Through a transaction, like every other read here: a direct read
    // refuses while any transaction is admitted in the cell, and other alarm
    // handlers run beside workflow jobs.
    const result = await this.withStorageTransaction((collection) =>
      collection.WORKFLOW_ADMISSION.get(
        this.logger,
        `workflow-admission:${encodeWorkflowIdentityComponent(instanceId)}${encodeWorkflowIdentityComponent(eventId)}`,
      ),
    );
    if (result.isErr())
      throw new Error(result.error.message, {
        cause: result.error,
      });
    const row = result.value.value?.value;
    if (row === undefined) return null;
    const validated = validateWorkflowAdmissionDocument(row);
    if (!validated.success)
      throw new Error('Stored admission receipt failed validation');
    return validated.data;
  }

  async insertAdmission(receipt: WorkflowAdmissionDocument): Promise<void> {
    await this.withStorageTransaction(async (collection, tx) => {
      await this.options.beforeMutation?.(tx);
      const result = await collection.WORKFLOW_ADMISSION.insert(
        this.logger,
        receipt,
      );
      if (result.isErr())
        throw new Error(result.error.message, {
          cause: result.error,
        });
    });
  }

  async getPendingAdmission(
    instanceId: string,
    eventName: string,
    token: WorkflowEventToken,
  ): Promise<WorkflowPendingAdmission | null> {
    const orderBy = [
      { field: 'arrivalSequence', direction: 'ASC' },
      { field: 'id', direction: 'ASC' },
    ] as const;
    let after:
      PageCursor<WorkflowAdmissionDocument, typeof orderBy> | undefined;
    do {
      // Through a transaction: a direct read refuses while any transaction
      // is admitted in the cell (production 10.2.0: inbound messages failed
      // here while voice maintenance ran beside the workflow job).
      const page = after;
      const result = await this.withStorageTransaction((collection) =>
        collection.WORKFLOW_ADMISSION.findPage(this.logger, {
          filter: {
            instanceId: { operator: Filter.Operators.EQUAL, value: instanceId },
            eventName: { operator: Filter.Operators.EQUAL, value: eventName },
            token: { operator: Filter.Operators.EQUAL, value: token },
            status: { operator: Filter.Operators.EQUAL, value: 'pending' },
          },
          orderBy,
          page: { size: 100, after: page },
        }),
      );
      if (result.isErr()) throw result.error;
      // Expiry is judged after the read, which may have waited its turn: a
      // receipt that expired meanwhile is not live.
      const now = new Date().toISOString();
      // Arrival order and expiration are independent. Walk bounded token-local
      // pages until the oldest live receipt; cleanup owns expired-row removal.
      for (const row of result.value.value.items) {
        if (row.expiresAt <= now) continue;
        const validated = validateWorkflowAdmissionDocument(row);
        if (!validated.success)
          throw new Error('Stored pending admission failed validation');
        return validated.data;
      }
      after = result.value.value.nextCursor;
    } while (after !== undefined);
    return null;
  }

  async nextAdmissionCleanupAt(): Promise<string | undefined> {
    return this.withStorageTransaction(async (collection) => {
      const result = await collection.WORKFLOW_ADMISSION.find(this.logger, {
        orderBy: { field: 'cleanupAt', direction: 'ASC' },
        limit: 1,
      });
      if (result.isErr())
        throw new Error(result.error.message, {
          cause: result.error,
        });
      return result.value.value[0]?.cleanupAt;
    });
  }

  async cleanupAdmissions(now: string, limit = 100): Promise<void> {
    if (!this.driver)
      throw new Error('Admission cleanup requires ambient workflow storage');
    const candidates = await this.withStorageTransaction(async (collection) => {
      const due = await collection.WORKFLOW_ADMISSION.find(this.logger, {
        filter: {
          cleanupAt: { operator: Filter.Operators.LESS_THAN, value: now },
        },
        orderBy: { field: 'cleanupAt', direction: 'ASC' },
        limit,
      });
      if (due.isErr()) throw new Error(due.error.message, { cause: due.error });
      if (due.value.value.length < limit) {
        const boundary = await collection.WORKFLOW_ADMISSION.find(this.logger, {
          filter: {
            cleanupAt: { operator: Filter.Operators.EQUAL, value: now },
          },
          limit: limit - due.value.value.length,
        });
        if (boundary.isErr())
          throw new Error(boundary.error.message, {
            cause: boundary.error,
          });
        due.value.value.push(...boundary.value.value);
      }
      return due.value.value;
    });
    for (const candidate of candidates) {
      const tx = await this.driver.beginTransaction({
        isolation: 'serializable',
      });
      const collection = workflowRuntimeCollection.bind(tx).models;
      try {
        const receipt = await collection.WORKFLOW_ADMISSION.get(
          this.logger,
          candidate.id,
        );
        if (receipt.isErr())
          throw new Error(receipt.error.message, {
            cause: receipt.error,
          });
        if (!receipt.value.value) continue;
        let row = receipt.value.value.value;
        const joined = DalWorkflowStorage.joinTransaction(tx, this.logger);
        const instance = await joined.getInstance(row.instanceId);
        if (row.status === 'pending' && row.expiresAt <= now) {
          row = { ...row, status: 'rejected', modified: now };
          if (
            instance &&
            (instance.status === 'running' || instance.status === 'waiting')
          ) {
            await joined.commitTransition({
              instanceId: row.instanceId,
              events: [
                {
                  eventType: 'event_admission_rejected',
                  payload: { eventId: row.eventId, reason: 'expired' },
                  timestamp: now,
                },
              ],
              now,
            });
          }
        }
        let cleanupAt = new Date(
          Date.parse(now) + row.retention.pendingEventMs,
        ).toISOString();
        let removeReceipt = false;
        if (!instance) {
          removeReceipt = row.status !== 'pending' && row.receiptUntil <= now;
          cleanupAt =
            row.status === 'pending' ? row.expiresAt : row.receiptUntil;
        } else if (
          instance.status !== 'running' &&
          instance.status !== 'waiting'
        ) {
          const pending = await collection.WORKFLOW_ADMISSION.count(
            this.logger,
            {
              filter: {
                instanceId: {
                  operator: Filter.Operators.EQUAL,
                  value: row.instanceId,
                },
                status: { operator: Filter.Operators.EQUAL, value: 'pending' },
              },
            },
          );
          if (pending.isErr())
            throw new Error(pending.error.message, {
              cause: pending.error,
            });
          const rejectedThisPass =
            receipt.value.value.value.status === 'pending' &&
            row.status === 'rejected'
              ? 1
              : 0;
          const unresolved = await collection.WORKFLOW_OUTPUT.count(
            this.logger,
            {
              filter: {
                instanceId: {
                  operator: Filter.Operators.EQUAL,
                  value: row.instanceId,
                },
                status: {
                  operator: Filter.Operators.IN,
                  values: ['pending', 'claimed', 'failed'],
                },
              },
            },
          );
          if (unresolved.isErr())
            throw new Error(unresolved.error.message, {
              cause: unresolved.error,
            });
          const deadLetters = await collection.WORKFLOW_OUTPUT.find(
            this.logger,
            {
              filter: {
                instanceId: {
                  operator: Filter.Operators.EQUAL,
                  value: row.instanceId,
                },
                status: {
                  operator: Filter.Operators.EQUAL,
                  value: 'dead_letter',
                },
              },
              orderBy: { field: 'outputModifiedAt', direction: 'DESC' },
              limit: 1,
            },
          );
          if (deadLetters.isErr())
            throw new Error(deadLetters.error.message, {
              cause: deadLetters.error,
            });
          const latestDeadLetter = deadLetters.value.value[0];
          const historyMs =
            instance.status === 'completed'
              ? row.retention.historyMs
              : Math.max(row.retention.historyMs, row.retention.failedMs);
          const historyDeadline = Date.parse(instance.modified) + historyMs;
          const historyUntil = new Date(
            latestDeadLetter === undefined
              ? historyDeadline
              : Math.max(
                  historyDeadline,
                  Date.parse(latestDeadLetter.outputModifiedAt) +
                    row.retention.failedMs,
                ),
          ).toISOString();
          if (
            unresolved.value.value <= instance.terminalOutputCount &&
            pending.value.value === rejectedThisPass &&
            row.status !== 'pending'
          ) {
            if (historyUntil > now) {
              cleanupAt = historyUntil;
            } else {
              // Ids only: removal never needs a history payload.
              const events = await collection.WORKFLOW_EVENT.select(
                this.logger,
                {
                  fields: ['id'],
                  filter: {
                    instanceId: {
                      operator: Filter.Operators.EQUAL,
                      value: row.instanceId,
                    },
                  },
                  limit,
                },
              );
              const outputs = await collection.WORKFLOW_OUTPUT.select(
                this.logger,
                {
                  fields: ['id'],
                  filter: {
                    instanceId: {
                      operator: Filter.Operators.EQUAL,
                      value: row.instanceId,
                    },
                  },
                  limit,
                },
              );
              if (events.isErr())
                throw new Error(events.error.message, {
                  cause: events.error,
                });
              if (outputs.isErr())
                throw new Error(outputs.error.message, {
                  cause: outputs.error,
                });
              for (const event of events.value.value) {
                const removed = await tx.remove(
                  this.logger,
                  WORKFLOW_COLLECTION,
                  event.id,
                );
                if (removed.isErr())
                  throw new Error(removed.error.message, {
                    cause: removed.error,
                  });
              }
              for (const output of outputs.value.value) {
                // Checkpoints carry no populated `instanceId`; they are keyed
                // by output, and go before it: a later run under the same id
                // reuses the output id.
                const checkpoints =
                  await collection.WORKFLOW_CONSUMER_CHECKPOINT.select(
                    this.logger,
                    {
                      fields: ['id'],
                      filter: {
                        outputId: {
                          operator: Filter.Operators.EQUAL,
                          value: output.id,
                        },
                      },
                      limit: Infinity,
                    },
                  );
                if (checkpoints.isErr())
                  throw new Error(checkpoints.error.message, {
                    cause: checkpoints.error,
                  });
                for (const id of [
                  ...checkpoints.value.value.map((checkpoint) => checkpoint.id),
                  output.id,
                ]) {
                  const removed = await tx.remove(
                    this.logger,
                    WORKFLOW_COLLECTION,
                    id,
                  );
                  if (removed.isErr())
                    throw new Error(removed.error.message, {
                      cause: removed.error,
                    });
                }
              }
              if (
                events.value.value.length < limit &&
                outputs.value.value.length < limit
              ) {
                const retained = await collection.WORKFLOW_ADMISSION.count(
                  this.logger,
                  {
                    filter: {
                      instanceId: {
                        operator: Filter.Operators.EQUAL,
                        value: row.instanceId,
                      },
                      receiptUntil: {
                        operator: Filter.Operators.GREATER_THAN,
                        value: now,
                      },
                    },
                  },
                );
                if (retained.isErr())
                  throw new Error(retained.error.message, {
                    cause: retained.error,
                  });
                if (retained.value.value === 0) {
                  const removed = await tx.remove(
                    this.logger,
                    WORKFLOW_COLLECTION,
                    instance.id,
                  );
                  if (removed.isErr())
                    throw new Error(removed.error.message, {
                      cause: removed.error,
                    });
                }
                removeReceipt = row.receiptUntil <= now;
                cleanupAt = row.receiptUntil;
              } else cleanupAt = now;
            }
          }
        } else if (row.status === 'pending') cleanupAt = row.expiresAt;
        // Physical removal: a soft delete would leave every expired
        // receipt and its history behind as a tombstone (#1469).
        const updated = removeReceipt
          ? await tx.remove(this.logger, WORKFLOW_COLLECTION, row.id)
          : await collection.WORKFLOW_ADMISSION.replace(this.logger, {
              ...row,
              cleanupAt,
            });
        if (updated.isErr())
          throw new Error(updated.error.message, {
            cause: updated.error,
          });
        const committed = await tx.commit();
        if (committed.isErr())
          throw new Error(committed.error.message, {
            cause: committed.error,
          });
      } finally {
        await this.rollbackQuietly(
          tx,
          candidate.instanceId,
          'admission-cleanup',
        );
      }
    }
  }

  /**
   * Terminal instances without a retention deadline (terminal before their
   * contract declared retention), at most `limit`, for the cell to give one.
   * Reads terminal rows by status; rows already carrying a deadline leave
   * through the sweep, so the scan stays near the retained window. `after`
   * moves past rows the cell cannot give a deadline, so they do not hold the
   * rest back.
   */
  async listUnretainedTerminalInstances(
    limit = 100,
    /** Per status, the last id a previous batch passed over without a deadline. */
    after: Partial<Record<'completed' | 'failed' | 'cancelled', string>> = {},
  ): Promise<
    Pick<
      WorkflowInstance<JsonValue>,
      'id' | 'workflowName' | 'version' | 'status' | 'modified'
    >[]
  > {
    const found: Pick<
      WorkflowInstance<JsonValue>,
      'id' | 'workflowName' | 'version' | 'status' | 'modified'
    >[] = [];
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      if (found.length >= limit) break;
      const result = await this.withStorageTransaction((collection) =>
        collection.WORKFLOW_INSTANCE.select(this.logger, {
          fields: [
            'id',
            'workflowName',
            'workflowVersion',
            'status',
            'modified',
          ],
          filter: {
            status: { operator: Filter.Operators.EQUAL, value: status },
            ...(after[status] === undefined
              ? {}
              : {
                  id: {
                    operator: Filter.Operators.GREATER_THAN,
                    value: after[status],
                  },
                }),
          },
          refine: { retainUntil: { operator: Filter.Operators.IS_NULL } },
          orderBy: { field: 'id', direction: 'ASC' },
          limit: limit - found.length,
        }),
      );
      if (result.isErr()) throw result.error;
      for (const row of result.value.value)
        found.push({
          id: row.id,
          workflowName: row.workflowName,
          version: row.workflowVersion,
          status: row.status,
          modified: row.modified,
        });
    }
    return found;
  }

  /** The earliest time a terminal instance becomes removable, if any. */
  async nextRetentionAt(): Promise<string | undefined> {
    const result = await this.withStorageTransaction((collection) =>
      collection.WORKFLOW_INSTANCE.select(this.logger, {
        // The retention index, not a scan of every instance.
        sqliteIndexSelection: 'declared',
        fields: ['retainUntil'],
        filter: {
          retainUntil: {
            operator: Filter.Operators.GREATER_THAN,
            value: '',
          },
        },
        orderBy: { field: 'retainUntil', direction: 'ASC' },
        limit: 1,
      }),
    );
    if (result.isErr()) throw result.error;
    return result.value.value[0]?.retainUntil;
  }

  /**
   * Removes terminal instances whose retention has elapsed, with their events,
   * outputs and checkpoints. Instances holding admission receipts are left to
   * `cleanupAdmissions`, which owns their receipts' lifetime; instances with
   * undelivered actionable outputs are kept until those settle.
   */
  async cleanupRetainedInstances(
    now: string,
    limit = 100,
    rowBudget = 5000,
  ): Promise<number> {
    if (!this.driver)
      throw new Error('Retention cleanup requires ambient workflow storage');
    const due = await this.withStorageTransaction(async (collection) => {
      const result = await collection.WORKFLOW_INSTANCE.select(this.logger, {
        sqliteIndexSelection: 'declared',
        fields: ['id'],
        filter: {
          retainUntil: { operator: Filter.Operators.LESS_THAN, value: now },
        },
        orderBy: { field: 'retainUntil', direction: 'ASC' },
        limit,
      });
      if (result.isErr()) throw result.error;
      return result.value.value;
    });
    let removed = 0;
    // Rows removed this sweep: a long-retired history leaves over many sweeps.
    let spent = 0;
    for (const candidate of due) {
      if (spent >= rowBudget) break;
      const childLimit = rowBudget - spent;
      const tx = await this.driver.beginTransaction({
        isolation: 'serializable',
      });
      const collection = workflowRuntimeCollection.bind(tx).models;
      try {
        const current = await collection.WORKFLOW_INSTANCE.get(
          this.logger,
          candidate.id,
        );
        if (current.isErr()) throw current.error;
        const row = current.value.value;
        if (!row) continue;
        const instance = decodeInstanceDocument(row.value);
        if (instance.retainUntil === undefined || instance.retainUntil > now)
          continue;
        if (
          instance.status !== 'completed' &&
          instance.status !== 'failed' &&
          instance.status !== 'cancelled'
        ) {
          // Only a terminal instance has a retention deadline. Clear a stray
          // one: left in place, it would stay due and wake the cell forever.
          const cleared = await collection.WORKFLOW_INSTANCE.replace(
            this.logger,
            encodeInstance({ ...instance, retainUntil: undefined }),
            { cas: row.cas },
          );
          if (cleared.isErr()) throw cleared.error;
          const committed = await tx.commit();
          if (committed.isErr())
            throw new Error(committed.error.message, {
              cause: committed.error,
            });
          continue;
        }
        const byInstance = {
          instanceId: { operator: Filter.Operators.EQUAL, value: instance.id },
        } as const;
        // The latest receipt: until it expires the instance is not this
        // sweep's to remove.
        const receipts = await collection.WORKFLOW_ADMISSION.find(this.logger, {
          filter: byInstance,
          orderBy: { field: 'receiptUntil', direction: 'DESC' },
          limit: 1,
        });
        if (receipts.isErr()) throw receipts.error;
        const unsettled = await collection.WORKFLOW_OUTPUT.find(this.logger, {
          filter: {
            ...byInstance,
            'output.kind': {
              operator: Filter.Operators.EQUAL,
              value: 'actionable',
            },
            status: {
              operator: Filter.Operators.IN,
              values: ['pending', 'claimed', 'failed'],
            },
          },
          limit: 1,
        });
        if (unsettled.isErr()) throw unsettled.error;
        if (
          receipts.value.value.length > 0 ||
          unsettled.value.value.length > 0
        ) {
          // Not this sweep's to remove (yet): stop selecting it until later.
          // It keeps a deadline, so the backfill of instances without one
          // does not take it up again: its latest receipt's expiry, or an
          // hour while an output is unsettled.
          const latestReceipt = receipts.value.value[0]?.receiptUntil;
          const hourLater = new Date(
            Date.parse(now) + 60 * 60 * 1000,
          ).toISOString();
          const deferred = await collection.WORKFLOW_INSTANCE.replace(
            this.logger,
            encodeInstance({
              ...instance,
              retainUntil:
                latestReceipt !== undefined && latestReceipt > now
                  ? latestReceipt
                  : hourLater,
            }),
            { cas: row.cas },
          );
          if (deferred.isErr()) throw deferred.error;
        } else {
          // Outputs (with the checkpoints keyed to them) and events leave in
          // budgeted batches; the instance row goes only once none remain.
          const outputLimit = Math.min(childLimit, RETENTION_SWEEP_PAGE);
          const outputs = await collection.WORKFLOW_OUTPUT.select(this.logger, {
            fields: ['id'],
            filter: byInstance,
            limit: outputLimit,
          });
          if (outputs.isErr()) throw outputs.error;
          let complete = outputs.value.value.length < outputLimit;
          const remove = async (id: string) => {
            const deleted = await tx.remove(
              this.logger,
              WORKFLOW_COLLECTION,
              id,
            );
            if (deleted.isErr()) throw deleted.error;
            spent += 1;
          };
          for (const output of outputs.value.value) {
            // Checkpoints carry no populated `instanceId`; they are keyed by output.
            const checkpoints =
              await collection.WORKFLOW_CONSUMER_CHECKPOINT.select(
                this.logger,
                {
                  fields: ['id'],
                  filter: {
                    outputId: {
                      operator: Filter.Operators.EQUAL,
                      value: output.id,
                    },
                  },
                  limit: Infinity,
                },
              );
            if (checkpoints.isErr()) throw checkpoints.error;
            for (const checkpoint of checkpoints.value.value)
              await remove(checkpoint.id);
            await remove(output.id);
          }
          const eventLimit = Math.min(
            Math.max(1, rowBudget - spent),
            RETENTION_SWEEP_PAGE,
          );
          const events = await collection.WORKFLOW_EVENT.select(this.logger, {
            fields: ['id'],
            filter: byInstance,
            limit: eventLimit,
          });
          if (events.isErr()) throw events.error;
          for (const event of events.value.value) await remove(event.id);
          if (events.value.value.length === eventLimit) complete = false;
          if (complete) {
            // Removed outright, like its history: a tombstone would hold the
            // id, and a per-owner instance is started again under that id.
            await remove(instance.id);
            removed += 1;
          }
        }
        const committed = await tx.commit();
        if (committed.isErr())
          throw new Error(committed.error.message, { cause: committed.error });
      } finally {
        await this.rollbackQuietly(tx, candidate.id, 'retention-cleanup');
      }
    }
    return removed;
  }

  async getInstance(
    instanceId: string,
  ): Promise<WorkflowInstance<JsonValue> | null> {
    return this.withStorageTransaction(async (collection) => {
      const result = await collection.WORKFLOW_INSTANCE.get(
        this.logger,
        instanceId,
      );
      if (result.isErr()) {
        throw new Error(`Failed to get workflow instance: ${instanceId}`);
      }
      const document = result.value.value?.value;
      if (!document || document.type !== WORKFLOW_INSTANCE_TYPE) {
        return null;
      }
      return decodeInstanceDocument(document);
    });
  }

  /**
   * Creates the instance row and, atomically with it, any events the creation
   * itself produces.
   *
   * `initialEvents` is not a convenience. Before the flip, a creation event
   * lived inside the instance document, so instance-and-event were one INSERT
   * and could not come apart. Normalizing the rows split them, and a caller
   * doing `saveInstance()` then `commitTransition()` has two transactions with
   * a crash window between: the instance persists as `running` with
   * `nextEventSequence: 1` and no creation event, and the duplicate-recovery
   * path then adopts that row forever, so the event never appears. Passing the
   * events here closes that window by putting them in the same transaction.
   */
  async saveInstance(
    instance: WorkflowInitialInstance<JsonValue>,
    initialEvents: readonly WorkflowTransitionEventInput[] = [],
  ): Promise<WorkflowInstance<JsonValue>> {
    const now = instance.created;
    const candidate: WorkflowInstance<JsonValue> = {
      ...instance,
      nextEventSequence: 1 + initialEvents.length,
      nextOutputSequence: 1,
      priorLives: 0,
      terminalOutputCount: 0,
      lock: undefined,
      modified: instance.modified ?? now,
    };
    const document = encodeInstance(candidate);

    if (initialEvents.length === 0) {
      await this.withStorageTransaction(async (collection, tx) => {
        await this.options.beforeMutation?.(tx);
        const result = await this.insertOverTombstone(collection, document);
        if (result.isErr()) {
          throw new Error(
            `Failed to save workflow instance ${instance.id}: ${result.error.code} ${result.error.message}`,
            { cause: result.error },
          );
        }
      });
      return decodeInstanceDocument(document);
    }

    // Joined callers already have a transaction; they own commit/rollback.
    if (this.tx) {
      await this.options.beforeMutation?.(this.tx);
      await this.insertInstanceWithEvents(
        this.collection,
        document,
        initialEvents,
      );
      return decodeInstanceDocument(document);
    }
    if (!this.driver) {
      throw new Error(
        'DalWorkflowStorage has neither a driver nor a transaction',
      );
    }
    const tx = await this.driver.beginTransaction({
      isolation: 'serializable',
    });
    try {
      await this.options.beforeMutation?.(tx);
      await this.insertInstanceWithEvents(
        workflowRuntimeCollection.bind(tx).models,
        document,
        initialEvents,
      );
    } catch (error) {
      await this.rollbackQuietly(tx, instance.id, 'threw');
      throw error;
    }
    const committed = await tx.commit();
    if (committed.isErr()) {
      await this.rollbackQuietly(tx, instance.id, 'commit-failed');
      throw new Error(
        `Failed to commit workflow instance creation for ${instance.id}: ${committed.error.code} ${committed.error.message}`,
        { cause: committed.error },
      );
    }
    return decodeInstanceDocument(document);
  }

  /**
   * Inserts a new instance row. A soft-deleted row under the same id (left by
   * retention sweeps before they removed instances outright) is taken over:
   * restored and replaced in this transaction, so the id can start again.
   */
  private async insertOverTombstone(
    collection: WorkflowRuntimeCollectionHandles,
    document: WorkflowInstanceDocument,
  ) {
    const prior = await collection.WORKFLOW_INSTANCE.get(
      this.logger,
      document.id,
      { includeDeleted: true },
    );
    if (prior.isErr()) return prior;
    const tombstone = prior.value.value;
    if (tombstone === undefined)
      return collection.WORKFLOW_INSTANCE.insert(this.logger, document);
    const live = await collection.WORKFLOW_INSTANCE.exists(
      this.logger,
      document.id,
    );
    if (live.isErr()) return live;
    // A live row with this id is a real conflict: let the insert report it.
    if (live.value.value)
      return collection.WORKFLOW_INSTANCE.insert(this.logger, document);
    const restored = await collection.WORKFLOW_INSTANCE.restore(
      this.logger,
      document.id,
      { cas: tombstone.cas },
    );
    if (restored.isErr()) return restored;
    return collection.WORKFLOW_INSTANCE.replace(this.logger, document, {
      cas: restored.value.value.cas,
    });
  }

  private async insertInstanceWithEvents(
    collection: WorkflowRuntimeCollectionHandles,
    document: WorkflowInstanceDocument,
    initialEvents: readonly WorkflowTransitionEventInput[],
  ): Promise<void> {
    const result = await this.insertOverTombstone(collection, document);
    if (result.isErr()) {
      throw new Error(
        `Failed to save workflow instance ${document.id}: ${result.error.code} ${result.error.message}`,
        { cause: result.error },
      );
    }
    let sequence = 1;
    for (const event of initialEvents) {
      const eventDocument = encodeEvent(
        buildEvent(document.id, event, sequence),
      );
      const inserted = await collection.WORKFLOW_EVENT.insert(
        this.logger,
        eventDocument,
      );
      if (inserted.isErr()) {
        throw new Error(
          `Failed to save initial workflow event ${eventDocument.id}: ${inserted.error.code} ${inserted.error.message}`,
          { cause: inserted.error },
        );
      }
      sequence += 1;
    }
  }

  /**
   * Writes the instance UPDATE and the new event/output INSERTs in one
   * transaction (`workflow-storage-rows-over-aggregate` Phase 3). Joined
   * instances (`this.tx` set) run this once, through the caller's
   * transaction, and never retry — the caller owns commit/rollback. Ambient
   * instances open and retry their own `serializable` transaction on
   * conflict, up to `maxAttempts`, mirroring the old CAS-retry ceiling.
   */
  /**
   * Roll back without letting the rollback outcome overwrite the reason we are
   * rolling back. `Transaction.rollback` returns a `Result` — it does NOT throw
   * on failure — so an unchecked `await tx.rollback()` discards
   * `txRollbackFailed` silently; the driver has already marked the transaction
   * inactive by then, so nothing downstream notices either. A throwing adapter
   * is also possible, hence the try/catch around the Result check.
   *
   * Deliberately does not rethrow: the caller either has a real error to
   * surface or is retrying a CAS conflict, and neither should be replaced by a
   * cleanup failure. It is logged at warn with the reason so an operator can
   * see a transaction that may not have unwound.
   */
  private async rollbackQuietly(
    tx: Transaction,
    instanceId: WorkflowInstance<JsonValue>['id'] | undefined,
    reason:
      | 'cas-conflict'
      | 'commit-failed'
      | 'threw'
      | 'admission-cleanup'
      | 'retention-cleanup',
  ): Promise<void> {
    if (!tx.isActive) {
      return;
    }
    try {
      const rolledBack = await tx.rollback();
      if (rolledBack.isErr()) {
        this.logger.warn('workflow transition rollback failed', {
          instanceId,
          reason,
          code: rolledBack.error.code,
          message: rolledBack.error.message,
        });
      }
    } catch (rollbackError) {
      this.logger.warn('workflow transition rollback threw', {
        instanceId,
        reason,
        rollbackError,
      });
    }
  }
  private async withStorageTransaction<T>(
    operation: (
      collection: WorkflowRuntimeCollectionHandles,
      tx: Transaction,
    ) => Promise<T>,
  ): Promise<T> {
    if (this.tx) {
      return operation(this.collection, this.tx);
    }
    if (!this.driver) {
      throw new Error(
        'DalWorkflowStorage has neither a driver nor a transaction',
      );
    }
    const tx = await this.driver.beginTransaction();
    try {
      const result = await operation(
        workflowRuntimeCollection.bind(tx).models,
        tx,
      );
      const committed = await tx.commit();
      if (committed.isErr()) {
        await this.rollbackQuietly(tx, undefined, 'commit-failed');
        throw new Error(
          `Failed to commit workflow storage operation: ${committed.error.code} ${committed.error.message}`,
          { cause: committed.error },
        );
      }
      return result;
    } catch (error) {
      await this.rollbackQuietly(tx, undefined, 'threw');
      throw error;
    }
  }
  private async withStorageResult<T, E>(
    operation: (
      collection: WorkflowRuntimeCollectionHandles,
    ) => Promise<Result<T, E>>,
  ): Promise<Result<T, E>> {
    if (this.tx) {
      return operation(this.collection);
    }
    if (!this.driver) {
      throw new Error(
        'DalWorkflowStorage has neither a driver nor a transaction',
      );
    }
    const tx = await this.driver.beginTransaction();
    try {
      const result = await operation(workflowRuntimeCollection.bind(tx).models);
      if (result.isErr()) {
        await this.rollbackQuietly(tx, undefined, 'threw');
        return result;
      }
      const committed = await tx.commit();
      if (committed.isErr()) {
        throw new Error(
          `Failed to commit workflow storage operation: ${committed.error.code} ${committed.error.message}`,
          { cause: committed.error },
        );
      }
      return result;
    } catch (error) {
      await this.rollbackQuietly(tx, undefined, 'threw');
      throw error;
    }
  }

  async commitTransition(
    commit: WorkflowTransitionCommit,
  ): Promise<WorkflowTransitionCommitResult> {
    if (this.tx) {
      const attempt = await this.tryCommitTransition(
        this.collection,
        commit,
        this.tx,
      );
      if (attempt.kind === 'conflict') {
        throw new WorkflowTransitionConflictError(commit.instanceId);
      }
      return attempt.result;
    }
    if (!this.driver) {
      throw new Error(
        'DalWorkflowStorage has neither a driver nor a transaction',
      );
    }
    const driver = this.driver;
    const maxAttempts = 5;
    for (
      let attemptNumber = 1;
      attemptNumber <= maxAttempts;
      attemptNumber += 1
    ) {
      const tx = await driver.beginTransaction({ isolation: 'serializable' });
      try {
        const attempt = await this.tryCommitTransition(
          workflowRuntimeCollection.bind(tx).models,
          commit,
          tx,
        );
        if (attempt.kind === 'conflict') {
          await this.rollbackQuietly(tx, commit.instanceId, 'cas-conflict');
          continue;
        }
        const committed = await tx.commit();
        if (committed.isErr()) {
          await this.rollbackQuietly(tx, commit.instanceId, 'commit-failed');
          // Same distinction as the replace above: only a serialization
          // conflict earns a retry. Discarding the Err here made every commit
          // failure look like contention.
          if (!isRetryableCommitFailure(committed.error)) {
            throw new Error(
              `Failed to commit workflow transition for ${commit.instanceId}: ${committed.error.code} ${committed.error.message}`,
              { cause: committed.error },
            );
          }
          continue;
        }
        return attempt.result;
      } catch (error) {
        await this.rollbackQuietly(tx, commit.instanceId, 'threw');
        throw error;
      }
    }
    throw new WorkflowTransitionConflictError(commit.instanceId);
  }

  /**
   * The whole SQL trace for a transition: one `get` (current instance), one
   * `replace` (instance UPDATE), N `insert`s (events), M `insert`s
   * (outputs) — never a SELECT against event/output history, never a
   * partition-wide fetch (a restart from terminal also retires the earlier
   * runs' rows, selecting their ids only). Sequence allocation (`nextEventSequence` /
   * `nextOutputSequence`) and the lives-counting invariant check
   * (`assertAggregateInvariants`) both use only the current instance row's
   * bounded fields plus this commit's own in-memory inputs.
   */
  private async tryCommitTransition(
    collection: WorkflowRuntimeCollectionHandles,
    commit: WorkflowTransitionCommit,
    tx: Transaction,
  ): Promise<CommitAttempt> {
    const getResult = await collection.WORKFLOW_INSTANCE.get(
      this.logger,
      commit.instanceId,
    );
    if (getResult.isErr()) {
      throw new Error(
        `Failed to fetch workflow instance: ${commit.instanceId}`,
      );
    }
    const existing = getResult.value.value;
    if (!existing?.value || existing.value.type !== WORKFLOW_INSTANCE_TYPE) {
      throw new Error(`Workflow instance not found: ${commit.instanceId}`);
    }
    const current = decodeInstanceDocument(existing.value);
    if (
      commit.expectedLockExecutionId &&
      current.lock?.executionId !== commit.expectedLockExecutionId
    ) {
      throw new Error(`Workflow instance lock lost: ${commit.instanceId}`);
    }
    const restartFromTerminal =
      commit.allowRestartFromTerminal === true &&
      commit.updates?.status === 'running';
    const currentIsTerminal =
      current.status === 'completed' ||
      current.status === 'failed' ||
      current.status === 'cancelled';
    if (restartFromTerminal && !currentIsTerminal) {
      return {
        kind: 'committed',
        result: {
          instance: validateInstance(current),
          events: [],
          outputs: [],
        },
      };
    }
    if (currentIsTerminal && !restartFromTerminal) {
      throw new Error(
        `Cannot append workflow transition after terminal status: ${commit.instanceId}`,
      );
    }
    const now = commit.now ?? new Date().toISOString();
    const startSequence = current.nextEventSequence;
    const events = commit.events.map((event, index) =>
      buildEvent(commit.instanceId, event, startSequence + index),
    );
    const actionableOutputs = (commit.outputs ?? []).map((output, index) =>
      createOutput(current, output, current.nextOutputSequence + index, now),
    );
    const terminalOutputs =
      'terminalOutput' in commit && commit.terminalOutput
        ? [
            createOutput(
              current,
              commit.terminalOutput,
              current.nextOutputSequence + actionableOutputs.length,
              now,
            ),
          ]
        : [];
    const outputs = [...actionableOutputs, ...terminalOutputs];
    const updates = commit.updates ?? {};
    const mergedStatus = updates.status ?? current.status;
    if (mergedStatus === 'completed') {
      const pending = await collection.WORKFLOW_ADMISSION.find(this.logger, {
        filter: {
          instanceId: {
            operator: Filter.Operators.EQUAL,
            value: commit.instanceId,
          },
          status: { operator: Filter.Operators.EQUAL, value: 'pending' },
        },
        limit: 1,
      });
      if (pending.isErr())
        throw new Error(pending.error.message, {
          cause: pending.error,
        });
      if (pending.value.value.length > 0) {
        throw new WorkflowPendingAdmissionsError(commit.instanceId);
      }
    }
    if (
      'consumeAdmissionId' in commit &&
      commit.consumeAdmissionId !== undefined
    ) {
      const admission = await collection.WORKFLOW_ADMISSION.get(
        this.logger,
        commit.consumeAdmissionId,
      );
      if (admission.isErr())
        throw new Error(admission.error.message, {
          cause: admission.error,
        });
      const row = admission.value.value;
      if (
        !row ||
        row.value.instanceId !== commit.instanceId ||
        row.value.status !== 'pending' ||
        row.value.expiresAt <= now
      ) {
        return { kind: 'conflict' };
      }
      await this.options.beforeMutation?.(tx);
      const consumed = await collection.WORKFLOW_ADMISSION.replace(
        this.logger,
        {
          ...row.value,
          status: 'consumed',
          modified: now,
          cleanupAt: row.value.receiptUntil,
        },
        { cas: row.cas },
      );
      if (consumed.isErr())
        throw new Error(consumed.error.message, {
          cause: consumed.error,
        });
    }
    assertTerminalOutputInvariant(commit.instanceId, mergedStatus, outputs);
    const nextPriorLives = current.priorLives + (restartFromTerminal ? 1 : 0);
    const nextTerminalOutputCount =
      current.terminalOutputCount + terminalOutputs.length;
    assertAggregateInvariants({
      instanceId: commit.instanceId,
      currentStatus: current.status,
      mergedStatus,
      restartFromTerminal,
      priorLives: current.priorLives,
      terminalOutputCount: current.terminalOutputCount,
      nextPriorLives,
      nextTerminalOutputCount,
      terminalOutputsThisCommit: terminalOutputs.length,
    });
    const merged: WorkflowInstance<JsonValue> = {
      ...current,
      ...updates,
      ...('retainUntil' in commit && commit.retainUntil !== undefined
        ? { retainUntil: commit.retainUntil }
        : {}),
      nextEventSequence: startSequence + events.length,
      nextOutputSequence: current.nextOutputSequence + outputs.length,
      priorLives: nextPriorLives,
      terminalOutputCount: nextTerminalOutputCount,
      modified: now,
    };
    if (
      !('consumeAdmissionId' in commit) ||
      commit.consumeAdmissionId === undefined
    ) {
      await this.options.beforeMutation?.(tx);
    }
    const replaceResult = await collection.WORKFLOW_INSTANCE.replace(
      this.logger,
      encodeInstance(merged),
      { cas: existing.cas },
    );
    if (replaceResult.isErr()) {
      // Two things are retryable here, and the difference matters in both
      // directions. A CAS miss is a concurrent-writer conflict. So is a
      // SERIALIZABLE serialization failure raised by the statement itself:
      // Postgres can report `40001` from the `INSERT ... ON CONFLICT DO UPDATE`
      // rather than from `COMMIT`, and treating that as permanent turns
      // ordinary contention into a hard failure that skips the retry loop
      // entirely. Anything else IS a backend failure and must not be laundered
      // into a conflict — retrying it burns the attempt budget and then reports
      // WorkflowTransitionConflictError for what was really a write error.
      if (
        !isDbCasConflict(replaceResult.error) &&
        !isRetryableCommitFailure(replaceResult.error)
      ) {
        throw new Error(
          `Failed to replace workflow instance ${commit.instanceId}: ${replaceResult.error.code} ${replaceResult.error.message}`,
          { cause: replaceResult.error },
        );
      }
      return { kind: 'conflict' };
    }
    if (
      mergedStatus === 'completed' ||
      mergedStatus === 'failed' ||
      mergedStatus === 'cancelled'
    ) {
      const admissions = await collection.WORKFLOW_ADMISSION.find(this.logger, {
        filter: {
          instanceId: {
            operator: Filter.Operators.EQUAL,
            value: commit.instanceId,
          },
        },
        limit: 1,
      });
      if (admissions.isErr())
        throw new Error(admissions.error.message, {
          cause: admissions.error,
        });
      const receipt = admissions.value.value[0];
      if (receipt) {
        const cleanupAt =
          receipt.status === 'pending'
            ? receipt.expiresAt
            : new Date(
                Date.parse(now) +
                  (mergedStatus === 'completed'
                    ? receipt.retention.historyMs
                    : Math.max(
                        receipt.retention.historyMs,
                        receipt.retention.failedMs,
                      )),
              ).toISOString();
        const scheduled = await collection.WORKFLOW_ADMISSION.replace(
          this.logger,
          { ...receipt, cleanupAt },
        );
        if (scheduled.isErr())
          throw new Error(scheduled.error.message, {
            cause: scheduled.error,
          });
      }
    }
    if (restartFromTerminal)
      await this.retirePriorRuns(
        collection,
        tx,
        commit.instanceId,
        startSequence,
      );
    for (const event of events) {
      const insertResult = await collection.WORKFLOW_EVENT.insert(
        this.logger,
        encodeEvent(event),
      );
      if (insertResult.isErr()) {
        // Same reasoning as the replace above: a serialization failure from the
        // INSERT is contention, so hand it back as a conflict for the retry
        // loop instead of reporting it as a permanent write failure.
        if (isRetryableCommitFailure(insertResult.error)) {
          return { kind: 'conflict' };
        }
        throw new Error(
          `Failed to insert workflow event ${event.id}: ${insertResult.error.code} ${insertResult.error.message}`,
          { cause: insertResult.error },
        );
      }
    }
    for (const output of outputs) {
      const insertResult = await collection.WORKFLOW_OUTPUT.insert(
        this.logger,
        encodeOutput(output),
      );
      if (insertResult.isErr()) {
        if (isRetryableCommitFailure(insertResult.error)) {
          return { kind: 'conflict' };
        }
        throw new Error(
          `Failed to insert workflow output ${output.id}: ${insertResult.error.code} ${insertResult.error.message}`,
          { cause: insertResult.error },
        );
      }
    }
    return {
      kind: 'committed',
      result: {
        instance: validateInstance(merged),
        events,
        outputs: actionableOutputs,
      },
    };
  }

  /**
   * A restart begins a new run under the same id; the runs before it are
   * history no reader needs. Removes their events, their delivered or
   * dead-lettered actionable outputs (with those outputs' checkpoints) and
   * every terminal output but the latest, by id, never reading a payload, so
   * a history of any size leaves without spending the read budget on it. The
   * previous run's terminal output stays as its evidence; outputs still being
   * delivered stay until a later restart or retention removes them. At most
   * `limit` rows leave per restart; what remains is never read.
   */
  private async retirePriorRuns(
    collection: WorkflowRuntimeCollectionHandles,
    tx: Transaction,
    instanceId: WorkflowInstance<JsonValue>['id'],
    beforeSequence: WorkflowEvent['sequence'],
    // Below the hosts' page maximum (1,000) with room for the kept output.
    limit = 500,
  ): Promise<void> {
    const byInstance = {
      instanceId: { operator: Filter.Operators.EQUAL, value: instanceId },
    } as const;
    let budget = limit;
    const remove = async (id: string) => {
      const removed = await tx.remove(this.logger, WORKFLOW_COLLECTION, id);
      if (removed.isErr())
        throw new Error(
          `Retiring earlier runs of ${instanceId} failed: ${removed.error.message}`,
          {
            cause: removed.error,
          },
        );
      budget -= 1;
    };
    const removeOutput = async (id: string) => {
      const checkpoints = await collection.WORKFLOW_CONSUMER_CHECKPOINT.select(
        this.logger,
        {
          fields: ['id'],
          filter: { outputId: { operator: Filter.Operators.EQUAL, value: id } },
          limit: Infinity,
        },
      );
      if (checkpoints.isErr())
        throw new Error(
          `Retiring earlier runs of ${instanceId} failed: ${checkpoints.error.message}`,
          {
            cause: checkpoints.error,
          },
        );
      for (const checkpoint of checkpoints.value.value)
        await remove(checkpoint.id);
      await remove(id);
    };
    const terminal = await collection.WORKFLOW_OUTPUT.select(this.logger, {
      fields: ['id'],
      filter: {
        ...byInstance,
        'output.kind': { operator: Filter.Operators.EQUAL, value: 'terminal' },
      },
      orderBy: { field: 'sequence', direction: 'DESC' },
      limit: budget + 1,
    });
    if (terminal.isErr())
      throw new Error(
        `Retiring earlier runs of ${instanceId} failed: ${terminal.error.message}`,
        {
          cause: terminal.error,
        },
      );
    for (const output of terminal.value.value.slice(1)) {
      if (budget <= 0) return;
      await removeOutput(output.id);
    }
    const actionable = await collection.WORKFLOW_OUTPUT.select(this.logger, {
      fields: ['id', 'readiness'],
      filter: {
        ...byInstance,
        'output.kind': {
          operator: Filter.Operators.EQUAL,
          value: 'actionable',
        },
      },
      orderBy: { field: 'sequence', direction: 'ASC' },
      limit: budget,
    });
    if (actionable.isErr())
      throw new Error(
        `Retiring earlier runs of ${instanceId} failed: ${actionable.error.message}`,
        {
          cause: actionable.error,
        },
      );
    for (const output of actionable.value.value) {
      if (budget <= 0) return;
      if (output.readiness === 'settled') await removeOutput(output.id);
    }
    if (budget <= 0) return;
    const events = await collection.WORKFLOW_EVENT.select(this.logger, {
      fields: ['id'],
      filter: {
        ...byInstance,
        sequence: {
          operator: Filter.Operators.LESS_THAN,
          value: beforeSequence,
        },
      },
      orderBy: { field: 'sequence', direction: 'ASC' },
      limit: budget,
    });
    if (events.isErr())
      throw new Error(
        `Retiring earlier runs of ${instanceId} failed: ${events.error.message}`,
        {
          cause: events.error,
        },
      );
    for (const event of events.value.value) await remove(event.id);
  }

  async lockInstance(
    instanceId: string,
    executionId: string,
    leaseDurationMs: number,
  ): Promise<WorkflowInstance<JsonValue> | null> {
    const now = Date.now();
    return this.tryReplaceInstance(instanceId, (instance) => {
      const lockExpiresAt = instance.lock
        ? new Date(instance.lock.leaseExpiresAt).getTime()
        : 0;
      if (instance.lock && lockExpiresAt > now) {
        return null;
      }
      return {
        ...instance,
        lock: {
          executionId,
          leaseExpiresAt: new Date(now + leaseDurationMs).toISOString(),
        },
        modified: new Date().toISOString(),
      };
    });
  }

  async heartbeatLock(
    instanceId: string,
    executionId: string,
    leaseDurationMs: number,
  ): Promise<boolean> {
    return this.withStorageTransaction(async (_collection, tx) => {
      const result = await tx.bulkUpdate<WorkflowInstanceDocument>(
        this.logger,
        WORKFLOW_COLLECTION,
        WORKFLOW_INSTANCE_TYPE,
        {
          id: { operator: Filter.Operators.EQUAL, value: instanceId },
          version: {
            operator: Filter.Operators.EQUAL,
            value: WORKFLOW_INSTANCE_MODEL_VERSION,
          },
          'lock.executionId': {
            operator: Filter.Operators.EQUAL,
            value: executionId,
          },
        },
        {
          lock: {
            executionId,
            leaseExpiresAt: new Date(
              Date.now() + leaseDurationMs,
            ).toISOString(),
          },
          modified: new Date().toISOString(),
        },
      );
      if (result.isErr()) throw result.error;
      if (result.value.value.affected === 1)
        await this.options.beforeMutation?.(tx);
      return result.value.value.affected === 1;
    });
  }

  async unlockInstance(instanceId: string, executionId: string): Promise<void> {
    await this.withStorageTransaction(async (_collection, tx) => {
      const result = await tx.bulkUpdate<WorkflowInstanceDocument>(
        this.logger,
        WORKFLOW_COLLECTION,
        WORKFLOW_INSTANCE_TYPE,
        {
          id: { operator: Filter.Operators.EQUAL, value: instanceId },
          version: {
            operator: Filter.Operators.EQUAL,
            value: WORKFLOW_INSTANCE_MODEL_VERSION,
          },
          'lock.executionId': {
            operator: Filter.Operators.EQUAL,
            value: executionId,
          },
        },
        { lock: undefined, modified: new Date().toISOString() },
      );
      if (result.isErr()) throw result.error;
      if (result.value.value.affected === 1)
        await this.options.beforeMutation?.(tx);
    });
  }

  async getEvents(
    instanceId: string,
    eventType?: WorkflowEventType,
  ): Promise<WorkflowEvent[]> {
    const orderBy = [
      { field: 'sequence', direction: 'ASC' },
      { field: 'id', direction: 'ASC' },
    ] as const;
    let after: PageCursor<WorkflowEventDocument, typeof orderBy> | undefined;
    const events: WorkflowEvent[] = [];
    do {
      const result = await this.withStorageTransaction((collection) =>
        eventType === undefined
          ? collection.WORKFLOW_EVENT.findPage(this.logger, {
              filter: {
                instanceId: {
                  operator: Filter.Operators.EQUAL,
                  value: instanceId,
                },
              },
              orderBy,
              page: { size: 1000, after },
            })
          : collection.WORKFLOW_EVENT.findPage(this.logger, {
              filter: {
                instanceId: {
                  operator: Filter.Operators.EQUAL,
                  value: instanceId,
                },
                eventType: {
                  operator: Filter.Operators.EQUAL,
                  value: eventType,
                },
              },
              orderBy,
              page: { size: 1000, after },
            }),
      );
      if (result.isErr()) throw result.error;
      const page = result.value.value;
      for (const row of page.items) events.push(decodeEvent(row));
      after = page.nextCursor;
    } while (after !== undefined);
    return events;
  }

  async getRunEvents(instanceId: string): Promise<WorkflowEvent[]> {
    // Only the boundary's sequence: a `started` payload carries the run input.
    const started = await this.withStorageTransaction((collection) =>
      collection.WORKFLOW_EVENT.select(this.logger, {
        fields: ['sequence'],
        filter: {
          instanceId: { operator: Filter.Operators.EQUAL, value: instanceId },
          eventType: { operator: Filter.Operators.EQUAL, value: 'started' },
        },
        orderBy: { field: 'sequence', direction: 'DESC' },
        limit: 1,
      }),
    );
    if (started.isErr()) throw started.error;
    const from = started.value.value[0]?.sequence;
    if (from === undefined) return this.getEvents(instanceId);
    const orderBy = [
      { field: 'sequence', direction: 'ASC' },
      { field: 'id', direction: 'ASC' },
    ] as const;
    let after: PageCursor<WorkflowEventDocument, typeof orderBy> | undefined;
    const events: WorkflowEvent[] = [];
    do {
      const result = await this.withStorageTransaction((collection) =>
        collection.WORKFLOW_EVENT.findPage(this.logger, {
          filter: {
            instanceId: { operator: Filter.Operators.EQUAL, value: instanceId },
            sequence: {
              operator: Filter.Operators.GREATER_THAN_OR_EQUAL,
              value: from,
            },
          },
          orderBy,
          page: { size: 100, after },
        }),
      );
      if (result.isErr()) throw result.error;
      const page = result.value.value;
      for (const row of page.items) events.push(decodeEvent(row));
      after = page.nextCursor;
    } while (after !== undefined);
    return events;
  }

  async getStageEvents(
    instanceId: string,
  ): Promise<{ entry: WorkflowEvent; received: WorkflowEvent[] } | undefined> {
    const entries = await this.withStorageTransaction((collection) =>
      collection.WORKFLOW_EVENT.find(this.logger, {
        filter: {
          instanceId: { operator: Filter.Operators.EQUAL, value: instanceId },
          $or: [
            {
              eventType: { operator: Filter.Operators.EQUAL, value: 'started' },
            },
            {
              eventType: {
                operator: Filter.Operators.EQUAL,
                value: 'stage_completed',
              },
            },
            {
              eventType: {
                operator: Filter.Operators.EQUAL,
                value: 'sleep_scheduled',
              },
            },
          ],
        },
        orderBy: { field: 'sequence', direction: 'DESC' },
        limit: 1,
      }),
    );
    if (entries.isErr()) throw entries.error;
    const latest = entries.value.value[0];
    if (latest === undefined) return undefined;
    const entry = decodeEvent(latest);
    const orderBy = [
      { field: 'sequence', direction: 'ASC' },
      { field: 'id', direction: 'ASC' },
    ] as const;
    let after: PageCursor<WorkflowEventDocument, typeof orderBy> | undefined;
    const received: WorkflowEvent[] = [];
    do {
      const result = await this.withStorageTransaction((collection) =>
        collection.WORKFLOW_EVENT.findPage(this.logger, {
          filter: {
            instanceId: { operator: Filter.Operators.EQUAL, value: instanceId },
            eventType: {
              operator: Filter.Operators.EQUAL,
              value: 'event_received',
            },
            sequence: {
              operator: Filter.Operators.GREATER_THAN,
              value: entry.sequence,
            },
          },
          orderBy,
          page: { size: 100, after },
        }),
      );
      if (result.isErr()) throw result.error;
      for (const event of result.value.value.items)
        received.push(decodeEvent(event));
      after = result.value.value.nextCursor;
    } while (after !== undefined);
    return { entry, received };
  }

  /** Opt-in internal stage loops retire only consumed, successfully delivered history. */
  async retireStageHistory(
    instanceId: string,
    entry: WorkflowEvent,
    limit: number,
  ): Promise<void> {
    if (entry.instanceId !== instanceId)
      throw new Error('Foreign stage history boundary');
    await this.withStorageTransaction(async (collection, tx) => {
      let before = entry.timestamp;
      for (const status of ['pending', 'claimed', 'failed'] as const) {
        const unfinished = await collection.WORKFLOW_OUTPUT.select(
          this.logger,
          {
            sqliteIndexSelection: 'declared',
            fields: ['created'],
            filter: {
              instanceId: {
                operator: Filter.Operators.EQUAL,
                value: instanceId,
              },
              'output.kind': {
                operator: Filter.Operators.EQUAL,
                value: 'actionable',
              },
              status: { operator: Filter.Operators.EQUAL, value: status },
            },
            orderBy: { field: 'created', direction: 'ASC' },
            limit: 1,
          },
        );
        if (unfinished.isErr()) throw unfinished.error;
        const earliest = unfinished.value.value[0]?.created;
        if (earliest !== undefined && earliest < before) before = earliest;
      }
      const outputs = await collection.WORKFLOW_OUTPUT.select(this.logger, {
        fields: ['id'],
        filter: {
          instanceId: { operator: Filter.Operators.EQUAL, value: instanceId },
          status: { operator: Filter.Operators.EQUAL, value: 'delivered' },
          outputModifiedAt: {
            operator: Filter.Operators.LESS_THAN,
            value: before,
          },
        },
        orderBy: { field: 'outputModifiedAt', direction: 'ASC' },
        limit,
      });
      if (outputs.isErr()) throw outputs.error;
      for (const output of outputs.value.value) {
        const checkpoints =
          await collection.WORKFLOW_CONSUMER_CHECKPOINT.select(this.logger, {
            fields: ['id'],
            filter: {
              outputId: { operator: Filter.Operators.EQUAL, value: output.id },
            },
            limit: Infinity,
          });
        if (checkpoints.isErr()) throw checkpoints.error;
        for (const checkpoint of checkpoints.value.value) {
          const removed = await tx.remove(
            this.logger,
            WORKFLOW_COLLECTION,
            checkpoint.id,
          );
          if (removed.isErr()) throw removed.error;
        }
        const removed = await tx.remove(
          this.logger,
          WORKFLOW_COLLECTION,
          output.id,
        );
        if (removed.isErr()) throw removed.error;
      }
      const events = await collection.WORKFLOW_EVENT.select(this.logger, {
        fields: ['id', 'timestamp', 'eventType'],
        filter: {
          instanceId: { operator: Filter.Operators.EQUAL, value: instanceId },
          sequence: {
            operator: Filter.Operators.LESS_THAN,
            value: entry.sequence,
          },
        },
        orderBy: { field: 'sequence', direction: 'ASC' },
        limit: limit + 1,
      });
      if (events.isErr()) throw events.error;
      let retired = 0;
      for (const event of events.value.value) {
        if (event.eventType === 'started' || event.timestamp >= before)
          continue;
        if (retired === limit) break;
        const removed = await tx.remove(
          this.logger,
          WORKFLOW_COLLECTION,
          event.id,
        );
        if (removed.isErr()) throw removed.error;
        retired++;
      }
    });
  }

  async retainTerminalInstance(
    instanceId: WorkflowInstance<JsonValue>['id'],
    retainUntil: NonNullable<WorkflowInstance<JsonValue>['retainUntil']>,
  ): Promise<boolean> {
    const updated = await this.tryReplaceInstance(instanceId, (instance) =>
      (instance.status === 'completed' ||
        instance.status === 'failed' ||
        instance.status === 'cancelled') &&
      instance.retainUntil === undefined
        ? { ...instance, retainUntil }
        : null,
    );
    return updated !== null;
  }

  async discardUnsettledOutputs(
    instanceId: WorkflowInstance<JsonValue>['id'],
  ): Promise<number> {
    return this.withStorageTransaction(async (collection, tx) => {
      const instance = await collection.WORKFLOW_INSTANCE.get(
        this.logger,
        instanceId,
      );
      if (instance.isErr()) throw instance.error;
      const status = instance.value.value?.value.status;
      if (
        status !== 'completed' &&
        status !== 'failed' &&
        status !== 'cancelled'
      )
        throw new Error(
          `Refusing to discard outputs of a live workflow instance: ${instanceId}`,
        );
      const outputs = await collection.WORKFLOW_OUTPUT.select(this.logger, {
        fields: ['id'],
        filter: {
          instanceId: { operator: Filter.Operators.EQUAL, value: instanceId },
          'output.kind': {
            operator: Filter.Operators.EQUAL,
            value: 'actionable',
          },
          status: {
            operator: Filter.Operators.IN,
            values: ['pending', 'claimed', 'failed'],
          },
        },
        limit: Infinity,
      });
      if (outputs.isErr()) throw outputs.error;
      for (const output of outputs.value.value) {
        const checkpoints =
          await collection.WORKFLOW_CONSUMER_CHECKPOINT.select(this.logger, {
            fields: ['id'],
            filter: {
              outputId: { operator: Filter.Operators.EQUAL, value: output.id },
            },
            limit: Infinity,
          });
        if (checkpoints.isErr()) throw checkpoints.error;
        for (const checkpoint of checkpoints.value.value) {
          const removed = await tx.remove(
            this.logger,
            WORKFLOW_COLLECTION,
            checkpoint.id,
          );
          if (removed.isErr()) throw removed.error;
        }
        const removed = await tx.remove(
          this.logger,
          WORKFLOW_COLLECTION,
          output.id,
        );
        if (removed.isErr()) throw removed.error;
      }
      if (outputs.value.value.length > 0)
        await this.options.beforeMutation?.(tx);
      return outputs.value.value.length;
    });
  }

  /** Instance-scoped selectors push status and sequence bounds into storage. */
  async selectInstanceEvents(
    instance: WorkflowInstance<JsonValue>,
    eventType?: WorkflowEventType,
  ): Promise<WorkflowEvent[]> {
    return this.getEvents(instance.id, eventType);
  }

  /**
   * Every receipt this instance holds for one token — the dedupe question,
   * answered by an indexed lookup instead of a full-history decode.
   *
   * Returns a list rather than a single row because a token can be received
   * more than once (redelivery after a resume), and the caller compares full
   * logical identity across the matches. That comparison is now bounded by the
   * number of receipts for THIS token, not by the instance's whole history.
   */
  async selectReceivedEventsByToken(
    instance: WorkflowInstance<JsonValue>,
    token: string,
  ): Promise<WorkflowEvent[]> {
    const result = await this.withStorageTransaction((collection) =>
      collection.WORKFLOW_EVENT.find(this.logger, {
        filter: {
          instanceId: {
            operator: Filter.Operators.EQUAL,
            value: instance.id,
          },
          eventType: {
            operator: Filter.Operators.EQUAL,
            value: 'event_received',
          },
          token: { operator: Filter.Operators.EQUAL, value: token },
        },
        orderBy: { field: 'sequence', direction: 'ASC' },
        // Dedupe must inspect every receipt for this token, or fail the budget.
        limit: Infinity,
      }),
    );
    if (result.isErr()) {
      throw new Error(
        `Failed to list workflow event receipts for ${instance.id}/${token}: ${result.error.code} ${result.error.message}`,
        { cause: result.error },
      );
    }
    return result.value.value.map(decodeEvent);
  }

  async selectPendingActionableOutputs(
    instance: WorkflowInstance<JsonValue>,
  ): Promise<WorkflowPendingActionableOutput[]> {
    const outputs: WorkflowOutput[] = [];
    for await (const output of this.iterateOutputsForInstance(instance.id, {
      status: 'pending',
    }))
      outputs.push(output);
    return pickPendingActionableOutputs(outputs);
  }

  async selectTerminalOutputsBySequence(
    instance: WorkflowInstance<JsonValue>,
    params: { afterSequence?: number } = {},
  ): Promise<WorkflowTerminalOutput[]> {
    const outputs: WorkflowOutput[] = [];
    for await (const output of this.iterateOutputsForInstance(instance.id, {
      afterSequence: params.afterSequence,
    }))
      outputs.push(output);
    return pickTerminalOutputsBySequence(outputs, params);
  }

  async selectFirstTerminalOutputAfterSequence(
    instance: WorkflowInstance<JsonValue>,
    afterSequence: number,
  ): Promise<WorkflowTerminalOutput | undefined> {
    const result = await this.withStorageTransaction((collection) =>
      collection.WORKFLOW_OUTPUT.find(this.logger, {
        filter: {
          instanceId: { operator: Filter.Operators.EQUAL, value: instance.id },
          'output.kind': {
            operator: Filter.Operators.EQUAL,
            value: 'terminal',
          },
          sequence: {
            operator: Filter.Operators.GREATER_THAN,
            value: afterSequence,
          },
        },
        orderBy: [
          { field: 'sequence', direction: 'ASC' },
          { field: 'id', direction: 'ASC' },
        ],
        limit: 1,
      }),
    );
    if (result.isErr()) throw result.error;
    return pickFirstTerminalOutputAfterSequence(
      result.value.value.map(decodeOutput),
      afterSequence,
    );
  }

  async selectActionableOutputsAfterSequence(
    instance: WorkflowInstance<JsonValue>,
    afterSequence: number,
  ): Promise<WorkflowActionableOutput[]> {
    const outputs: WorkflowOutput[] = [];
    for await (const output of this.iterateOutputsForInstance(instance.id, {
      afterSequence,
    }))
      outputs.push(output);
    return pickActionableOutputsAfterSequence(outputs, afterSequence);
  }

  async selectOutputById(
    instance: WorkflowInstance<JsonValue>,
    outputId: string,
  ): Promise<WorkflowOutput | undefined> {
    const output = await this.getOutput(outputId);
    // Scoped to the instance deliberately. Every other selector on this
    // interface answers "for THIS instance"; returning a foreign instance's
    // output from an id lookup would let a caller cross that boundary by
    // accident, and the id is caller-supplied.
    return output && output.workflowInstanceId === instance.id
      ? output
      : undefined;
  }

  async listPendingOutputs(
    params: WorkflowOutputListPendingParams = {},
  ): Promise<WorkflowOutputClaimCandidate[]> {
    return this.selectPendingOutputBatch(params);
  }

  private async selectPendingOutputBatch(
    params: WorkflowOutputListPendingParams,
    after?: WorkflowOutputClaimCandidate,
  ): Promise<WorkflowOutputClaimCandidate[]> {
    assertPositiveInteger('limit', params.limit ?? 1);
    const now = params.now ?? new Date().toISOString();
    const candidates = params.outputId
      ? await this.readOutputAsCandidatePool(params.outputId)
      : this.iterateEligibleOutputs(now);
    const outputs: WorkflowOutputClaimCandidate[] = [];
    for await (const output of candidates) {
      if (
        output.kind !== 'actionable' ||
        !(
          output.status === 'pending' ||
          (output.status === 'failed' &&
            (!output.retryAt || output.retryAt <= now)) ||
          (output.status === 'claimed' &&
            (output.checkpointRetry?.retryAt ?? output.claimExpiresAt) <= now)
        )
      )
        continue;
      if (
        params.consumerId &&
        output.consumerId !== undefined &&
        output.consumerId !== params.consumerId
      )
        continue;
      if (
        params.route &&
        output.route !== undefined &&
        output.route !== params.route
      )
        continue;
      if (
        after !== undefined &&
        (output.workflowInstanceId.localeCompare(after.workflowInstanceId) ||
          output.sequence - after.sequence) <= 0
      )
        continue;
      // Due-time order and delivery order are independent. Keep only the requested
      // top K while inspecting eligible pages; never load future or settled history.
      let low = 0;
      let high = outputs.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        const other = outputs[middle];
        if (!other)
          throw new Error(
            'Output selection position is outside its retained batch',
          );
        const order =
          output.workflowInstanceId.localeCompare(other.workflowInstanceId) ||
          output.sequence - other.sequence;
        if (order < 0) high = middle;
        else low = middle + 1;
      }
      if (params.limit !== undefined && low >= params.limit) continue;
      outputs.splice(low, 0, output);
      if (params.limit !== undefined && outputs.length > params.limit)
        outputs.pop();
    }
    return outputs;
  }

  async nextOutputWakeAt(): Promise<number | undefined> {
    const immediate = await this.withStorageTransaction((collection) =>
      collection.WORKFLOW_OUTPUT.select(this.logger, {
        sqliteIndexSelection: 'declared',
        fields: ['id'],
        filter: {
          readiness: { operator: Filter.Operators.EQUAL, value: 'immediate' },
        },
        limit: 1,
      }),
    );
    if (immediate.isErr()) throw immediate.error;
    const scheduled = await this.withStorageTransaction((collection) =>
      collection.WORKFLOW_OUTPUT.select(this.logger, {
        sqliteIndexSelection: 'declared',
        fields: ['readyAt'],
        filter: {
          readiness: { operator: Filter.Operators.EQUAL, value: 'scheduled' },
        },
        orderBy: { field: 'readyAt', direction: 'ASC' },
        limit: 1,
      }),
    );
    if (scheduled.isErr()) throw scheduled.error;
    const immediateRow = immediate.value.value[0];
    const scheduledRow = scheduled.value.value[0];
    const immediateAt = immediateRow ? Date.now() : undefined;
    const scheduledAt =
      scheduledRow?.readyAt === undefined
        ? undefined
        : Date.parse(scheduledRow.readyAt);
    if (
      scheduledRow !== undefined &&
      (scheduledAt === undefined || !Number.isFinite(scheduledAt))
    )
      throw new Error('Scheduled workflow output has no valid ready time');
    return immediateAt === undefined
      ? scheduledAt
      : scheduledAt === undefined
        ? immediateAt
        : Math.min(immediateAt, scheduledAt);
  }

  /**
   * The one-id equivalent of eligible selection: reads the row by primary
   * key and returns it only when its status is one this pool admits, so the
   * caller's downstream filters see exactly what a scan would have handed
   * them.
   */
  private async readOutputAsCandidatePool(
    outputId: string,
  ): Promise<WorkflowOutput[]> {
    const output = await this.getOutput(outputId);
    if (!output) {
      return [];
    }
    return output.status === 'pending' ||
      output.status === 'failed' ||
      output.status === 'claimed'
      ? [output]
      : [];
  }

  async claimOutput(
    params: WorkflowOutputClaimParams,
  ): Promise<WorkflowOutputClaim[]> {
    assertPositiveFinite('leaseMs', params.leaseMs);
    assertPositiveInteger('maxAttempts', params.maxAttempts);
    assertPositiveInteger('limit', params.limit ?? 1);
    const now = params.now ?? new Date().toISOString();
    const expiresAt = new Date(
      new Date(now).getTime() + params.leaseMs,
    ).toISOString();
    const claims: WorkflowOutputClaim[] = [];
    const limit = params.limit ?? 1;
    let after: WorkflowOutputClaimCandidate | undefined;
    while (claims.length < limit) {
      const candidates = await this.selectPendingOutputBatch(
        { ...params, now, limit: limit - claims.length },
        after,
      );
      if (candidates.length === 0) break;
      for (const output of candidates) {
        after = output;
        const existingCheckpoint = await this.getConsumerCheckpoint(
          params.consumerId,
          output.id,
        );
        if (existingCheckpoint) {
          if (output.status !== 'claimed') {
            throw new Error(
              `Workflow output with persisted checkpoint is not claimed: ${output.id}`,
            );
          }
          const ref = createClaimRef(output, output.attempts.open);
          if (ref.attemptId !== existingCheckpoint.attemptId) {
            throw new Error(
              `Workflow consumer checkpoint attempt does not match the open output attempt: ${output.id}`,
            );
          }
          claims.push({ output, ref, checkpoint: existingCheckpoint });
          continue;
        }
        const updated = await this.updateOutput(output.id, (current) =>
          claimCurrentOutput(current, {
            consumerId: params.consumerId,
            route: params.route,
            now,
            expiresAt,
            maxAttempts: params.maxAttempts,
          }),
        );
        if (!updated) {
          continue;
        }
        if (updated.status === 'claimed') {
          const attempt = updated.attempts.open;
          const ref = createClaimRef(updated, attempt);
          const checkpoint = await this.getConsumerCheckpoint(
            params.consumerId,
            updated.id,
          );
          claims.push({ output: updated, ref, checkpoint });
        }
      }
      if (params.outputId !== undefined) break;
    }
    return claims;
  }

  async recordConsumerCheckpoint(params: {
    ref: WorkflowOutputClaimRef;
    checkpoint: WorkflowOutputConsumerCheckpointInput;
    now?: string;
  }): Promise<WorkflowOutputConsumerCheckpoint> {
    const now = params.now ?? params.checkpoint.appliedAt;
    const output = await this.getOutput(params.ref.outputId);
    if (!output || !hasPersistedAttemptRef(output, params.ref)) {
      throw new Error(
        `Workflow consumer checkpoint ref does not match persisted attempt: ${params.ref.outputId}`,
      );
    }
    const checkpoint: WorkflowOutputConsumerCheckpoint = {
      ...params.checkpoint,
      consumerId: params.ref.consumerId,
      outputId: params.ref.outputId,
      attemptId: params.ref.attemptId,
    };
    const persisted = await this.insertCheckpointOnce(checkpoint, now);
    return persisted;
  }

  async recordOutputDeliveryFailure(
    params: WorkflowOutputDeliveryFailureParams,
  ): Promise<
    | WorkflowFailedOutput
    | WorkflowDeadLetterOutput
    | WorkflowDeliveredOutput
    | null
  > {
    assertDeliveryFailureIntent(params);
    const now = params.now ?? new Date().toISOString();
    const checkpoint = await this.getConsumerCheckpoint(
      params.ref.consumerId,
      params.ref.outputId,
    );
    if (checkpoint) {
      const output = await this.getOutput(params.ref.outputId);
      return output?.status === 'delivered' ? output : null;
    }
    const output = await this.updateOutput(params.ref.outputId, (current) => {
      if (current.status === 'delivered') {
        return current;
      }
      if (current.status === 'dead_letter') {
        return null;
      }
      if (
        current.status !== 'claimed' ||
        current.consumerId !== params.ref.consumerId
      ) {
        return null;
      }
      const currentAttempt = current.attempts.open;
      if (currentAttempt.attemptId !== params.ref.attemptId) {
        return null;
      }
      const failedAttempt: WorkflowOutputAttemptFailed = {
        ...currentAttempt,
        status: 'failed',
        failedAt: now,
        error: params.error,
      };
      const failedAttempts: WorkflowFailedOutput['attempts'] = {
        previous: current.attempts.failed,
        latest: failedAttempt,
      };
      const {
        status: _status,
        attempts: _attempts,
        consumerId: _consumerId,
        route: _route,
        claimExpiresAt: _claimExpiresAt,
        retryAt: _retryAt,
        deliveredAt: _deliveredAt,
        checkpoint: _checkpoint,
        checkpointRetry: _checkpointRetry,
        ...base
      } = current;
      if ('deadLetter' in params && params.deadLetter) {
        const deadLetter: WorkflowDeadLetterOutput = {
          ...base,
          status: 'dead_letter',
          consumerId: currentAttempt.consumerId,
          route: currentAttempt.route,
          attempts: failedAttempts,
          modified: now,
        };
        return deadLetter;
      }
      const failed: WorkflowFailedOutput = {
        ...base,
        status: 'failed',
        consumerId: currentAttempt.consumerId,
        route: currentAttempt.route,
        retryAt: params.retryAt,
        attempts: failedAttempts,
        modified: now,
      };
      return failed;
    });
    if (
      output?.status === 'failed' ||
      output?.status === 'dead_letter' ||
      output?.status === 'delivered'
    ) {
      return output;
    }
    return null;
  }

  async recordOutputCheckpointFailure(
    params: Parameters<WorkflowStorage['recordOutputCheckpointFailure']>[0],
  ): Promise<WorkflowClaimedOutput | WorkflowDeadLetterOutput | null> {
    assertPositiveInteger('maxAttempts', params.maxAttempts);
    const now = params.now ?? new Date().toISOString();
    if (!(Date.parse(params.retryAt) > Date.parse(now)))
      throw new Error('Post-checkpoint retry must be scheduled in the future');
    const checkpoint = await this.getConsumerCheckpoint(
      params.ref.consumerId,
      params.ref.outputId,
    );
    if (checkpoint?.attemptId !== params.ref.attemptId) return null;
    const updated = await this.updateOutput(params.ref.outputId, (current) => {
      if (
        current.status !== 'claimed' ||
        current.consumerId !== params.ref.consumerId ||
        current.attempts.open.attemptId !== params.ref.attemptId
      )
        return null;
      const failures = (current.checkpointRetry?.failures ?? 0) + 1;
      if (failures < params.maxAttempts) {
        return {
          ...current,
          checkpointRetry: {
            failures,
            retryAt: params.retryAt,
            error: params.error,
          },
          modified: now,
        };
      }
      const {
        status: _status,
        attempts: _attempts,
        claimExpiresAt: _claimExpiresAt,
        checkpointRetry: _checkpointRetry,
        ...base
      } = current;
      const exhausted: WorkflowDeadLetterOutput = {
        ...base,
        status: 'dead_letter',
        attempts: {
          previous: current.attempts.failed,
          latest: {
            ...current.attempts.open,
            status: 'failed',
            failedAt: now,
            error: { phase: 'after-checkpoint', failures, error: params.error },
          },
        },
        modified: now,
      };
      return exhausted;
    });
    return updated?.status === 'claimed' || updated?.status === 'dead_letter'
      ? updated
      : null;
  }

  async markOutputDelivered(
    params: WorkflowOutputDeliveredParams,
  ): Promise<WorkflowDeliveredOutput | null> {
    const now = params.now ?? new Date().toISOString();
    const fullCheckpoint = await this.getConsumerCheckpoint(
      params.ref.consumerId,
      params.ref.outputId,
    );
    if (!fullCheckpoint) {
      return null;
    }
    return this.reconcileCheckpointDelivery(
      params.ref.outputId,
      fullCheckpoint,
      now,
    );
  }

  async getOutput(outputId: string): Promise<WorkflowOutput | null> {
    return this.withStorageTransaction(async (collection) => {
      const result = await collection.WORKFLOW_OUTPUT.get(
        this.logger,
        outputId,
      );
      if (result.isErr()) {
        throw new Error(`Failed to get workflow output: ${outputId}`);
      }
      const document = result.value.value?.value;
      if (!document || document.type !== WORKFLOW_OUTPUT_TYPE) {
        return null;
      }
      return decodeOutput(document);
    });
  }

  async getConsumerCheckpoint(
    consumerId: string,
    outputId: string,
  ): Promise<WorkflowOutputConsumerCheckpoint | null> {
    return this.withStorageTransaction(async (collection) => {
      const result = await collection.WORKFLOW_CONSUMER_CHECKPOINT.get(
        this.logger,
        createCheckpointId(consumerId, outputId),
      );
      if (result.isErr()) {
        throw new Error(
          `Failed to get workflow consumer checkpoint: ${outputId}`,
        );
      }
      const checkpoint = result.value.value?.value;
      if (!checkpoint || checkpoint.type !== WORKFLOW_CHECKPOINT_TYPE) {
        return null;
      }
      return decodeCheckpoint(checkpoint);
    });
  }

  async findInstancesByToken(
    token: string,
  ): Promise<WorkflowInstance<JsonValue>[]> {
    const instances: WorkflowInstance<JsonValue>[] = [];
    const orderBy = [{ field: 'id', direction: 'ASC' }] as const;
    for (const status of ['running', 'waiting'] as const) {
      let after:
        PageCursor<WorkflowInstanceDocument, typeof orderBy> | undefined;
      do {
        const result = await this.withStorageTransaction((collection) =>
          collection.WORKFLOW_INSTANCE.findPage(this.logger, {
            filter: {
              status: { operator: Filter.Operators.EQUAL, value: status },
            },
            refine: {
              eventTokens: {
                operator: Filter.Operators.ANY_IN,
                values: [token],
              },
            },
            orderBy,
            page: { size: 1000, after },
          }),
        );
        if (result.isErr()) throw result.error;
        instances.push(...result.value.value.items.map(decodeInstanceDocument));
        after = result.value.value.nextCursor;
      } while (after !== undefined);
    }
    return instances.sort((left, right) => left.id.localeCompare(right.id));
  }

  async listRunningInstances(
    selection: NonNullable<
      Parameters<WorkflowStorage['listRunningInstances']>[0]
    > = {},
  ): Promise<WorkflowInstance<JsonValue>[]> {
    assertPositiveInteger('limit', selection.limit ?? 1);
    const instances: WorkflowInstance<JsonValue>[] = [];
    const orderBy = [{ field: 'id', direction: 'ASC' }] as const;
    let after: PageCursor<WorkflowInstanceDocument, typeof orderBy> | undefined;
    const base = {
      status: { operator: Filter.Operators.EQUAL, value: 'running' },
      ...(selection.afterId === undefined
        ? {}
        : ({
            id: {
              operator: Filter.Operators.GREATER_THAN,
              value: selection.afterId,
            },
          } as const)),
    } as const;
    const filter =
      selection.workflowName === undefined
        ? base
        : ({
            ...base,
            workflowName: {
              operator: Filter.Operators.EQUAL,
              value: selection.workflowName,
            },
          } as const);
    do {
      const result = await this.withStorageTransaction((collection) =>
        collection.WORKFLOW_INSTANCE.findPage(this.logger, {
          filter,
          orderBy,
          page: {
            size: Math.min(
              1000,
              (selection.limit ?? Infinity) - instances.length,
            ),
            after,
          },
        }),
      );
      if (result.isErr()) throw result.error;
      instances.push(...result.value.value.items.map(decodeInstanceDocument));
      after = result.value.value.nextCursor;
    } while (
      after !== undefined &&
      instances.length < (selection.limit ?? Infinity)
    );
    return instances;
  }

  async listWaitingInstancesWithTimeout(
    selection: NonNullable<
      Parameters<WorkflowStorage['listWaitingInstancesWithTimeout']>[0]
    > = {},
  ): Promise<WorkflowInstance<JsonValue>[]> {
    assertPositiveInteger('limit', selection.limit ?? 1);
    const instances: WorkflowInstance<JsonValue>[] = [];
    const orderBy = [
      { field: 'waitTimeoutAt', direction: 'ASC' },
      { field: 'id', direction: 'ASC' },
    ] as const;
    let after: PageCursor<WorkflowInstanceDocument, typeof orderBy> | undefined;
    const window =
      selection.after === undefined
        ? ({
            waitTimeoutAt: {
              operator: Filter.Operators.GREATER_THAN,
              value: '',
            },
          } as const)
        : ({
            $or: [
              {
                waitTimeoutAt: {
                  operator: Filter.Operators.EQUAL,
                  value: selection.after.waitTimeoutAt,
                },
                id: {
                  operator: Filter.Operators.GREATER_THAN,
                  value: selection.after.id,
                },
              },
              {
                waitTimeoutAt: {
                  operator: Filter.Operators.GREATER_THAN,
                  value: selection.after.waitTimeoutAt,
                },
              },
            ],
          } as const);
    const base = {
      ...window,
      status: { operator: Filter.Operators.EQUAL, value: 'waiting' },
    } as const;
    const filter =
      selection.workflowName === undefined
        ? base
        : ({
            ...base,
            workflowName: {
              operator: Filter.Operators.EQUAL,
              value: selection.workflowName,
            },
          } as const);
    do {
      const result = await this.withStorageTransaction((collection) =>
        collection.WORKFLOW_INSTANCE.findPage(this.logger, {
          filter,
          orderBy,
          page: {
            size: Math.min(
              1000,
              (selection.limit ?? Infinity) - instances.length,
            ),
            after,
          },
        }),
      );
      if (result.isErr()) throw result.error;
      instances.push(...result.value.value.items.map(decodeInstanceDocument));
      after = result.value.value.nextCursor;
    } while (
      after !== undefined &&
      instances.length < (selection.limit ?? Infinity)
    );
    return selection.limit === undefined
      ? instances.sort((left, right) => left.id.localeCompare(right.id))
      : instances;
  }

  async listInstancesByWorkflowName(
    workflowName: string,
  ): Promise<WorkflowInstance<JsonValue>[]> {
    const instances: WorkflowInstance<JsonValue>[] = [];
    const orderBy = [{ field: 'id', direction: 'ASC' }] as const;
    let after: PageCursor<WorkflowInstanceDocument, typeof orderBy> | undefined;
    do {
      const result = await this.withStorageTransaction((collection) =>
        collection.WORKFLOW_INSTANCE.findPage(this.logger, {
          filter: {
            workflowName: {
              operator: Filter.Operators.EQUAL,
              value: workflowName,
            },
          },
          orderBy,
          page: { size: 1000, after },
        }),
      );
      if (result.isErr()) throw result.error;
      instances.push(...result.value.value.items.map(decodeInstanceDocument));
      after = result.value.value.nextCursor;
    } while (after !== undefined);
    return instances;
  }

  /**
   * Read-modify-write with CAS retry over the bounded instance row (lock
   * fields only) — never events/outputs. Used by `lockInstance` /
   * `heartbeatLock` / `unlockInstance`; `commitTransition` no longer uses
   * this (it writes inside its own transaction instead).
   */
  private async tryReplaceInstance(
    instanceId: string,
    update: (
      instance: WorkflowInstance<JsonValue>,
    ) => WorkflowInstance<JsonValue> | null,
  ): Promise<WorkflowInstance<JsonValue> | null> {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const outcome = await this.withStorageTransaction(
        async (collection, tx) => {
          const result = await collection.WORKFLOW_INSTANCE.get(
            this.logger,
            instanceId,
          );
          if (result.isErr()) {
            throw new Error(`Failed to fetch workflow instance: ${instanceId}`);
          }
          const existing = result.value.value;
          if (
            !existing?.value ||
            existing.value.type !== WORKFLOW_INSTANCE_TYPE
          ) {
            return { kind: 'absent' as const };
          }
          const current = decodeInstanceDocument(existing.value);
          const next = update(current);
          if (!next) {
            return { kind: 'unchanged' as const };
          }
          await this.options.beforeMutation?.(tx);
          const replaceResult = await collection.WORKFLOW_INSTANCE.replace(
            this.logger,
            encodeInstance(next),
            { cas: existing.cas },
          );
          if (!replaceResult.isErr()) {
            return {
              kind: 'updated' as const,
              instance: validateInstance(next),
            };
          }
          if (!isDbCasConflict(replaceResult.error)) {
            throw new Error(
              `Failed to replace workflow instance ${instanceId}: ${replaceResult.error.code} ${replaceResult.error.message}`,
              { cause: replaceResult.error },
            );
          }
          return { kind: 'conflict' as const };
        },
      );
      if (outcome.kind === 'updated') {
        return outcome.instance;
      }
      if (outcome.kind !== 'conflict') {
        return null;
      }
    }
    throw new WorkflowTransitionConflictError(instanceId);
  }

  /** Sequence-ordered history in bounded pages; stopping iteration stops reads. */
  async *iterateOutputsForInstance(
    instanceId: WorkflowOutput['workflowInstanceId'],
    selection: {
      status?: WorkflowOutput['status'];
      afterSequence?: WorkflowOutput['sequence'];
    } = {},
  ): AsyncGenerator<WorkflowOutput> {
    const orderBy = [
      { field: 'sequence', direction: 'ASC' },
      { field: 'id', direction: 'ASC' },
    ] as const;
    let after: PageCursor<WorkflowOutputDocument, typeof orderBy> | undefined;
    const filter = {
      instanceId: { operator: Filter.Operators.EQUAL, value: instanceId },
      ...(selection.afterSequence === undefined
        ? {}
        : {
            sequence: {
              operator: Filter.Operators.GREATER_THAN as const,
              value: selection.afterSequence,
            },
          }),
    } as const;
    do {
      const result = await this.withStorageTransaction((collection) =>
        selection.status === undefined
          ? collection.WORKFLOW_OUTPUT.findPage(this.logger, {
              filter,
              orderBy,
              page: { size: 100, after },
            })
          : collection.WORKFLOW_OUTPUT.findPage(this.logger, {
              filter: {
                ...filter,
                status: {
                  operator: Filter.Operators.EQUAL,
                  value: selection.status,
                },
              },
              orderBy,
              page: { size: 100, after },
            }),
      );
      if (result.isErr()) throw result.error;
      const page = result.value.value;
      for (const row of page.items) yield decodeOutput(row);
      after = page.nextCursor;
    } while (after !== undefined);
  }

  private async *iterateEligibleOutputs(
    now: string,
  ): AsyncGenerator<WorkflowOutput> {
    const immediateOrder = [{ field: 'id', direction: 'ASC' }] as const;
    let immediateAfter:
      PageCursor<WorkflowOutputDocument, typeof immediateOrder> | undefined;
    do {
      const result = await this.withStorageTransaction((collection) =>
        collection.WORKFLOW_OUTPUT.findPage(this.logger, {
          filter: {
            readiness: { operator: Filter.Operators.EQUAL, value: 'immediate' },
          },
          orderBy: immediateOrder,
          page: { size: 100, after: immediateAfter },
        }),
      );
      if (result.isErr()) throw result.error;
      for (const row of result.value.value.items) yield decodeOutput(row);
      immediateAfter = result.value.value.nextCursor;
    } while (immediateAfter !== undefined);

    const scheduledOrder = [
      { field: 'readyAt', direction: 'ASC' },
      { field: 'id', direction: 'ASC' },
    ] as const;
    let scheduledAfter:
      PageCursor<WorkflowOutputDocument, typeof scheduledOrder> | undefined;
    do {
      const result = await this.withStorageTransaction((collection) =>
        collection.WORKFLOW_OUTPUT.findPage(this.logger, {
          filter: {
            readiness: { operator: Filter.Operators.EQUAL, value: 'scheduled' },
            $or: [
              { readyAt: { operator: Filter.Operators.LESS_THAN, value: now } },
              { readyAt: { operator: Filter.Operators.EQUAL, value: now } },
            ],
          },
          orderBy: scheduledOrder,
          page: { size: 100, after: scheduledAfter },
        }),
      );
      if (result.isErr()) throw result.error;
      for (const row of result.value.value.items) yield decodeOutput(row);
      scheduledAfter = result.value.value.nextCursor;
    } while (scheduledAfter !== undefined);
  }

  private async updateOutput(
    outputId: string,
    update: (output: WorkflowOutput) => WorkflowOutput | null,
  ): Promise<WorkflowOutput | null> {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const outcome = await this.withStorageTransaction(
        async (collection, tx) => {
          const result = await collection.WORKFLOW_OUTPUT.get(
            this.logger,
            outputId,
          );
          if (result.isErr()) {
            throw new Error(`Failed to fetch workflow output: ${outputId}`);
          }
          const existing = result.value.value;
          if (
            !existing?.value ||
            existing.value.type !== WORKFLOW_OUTPUT_TYPE
          ) {
            return { kind: 'absent' as const };
          }
          const updated = update(decodeOutput(existing.value));
          if (!updated) {
            return { kind: 'unchanged' as const };
          }
          await this.options.beforeMutation?.(tx);
          const replaceResult = await collection.WORKFLOW_OUTPUT.replace(
            this.logger,
            encodeOutput(updated),
            { cas: existing.cas },
          );
          if (!replaceResult.isErr()) {
            return { kind: 'updated' as const, output: updated };
          }
          if (!isDbCasConflict(replaceResult.error)) {
            throw new Error(
              `Failed to replace workflow output ${outputId}: ${replaceResult.error.code} ${replaceResult.error.message}`,
              { cause: replaceResult.error },
            );
          }
          return { kind: 'conflict' as const };
        },
      );
      if (outcome.kind === 'updated') {
        return outcome.output;
      }
      if (outcome.kind !== 'conflict') {
        return null;
      }
    }
    throw new WorkflowTransitionConflictError(outputId);
  }

  private async reconcileCheckpointDelivery(
    outputId: string,
    checkpoint: WorkflowOutputConsumerCheckpoint,
    now: string,
  ): Promise<WorkflowDeliveredOutput | null> {
    const updated = await this.updateOutput(outputId, (current) =>
      reconcileOutputWithCheckpoint(current, checkpoint, now),
    );
    if (!updated || updated.status !== 'delivered') {
      return null;
    }
    return updated;
  }

  private async insertCheckpointOnce(
    checkpoint: WorkflowOutputConsumerCheckpoint,
    now: string,
  ): Promise<WorkflowOutputConsumerCheckpoint> {
    const document = encodeCheckpoint(checkpoint, now);
    const insertResult = await this.withStorageResult((collection) =>
      collection.WORKFLOW_CONSUMER_CHECKPOINT.insert(this.logger, document),
    );
    if (!insertResult.isErr()) {
      return decodeCheckpoint(document);
    }
    const insertError = insertResult.error;
    const existing = this.tx
      ? await this.collection.WORKFLOW_CONSUMER_CHECKPOINT.get(
          this.logger,
          document.id,
        )
      : await this.withStorageTransaction((collection) =>
          collection.WORKFLOW_CONSUMER_CHECKPOINT.get(this.logger, document.id),
        );
    if (existing.isErr()) {
      throw new Error(
        `Failed to insert workflow consumer checkpoint ${document.id} (${insertError.code} ${insertError.message}), and the read-back to classify it also failed: ${existing.error.code} ${existing.error.message}`,
        { cause: insertError },
      );
    }
    const existingDocument = existing.value.value?.value;
    if (!existingDocument) {
      throw new Error(
        `Failed to insert workflow consumer checkpoint ${document.id}: ${insertError.code} ${insertError.message}`,
        { cause: insertError },
      );
    }
    const existingCheckpoint = decodeCheckpoint(existingDocument);
    const sameData = JsonValue.equals(existingCheckpoint.data, checkpoint.data);
    if (
      existingCheckpoint.appliedAt !== checkpoint.appliedAt ||
      existingCheckpoint.attemptId !== checkpoint.attemptId ||
      !sameData
    ) {
      throw new Error(
        `Workflow consumer checkpoint already exists with different data: ${document.id}`,
      );
    }
    return existingCheckpoint;
  }
}

function validateInstance(
  instance: WorkflowInstance<JsonValue>,
  fromPersistedRow = false,
): WorkflowInstance<JsonValue> {
  // `eventTokens` and `contextData` are REQUIRED on `WorkflowInstance`. The
  // defaulting below exists for in-memory construction, where a caller
  // legitimately omits them. It must NOT apply to a persisted row: there,
  // `?? []` turns a malformed document into one carrying no wait tokens —
  // plausible state, silently — which is exactly what the non-dialable
  // durability floor forbids. So the decode path opts out and throws instead.
  const normalized: WorkflowInstance<JsonValue> = fromPersistedRow
    ? instance
    : {
        ...instance,
        eventTokens: instance.eventTokens ?? [],
        contextData: instance.contextData ?? {},
      };
  const validation = validateWorkflowInstance(normalized);
  if (!validation.success) {
    const issues = validation.errors
      .map((error) => `${error.path}: expected ${error.expected}`)
      .join('; ');
    throw new Error(`Malformed workflow instance: ${issues}`, {
      cause: validation.errors,
    });
  }
  return validation.data;
}

/**
 * Domain -> wire. `workflow-storage-rows-over-aggregate` Phase 3: the
 * persisted document is the flattened instance itself (execution state +
 * sequence cursors) — no `workflow` wrapper, no `events`/`outputs`.
 */
function encodeInstance(
  instance: WorkflowInstance<JsonValue>,
): WorkflowInstanceDocument {
  const validated = validateInstance(instance);
  const { version, ...rest } = validated;
  return {
    ...rest,
    type: WORKFLOW_INSTANCE_TYPE,
    workflowVersion: version,
    version: WORKFLOW_INSTANCE_MODEL_VERSION,
  };
}

/**
 * Wire -> domain. A pre-flip document (nested `workflow` field, missing
 * `nextEventSequence`/`priorLives`/`terminalOutputCount`) fails
 * `validateWorkflowInstance`'s exact structural check here — it is never
 * silently read as empty history.
 */
function decodeInstanceDocument(
  document: WorkflowInstanceDocument,
): WorkflowInstance<JsonValue> {
  const {
    type: _type,
    version: _rowVersion,
    workflowVersion,
    ...rest
  } = document;
  return validateInstance(
    {
      ...rest,
      version: workflowVersion,
    },
    true,
  );
}

function decodeEvent(document: WorkflowEventDocument): WorkflowEvent {
  const validation = validateWorkflowEvent({
    id: document.id,
    type: 'workflow_event',
    instanceId: document.instanceId,
    eventType: document.eventType,
    stageName: document.stageName,
    payload: document.payload,
    timestamp: document.timestamp,
    sequence: document.sequence,
  });
  if (!validation.success) {
    throw new Error(`Malformed workflow event document: ${document.id}`);
  }
  // Same floor as `decodeOutput`: the denormalized column is what the DAL
  // filters on, so a row whose `token` disagrees with its payload would be
  // matched or skipped on a value its own payload contradicts.
  const expectedToken = readReceiptToken(validation.data);
  if (document.token !== expectedToken) {
    throw new Error(
      `Workflow event row token disagrees with its payload: ${document.id} (row token=${String(document.token)}, payload token=${String(expectedToken)})`,
    );
  }
  return validation.data;
}

function decodeOutput(document: WorkflowOutputDocument): WorkflowOutput {
  const validation = validateWorkflowOutput(document.output);
  if (!validation.success) {
    const issues = validation.errors
      .map((error) => `${error.path}: expected ${error.expected}`)
      .join('; ');
    throw new Error(
      `Malformed workflow output document: ${document.id}: ${issues}`,
      { cause: validation.errors },
    );
  }
  // The denormalized outer columns are what the DAL filters and orders on, so
  // a row whose nested output is valid but whose outer columns disagree would
  // sort or filter wrongly while looking well-formed. Validating only the
  // nested object left exactly that hole once `sequence` was denormalized.
  const readiness = outputReadiness(validation.data);
  if (
    document.instanceId !== validation.data.workflowInstanceId ||
    document.status !== validation.data.status ||
    document.sequence !== validation.data.sequence ||
    document.outputModifiedAt !== validation.data.modified ||
    document.readiness !== readiness.readiness ||
    document.readyAt !== readiness.readyAt
  ) {
    throw new Error(
      `Workflow output row disagrees with its payload: ${document.id} (row instanceId=${document.instanceId} status=${document.status} sequence=${document.sequence})`,
    );
  }
  return validation.data;
}

/**
 * Terminal-restart / lives-counting invariant, re-expressed over bounded
 * instance fields (`workflow-storage-rows-over-aggregate` Phase 3) — the
 * only production caller needing this check now uses the current commit's
 * own inputs plus the current row's `priorLives`/`terminalOutputCount`,
 * never a query over event/output rows and never a decode of history.
 * `terminalOutputsThisCommit` is bounded to 0 or 1 by
 * `assertTerminalOutputInvariant`, called just before this.
 */
function assertAggregateInvariants(params: {
  instanceId: string;
  currentStatus: WorkflowStatus;
  mergedStatus: WorkflowStatus;
  restartFromTerminal: boolean;
  priorLives: number;
  terminalOutputCount: number;
  nextPriorLives: number;
  nextTerminalOutputCount: number;
  terminalOutputsThisCommit: number;
}): void {
  const isTerminal = (status: WorkflowStatus): boolean =>
    status === 'completed' || status === 'failed' || status === 'cancelled';
  if (params.restartFromTerminal && !isTerminal(params.currentStatus)) {
    throw new Error(
      `Workflow restart requires a terminal current status: ${params.instanceId}`,
    );
  }
  const expectedTerminalOutputCountBefore = params.restartFromTerminal
    ? params.priorLives + 1
    : params.priorLives;
  if (params.terminalOutputCount !== expectedTerminalOutputCountBefore) {
    throw new Error(
      `Workflow lives-counting invariant failed before commit: ${params.instanceId}`,
    );
  }
  const expectedTerminalOutputCountAfter = isTerminal(params.mergedStatus)
    ? params.nextPriorLives + 1
    : params.nextPriorLives;
  if (params.nextTerminalOutputCount !== expectedTerminalOutputCountAfter) {
    throw new Error(
      `Workflow terminal-restart lives-counting invariant failed: ${params.instanceId}`,
    );
  }
}

/**
 * The one definition of an event row's identity and shape. Shared by
 * `commitTransition` and by `saveInstance`'s atomic creation path so the two
 * cannot drift in how they derive an event id from its sequence.
 */
function buildEvent(
  instanceId: string,
  event: WorkflowTransitionEventInput,
  sequence: number,
): WorkflowEvent {
  // The spread goes FIRST so the identity fields below always win. With
  // `...event` last, an excess `sequence` or `id` on a caller's object would
  // silently override the allocated one and corrupt replay order, and
  // TypeScript would not catch it: excess-property checking only applies to
  // fresh object literals, and these arrive from callers that build them
  // elsewhere.
  return {
    ...event,
    id: `workflow-event:${instanceId}:${sequence}`,
    type: 'workflow_event',
    instanceId,
    sequence,
  };
}

function encodeEvent(event: WorkflowEvent): WorkflowEventDocument {
  const validation = validateWorkflowEvent(event);
  if (!validation.success) {
    throw new Error('Malformed workflow event document');
  }
  return {
    id: validation.data.id,
    type: WORKFLOW_EVENT_TYPE,
    instanceId: validation.data.instanceId,
    eventType: validation.data.eventType,
    stageName: validation.data.stageName,
    payload: validation.data.payload,
    timestamp: validation.data.timestamp,
    sequence: validation.data.sequence,
    token: readReceiptToken(validation.data),
    created: validation.data.timestamp,
    modified: validation.data.timestamp,
    version: WORKFLOW_EVENT_MODEL_VERSION,
  };
}

/**
 * The token an `event_received` event records a receipt for, read off its
 * payload so it can live on the row as an indexed column.
 *
 * Only `event_received` carries a receipt. Returning `undefined` for every
 * other event type is what keeps the column NULL for them, so the dedupe
 * query's `token = ?` never has to consider them.
 */
function readReceiptToken(event: WorkflowEvent): string | undefined {
  if (event.eventType !== 'event_received') {
    return undefined;
  }
  const payload = event.payload;
  if (
    typeof payload !== 'object' ||
    payload === null ||
    JsonValue.isArray(payload)
  ) {
    return undefined;
  }
  const token = payload.token;
  return typeof token === 'string' ? token : undefined;
}

function encodeOutput(output: WorkflowOutput): WorkflowOutputDocument {
  const validation = validateWorkflowOutput(output);
  if (!validation.success) {
    throw new Error('Malformed workflow output document');
  }
  return {
    id: validation.data.id,
    type: WORKFLOW_OUTPUT_TYPE,
    instanceId: validation.data.workflowInstanceId,
    status: validation.data.status,
    outputModifiedAt: validation.data.modified,
    sequence: validation.data.sequence,
    output: validation.data,
    ...outputReadiness(validation.data),
    created: validation.data.created,
    modified: validation.data.modified,
    version: WORKFLOW_OUTPUT_MODEL_VERSION,
  };
}

function decodeCheckpoint(
  document: WorkflowCheckpointDocument,
): WorkflowOutputConsumerCheckpoint {
  const checkpoint: WorkflowOutputConsumerCheckpoint = {
    consumerId: document.consumerId,
    outputId: document.outputId,
    attemptId: document.attemptId,
    appliedAt: document.appliedAt,
    data: document.data,
  };
  const validation = validateWorkflowOutputConsumerCheckpoint(checkpoint);
  if (!validation.success) {
    throw new Error('Malformed workflow consumer checkpoint document');
  }
  return validation.data;
}

function encodeCheckpoint(
  checkpoint: WorkflowOutputConsumerCheckpoint,
  now: string,
): WorkflowCheckpointDocument {
  const validation = validateWorkflowOutputConsumerCheckpoint(checkpoint);
  if (!validation.success) {
    throw new Error('Malformed workflow consumer checkpoint document');
  }

  return {
    id: createCheckpointId(
      validation.data.consumerId,
      validation.data.outputId,
    ),
    type: WORKFLOW_CHECKPOINT_TYPE,
    consumerId: validation.data.consumerId,
    outputId: validation.data.outputId,
    attemptId: validation.data.attemptId,
    appliedAt: validation.data.appliedAt,
    data: validation.data.data,
    created: now,
    modified: now,
    version: 1,
  };
}

function claimCurrentOutput(
  output: WorkflowOutput,
  params: {
    consumerId: string;
    route: string;
    now: string;
    expiresAt: string;
    maxAttempts: number;
  },
): WorkflowClaimedOutput | WorkflowDeadLetterOutput | null {
  if (output.kind !== 'actionable') {
    return null;
  }
  let closedAttempts: WorkflowOutputAttemptFailed[];
  switch (output.status) {
    case 'pending':
      closedAttempts = [];
      break;
    case 'failed':
      closedAttempts = [...output.attempts.previous, output.attempts.latest];
      break;
    case 'claimed': {
      if (output.claimExpiresAt > params.now) {
        return null;
      }
      const expiredAttempt: WorkflowOutputAttemptFailed = {
        ...output.attempts.open,
        status: 'failed',
        failedAt: params.now,
        error: {
          type: 'workflow_output_attempt_expired',
          expiredAt: params.now,
        },
      };
      closedAttempts = [...output.attempts.failed, expiredAttempt];
      break;
    }
    case 'delivered':
    case 'dead_letter':
      return null;
  }
  const {
    status: _status,
    attempts: _attempts,
    consumerId: _consumerId,
    route: _route,
    claimExpiresAt: _claimExpiresAt,
    retryAt: _retryAt,
    deliveredAt: _deliveredAt,
    checkpoint: _checkpoint,
    checkpointRetry: _checkpointRetry,
    ...base
  } = output;
  if (closedAttempts.length >= params.maxAttempts) {
    const latestClosedAttempt = closedAttempts.at(-1);
    if (!latestClosedAttempt) {
      return null;
    }
    const attempts: WorkflowDeadLetterOutput['attempts'] = {
      previous: closedAttempts.slice(0, -1),
      latest: latestClosedAttempt,
    };
    const deadLetter: WorkflowDeadLetterOutput = {
      ...base,
      status: 'dead_letter',
      consumerId: latestClosedAttempt.consumerId,
      route: latestClosedAttempt.route,
      attempts,
      modified: params.now,
    };
    return deadLetter;
  }
  const attemptNumber = closedAttempts.length + 1;
  const attempt: WorkflowOpenOutputAttempt = {
    status: 'open',
    attemptId: createWorkflowDeliveryClaimId(
      output.id,
      params.consumerId,
      params.route,
      attemptNumber,
    ),
    consumerId: params.consumerId,
    route: params.route,
    claimedAt: params.now,
    expiresAt: params.expiresAt,
  };
  const attempts: WorkflowClaimedOutput['attempts'] = {
    failed: closedAttempts,
    open: attempt,
  };
  const claimed: WorkflowClaimedOutput = {
    ...base,
    status: 'claimed',
    consumerId: params.consumerId,
    route: params.route,
    claimExpiresAt: params.expiresAt,
    attempts,
    modified: params.now,
  };
  return claimed;
}

function assertTerminalOutputInvariant(
  instanceId: string,
  status: WorkflowStatus,
  outputs: WorkflowOutput[],
): void {
  const terminalOutputs = outputs.filter(
    (output) => output.kind === 'terminal',
  );
  const terminalStatus =
    status === 'completed' || status === 'failed' || status === 'cancelled'
      ? status
      : null;

  if (!terminalStatus) {
    if (terminalOutputs.length > 0) {
      throw new Error(
        `Workflow transition cannot emit terminal output while instance remains nonterminal: ${instanceId}`,
      );
    }
    return;
  }

  if (terminalOutputs.length !== 1) {
    throw new Error(
      `Workflow transition into ${terminalStatus} requires exactly one terminal output: ${instanceId}`,
    );
  }

  const terminalOutput = terminalOutputs[0];
  if (!terminalOutput || terminalOutput.terminalStatus !== terminalStatus) {
    throw new Error(
      `Workflow terminal output does not match aggregate status ${terminalStatus}: ${instanceId}`,
    );
  }
}

function createOutput(
  instance: WorkflowInstance<JsonValue>,
  input: WorkflowActionableOutputInput,
  sequence: number,
  now: string,
): WorkflowPendingActionableOutput;
function createOutput(
  instance: WorkflowInstance<JsonValue>,
  input: WorkflowTerminalOutputInput,
  sequence: number,
  now: string,
): WorkflowPendingTerminalOutput;
function createOutput(
  instance: WorkflowInstance<JsonValue>,
  input: WorkflowOutputInput,
  sequence: number,
  now: string,
): WorkflowPendingOutput {
  if (input.kind === 'actionable') {
    const output: WorkflowPendingActionableOutput = {
      id: createWorkflowOutputId(instance.id, sequence),
      type: 'workflow_output',
      workflowInstanceId: instance.id,
      workflowName: instance.workflowName,
      workflowVersion: instance.version,
      sequence,
      kind: 'actionable',
      name: input.name,
      payload: input.payload,
      correlation: input.correlation,
      status: 'pending',
      attempts: [],
      created: now,
      modified: now,
    };
    return output;
  }
  const output: WorkflowPendingTerminalOutput = {
    id: createWorkflowOutputId(instance.id, sequence),
    type: 'workflow_output',
    workflowInstanceId: instance.id,
    workflowName: instance.workflowName,
    workflowVersion: instance.version,
    sequence,
    kind: 'terminal',
    name: input.name,
    payload: input.payload,
    terminalStatus: input.status,
    status: 'pending',
    attempts: [],
    created: now,
    modified: now,
  };
  return output;
}

function createClaimRef(
  output: WorkflowClaimedOutput,
  attempt: WorkflowOpenOutputAttempt,
): WorkflowOutputClaimRef {
  return {
    outputId: output.id,
    consumerId: attempt.consumerId,
    attemptId: attempt.attemptId,
  };
}

function hasPersistedAttemptRef(
  output: WorkflowOutput,
  ref: WorkflowOutputClaimRef,
): boolean {
  if (output.id !== ref.outputId) {
    return false;
  }
  switch (output.status) {
    case 'pending':
      return false;
    case 'claimed':
      return (
        (output.attempts.open.attemptId === ref.attemptId &&
          output.attempts.open.consumerId === ref.consumerId) ||
        output.attempts.failed.some(
          (attempt) =>
            attempt.attemptId === ref.attemptId &&
            attempt.consumerId === ref.consumerId,
        )
      );
    case 'delivered':
      return (
        output.attempts.succeeded.attemptId === ref.attemptId &&
        output.attempts.succeeded.consumerId === ref.consumerId
      );
    case 'failed':
    case 'dead_letter':
      return (
        (output.attempts.latest.attemptId === ref.attemptId &&
          output.attempts.latest.consumerId === ref.consumerId) ||
        output.attempts.previous.some(
          (attempt) =>
            attempt.attemptId === ref.attemptId &&
            attempt.consumerId === ref.consumerId,
        )
      );
  }
}

function reconcileOutputWithCheckpoint(
  current: WorkflowOutput,
  checkpoint: WorkflowOutputConsumerCheckpoint,
  now: string,
): WorkflowDeliveredOutput | null {
  const ref: WorkflowOutputClaimRef = {
    outputId: checkpoint.outputId,
    consumerId: checkpoint.consumerId,
    attemptId: checkpoint.attemptId,
  };
  if (!hasPersistedAttemptRef(current, ref)) {
    return null;
  }
  if (current.status === 'delivered') {
    if (
      current.checkpoint.consumerId === checkpoint.consumerId &&
      current.checkpoint.outputId === checkpoint.outputId &&
      current.checkpoint.attemptId === checkpoint.attemptId &&
      current.checkpoint.appliedAt === checkpoint.appliedAt &&
      JsonValue.equals(current.checkpoint.data, checkpoint.data)
    ) {
      return current;
    }
    return null;
  }
  let sourceAttempts: readonly (
    WorkflowOutputAttemptFailed | WorkflowOpenOutputAttempt
  )[];
  switch (current.status) {
    case 'pending':
      return null;
    case 'claimed':
      sourceAttempts = [...current.attempts.failed, current.attempts.open];
      break;
    case 'failed':
    case 'dead_letter':
      sourceAttempts = [...current.attempts.previous, current.attempts.latest];
      break;
  }
  const matchedAttemptIndex = sourceAttempts.findIndex(
    (attempt) =>
      attempt.attemptId === checkpoint.attemptId &&
      attempt.consumerId === checkpoint.consumerId,
  );
  if (matchedAttemptIndex === -1) {
    return null;
  }
  const matchedAttempt = sourceAttempts[matchedAttemptIndex];
  if (!matchedAttempt) {
    return null;
  }
  const succeededAttempt: WorkflowOutputAttemptSucceeded = {
    status: 'succeeded',
    attemptId: matchedAttempt.attemptId,
    consumerId: matchedAttempt.consumerId,
    route: matchedAttempt.route,
    claimedAt: matchedAttempt.claimedAt,
    expiresAt: matchedAttempt.expiresAt,
    deliveredAt: checkpoint.appliedAt,
  };
  const beforeSucceeded: WorkflowOutputAttemptFailed[] = [];
  for (const attempt of sourceAttempts.slice(0, matchedAttemptIndex)) {
    if (attempt.status !== 'failed') {
      throw new Error(
        `Workflow output has open attempt before checkpointed attempt: ${current.id}`,
      );
    }
    beforeSucceeded.push(attempt);
  }
  const afterSucceeded: WorkflowOutputAttemptFailed[] = [];
  for (const attempt of sourceAttempts.slice(matchedAttemptIndex + 1)) {
    if (attempt.status === 'failed') {
      afterSucceeded.push(attempt);
      continue;
    }
    afterSucceeded.push({
      ...attempt,
      status: 'failed',
      failedAt: now,
      error: {
        type: 'workflow_output_attempt_superseded_by_checkpoint',
        checkpointAttemptId: checkpoint.attemptId,
        supersededAt: now,
      },
    });
  }
  const attempts: WorkflowDeliveredOutput['attempts'] = {
    beforeSucceeded,
    succeeded: succeededAttempt,
    afterSucceeded,
  };
  const {
    status: _status,
    attempts: _attempts,
    consumerId: _consumerId,
    route: _route,
    claimExpiresAt: _claimExpiresAt,
    retryAt: _retryAt,
    deliveredAt: _deliveredAt,
    checkpoint: _checkpoint,
    checkpointRetry: _checkpointRetry,
    ...base
  } = current;
  const delivered: WorkflowDeliveredOutput = {
    ...base,
    status: 'delivered',
    consumerId: succeededAttempt.consumerId,
    route: succeededAttempt.route,
    deliveredAt: checkpoint.appliedAt,
    checkpoint,
    attempts,
    modified: now,
  };
  return delivered;
}

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Workflow output ${name} must be positive and finite`);
  }
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Workflow output ${name} must be a positive integer`);
  }
}

function assertDeliveryFailureIntent(
  params: WorkflowOutputDeliveryFailureParams,
): void {
  if ('deadLetter' in params && params.deadLetter) {
    return;
  }
  if ('retryAt' in params && params.retryAt.length > 0) {
    return;
  }
  throw new Error(
    'Workflow output delivery failure requires retryAt or deadLetter',
  );
}

function createCheckpointId(consumerId: string, outputId: string): string {
  return `workflow-consumer-checkpoint:${encodeWorkflowIdentityComponent(consumerId)}${encodeWorkflowIdentityComponent(outputId)}`;
}
