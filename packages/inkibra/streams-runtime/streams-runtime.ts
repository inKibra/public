import type { DbResult, Driver, Transaction } from '@inkibra/dal-connection';
import type { Logger } from '@inkibra/logger';
import { Filter } from '@inkibra/observable-cache';
import {
  err,
  errAsync,
  ok,
  okAsync,
  ResultAsync,
  type Result,
} from 'neverthrow';
import {
  StreamIdempotencyCollisionError,
  StreamStorageError,
  type StreamAppendReceipt,
  type StreamCursor,
  type StreamsWireAppendRequest,
  type StreamsWireLatestCursorRequest,
  type StreamsWireMessage,
  type StreamsWireReadPage,
  type StreamsWireReadRequest,
} from '@inkibra/streams-api';
import {
  streamsCollection,
  type StreamEventRecord,
} from './streams-collection';

export type StreamsRuntimeAppendFailure =
  StreamStorageError | StreamIdempotencyCollisionError;
export type StreamAppendNotification = {
  readonly streamKey: StreamsWireAppendRequest['streamKey'];
  readonly cursor: StreamAppendReceipt['cursor'];
};
export type StreamsJoinedAppendOutcome =
  | {
      readonly type: 'appended';
      readonly receipt: StreamAppendReceipt;
      readonly notification: StreamAppendNotification;
    }
  | { readonly type: 'replayed'; readonly receipt: StreamAppendReceipt };
type ReadWhenAvailableArgs = StreamsWireReadRequest & {
  readonly signal?: AbortSignal;
};
type Waiter = () => void;
/**
 * When everything a cell holds has left its retention: `at` (epoch ms), or
 * now if it holds nothing, or `never` while any stream's newest event was
 * appended without age retention.
 */
export type StreamsCellExpiry =
  | { readonly type: 'empty' }
  | { readonly type: 'at'; readonly at: number }
  | { readonly type: 'never' };
/** Events retention retires per append; a longer backlog drains over appends. */
export const STREAM_RETENTION_BATCH = 1_000;

const storageError = (reason: string): StreamStorageError =>
  StreamStorageError.create('Streams storage operation failed', { reason });
const unwrapDbResult = <T, E extends { readonly message: string }>(
  result: DbResult<T, E>,
): Result<T, StreamStorageError> =>
  result
    .map(({ value }) => value)
    .mapErr((error) => storageError(error.message));

export class StreamsRuntime {
  #generation = 0;
  #waiters = new Set<Waiter>();

  private constructor(
    private readonly driver: Driver,
    private readonly logger: Logger,
    private readonly collection: typeof streamsCollection,
    private readonly onAppended: (
      notification: StreamAppendNotification,
    ) => void,
    private readonly sequenceFloor: number,
  ) {}

  static async create(args: {
    readonly driver: Driver;
    readonly logger: Logger;
    /** After each append commits: the cell's upkeep schedules itself. */
    readonly onAppended?: (notification: StreamAppendNotification) => void;
    /**
     * The highest sequence the cell issued before it last emptied (0 for a
     * cell that never did): a stream's sequences go on from it, so a cursor
     * from before the emptying never names an event after it.
     */
    readonly sequenceFloor?: number;
  }): Promise<StreamsRuntime> {
    await streamsCollection.initialize(args.logger, args.driver, {
      createIfNotExists: true,
      strict: true,
    });
    return new StreamsRuntime(
      args.driver,
      args.logger,
      streamsCollection,
      args.onAppended ?? (() => {}),
      args.sequenceFloor ?? 0,
    );
  }

  /** The highest sequence this cell has issued, the floor's included: the floor to keep when it empties. */
  highestSequence(): ResultAsync<number, StreamStorageError> {
    return this.withReadTransaction((tx) =>
      ResultAsync.fromPromise(
        this.collection.bind(tx).models.HEAD.find(this.logger, {}),
        (cause) =>
          storageError(cause instanceof Error ? cause.message : String(cause)),
      )
        .andThen(unwrapDbResult)
        .map((heads) =>
          heads.reduce(
            (highest, head) => Math.max(highest, head.sequence),
            this.sequenceFloor,
          ),
        ),
    );
  }

  /** Whether a reader is waiting on this cell (a follow or a long poll). */
  get followed(): boolean {
    return this.#waiters.size > 0;
  }

  /** When everything this cell holds has left its retention. */
  expiry(): ResultAsync<StreamsCellExpiry, StreamStorageError> {
    return this.withReadTransaction((tx) =>
      ResultAsync.fromPromise(
        this.collection.bind(tx).models.HEAD.find(this.logger, {}),
        (cause) =>
          storageError(cause instanceof Error ? cause.message : String(cause)),
      )
        .andThen(unwrapDbResult)
        .map((heads): StreamsCellExpiry => {
          if (heads.length === 0) return { type: 'empty' };
          let at = 0;
          for (const head of heads) {
            if (head.expiresAt === undefined) return { type: 'never' };
            at = Math.max(at, Date.parse(head.expiresAt));
          }
          return { type: 'at', at };
        }),
    );
  }

  /**
   * Physically removes, in every stream, a batch of the events retention
   * retired at least `graceMs` ago: whether a stream has more to remove.
   */
  purgeRetired(args: {
    readonly graceMs: number;
  }): ResultAsync<{ readonly more: boolean }, StreamStorageError> {
    return this.withReadTransaction((tx) =>
      ResultAsync.fromPromise(
        this.collection.bind(tx).models.HEAD.find(this.logger, {}),
        (cause) =>
          storageError(cause instanceof Error ? cause.message : String(cause)),
      ).andThen(unwrapDbResult),
    ).andThen((heads) =>
      ResultAsync.combine(
        heads.map((head) =>
          this.purgeRetained({
            streamKey: head.streamKey,
            graceMs: args.graceMs,
          }),
        ),
      ).map((purged) => ({
        more: purged.some(({ removed }) => removed >= STREAM_RETENTION_BATCH),
      })),
    );
  }

  append(
    args: StreamsWireAppendRequest,
  ): ResultAsync<StreamAppendReceipt, StreamsRuntimeAppendFailure> {
    return ResultAsync.fromPromise(this.driver.beginTransaction(), (cause) =>
      storageError(cause instanceof Error ? cause.message : String(cause)),
    ).andThen((tx) =>
      this.appendInTransaction(tx, args)
        .andThen((outcome) =>
          ResultAsync.fromPromise(tx.commit(), (cause) =>
            storageError(
              cause instanceof Error ? cause.message : String(cause),
            ),
          )
            .andThen(unwrapDbResult)
            .map(() => {
              if (outcome.type === 'appended') {
                this.notifyAppendCommitted(outcome.notification);
              }
              return outcome.receipt;
            }),
        )
        .orElse((failure) =>
          ResultAsync.fromSafePromise(this.rollback(tx, failure)).andThen(
            (result) => result,
          ),
        ),
    );
  }

  private withReadTransaction<T>(
    read: (tx: Transaction) => ResultAsync<T, StreamStorageError>,
  ): ResultAsync<T, StreamStorageError> {
    return ResultAsync.fromPromise(this.driver.beginTransaction(), (cause) =>
      storageError(cause instanceof Error ? cause.message : String(cause)),
    ).andThen((tx) =>
      ResultAsync.fromPromise(
        Promise.resolve().then(() => read(tx)),
        (cause) =>
          storageError(cause instanceof Error ? cause.message : String(cause)),
      )
        .andThen((result) => result)
        .andThen((value) =>
          ResultAsync.fromPromise(tx.commit(), (cause) =>
            storageError(
              cause instanceof Error ? cause.message : String(cause),
            ),
          )
            .andThen(unwrapDbResult)
            .map(() => value),
        )
        .orElse((failure) =>
          ResultAsync.fromSafePromise(this.rollback(tx, failure)).andThen(
            (result) => result,
          ),
        ),
    );
  }

  read(
    args: StreamsWireReadRequest,
  ): ResultAsync<StreamsWireReadPage, StreamStorageError> {
    const cursor = args.cursor === undefined ? 0 : Number(args.cursor);
    const limit = args.limit ?? 100;
    if (
      !Number.isInteger(cursor) ||
      cursor < 0 ||
      !Number.isInteger(limit) ||
      limit <= 0
    ) {
      return errAsync(storageError('Invalid stream cursor or limit'));
    }
    return this.withReadTransaction((tx) =>
      ResultAsync.fromPromise(
        this.collection.bind(tx).models.HEAD.get(this.logger, args.streamKey),
        (cause) =>
          storageError(cause instanceof Error ? cause.message : String(cause)),
      )
        .andThen(unwrapDbResult)
        .andThen((head) => {
          // A cursor past the head names no event this stream issued (a
          // stream issues every sequence after the cell's floor): the reader
          // resumes from the start, and the gap is reported as one. A cursor
          // from before the cell last emptied is at or below the floor, so
          // the first event after it reads as a gap too.
          const reset = cursor > (head?.value.sequence ?? this.sequenceFloor);
          return ResultAsync.fromPromise(
            this.collection.bind(tx).models.EVENT.find(this.logger, {
              filter: {
                streamKey: {
                  operator: Filter.Operators.EQUAL,
                  value: args.streamKey,
                },
                sequence: {
                  operator: Filter.Operators.GREATER_THAN,
                  value: reset ? 0 : cursor,
                },
              },
              orderBy: { field: 'sequence', direction: 'ASC' },
              limit,
            }),
            (cause) =>
              storageError(
                cause instanceof Error ? cause.message : String(cause),
              ),
          )
            .andThen(unwrapDbResult)
            .map((found) => ({ found, reset }));
        })
        .map(({ found, reset }) => {
          const items: StreamsWireMessage[] = found.map((row) => ({
            event: row.event,
            data: row.data,
            cursor: String(row.sequence),
            ts: row.timestamp,
            ...(row.idempotencyKey === undefined
              ? {}
              : { idempotencyKey: row.idempotencyKey }),
          }));
          const last = items.at(-1);
          // Sequences are contiguous: a first event past the cursor's
          // successor means retention removed the events in between.
          // A reader that names a cursor is resuming, from `0` too: that is
          // the cursor of a stream that had no events yet.
          const first = found[0];
          const expired =
            args.cursor !== undefined &&
            first !== undefined &&
            (reset || first.sequence > cursor + 1);
          return {
            items,
            ...(last === undefined ? {} : { nextCursor: last.cursor }),
            ...(expired ? { expired: true as const } : {}),
          };
        }),
    );
  }

  /**
   * Physically remove events that retention retired at least `graceMs` ago,
   * oldest first, at most `limit`. Background upkeep: run it outside requests,
   * again while it removes a full batch.
   */
  purgeRetained(args: {
    streamKey: string;
    graceMs: number;
    limit?: number;
  }): ResultAsync<{ removed: number }, StreamStorageError> {
    const purge = this.driver.purgeDeleted;
    if (purge === undefined) return okAsync({ removed: 0 });
    return ResultAsync.fromPromise(
      purge.call(this.driver, this.logger, this.collection.name, 'EVENT', {
        filter: {
          streamKey: {
            operator: Filter.Operators.EQUAL,
            value: args.streamKey,
          },
        },
        deletedBefore: new Date(Date.now() - args.graceMs).toISOString(),
        orderBy: [
          { field: 'timestamp', direction: 'ASC' },
          { field: 'sequence', direction: 'ASC' },
        ],
        limit: args.limit ?? STREAM_RETENTION_BATCH,
      }),
      (cause) =>
        storageError(cause instanceof Error ? cause.message : String(cause)),
    )
      .andThen(unwrapDbResult)
      .map((purged) => ({ removed: purged.removed }));
  }

  latestCursor(
    streamKey: StreamsWireLatestCursorRequest['streamKey'],
  ): ResultAsync<StreamCursor, StreamStorageError> {
    return this.withReadTransaction((tx) =>
      ResultAsync.fromPromise(
        this.collection.bind(tx).models.HEAD.get(this.logger, streamKey),
        (cause) =>
          storageError(cause instanceof Error ? cause.message : String(cause)),
      )
        .andThen(unwrapDbResult)
        .map((head) => String(head?.value.sequence ?? this.sequenceFloor)),
    );
  }

  readWhenAvailable(
    args: ReadWhenAvailableArgs,
  ): ResultAsync<StreamsWireReadPage, StreamStorageError> {
    return ResultAsync.fromPromise(
      (async () => {
        const generation = this.#generation;
        const first = await this.read(args);
        if (
          first.isErr() ||
          first.value.items.length !== 0 ||
          args.blockMs === undefined ||
          args.blockMs === 0
        ) {
          return first;
        }
        const timeout = AbortSignal.timeout(args.blockMs);
        const signal =
          args.signal === undefined
            ? timeout
            : AbortSignal.any([args.signal, timeout]);
        await new Promise<void>((resolve) => {
          const waiter = () => {
            this.#waiters.delete(waiter);
            signal.removeEventListener('abort', onAbort);
            resolve();
          };
          const onAbort = () => waiter();
          this.#waiters.add(waiter);
          signal.addEventListener('abort', onAbort, { once: true });
          if (this.#generation !== generation || signal.aborted) waiter();
        });
        return this.read(args);
      })(),
      (cause) =>
        storageError(cause instanceof Error ? cause.message : String(cause)),
    ).andThen((result) => result);
  }

  appendInTransaction(
    tx: Transaction,
    args: StreamsWireAppendRequest,
  ): ResultAsync<StreamsJoinedAppendOutcome, StreamsRuntimeAppendFailure> {
    return ResultAsync.fromSafePromise(
      (async (): Promise<
        Result<StreamsJoinedAppendOutcome, StreamsRuntimeAppendFailure>
      > => {
        try {
          const data = JSON.stringify(args.data);
          const dals = this.collection.bind(tx).models;
          if (args.idempotencyKey !== undefined) {
            const receipt = unwrapDbResult(
              await dals.APPEND_RECEIPT.get(
                this.logger,
                `${args.streamKey}:${args.idempotencyKey}`,
              ),
            );
            if (receipt.isErr()) return err(receipt.error);
            if (receipt.value !== undefined) {
              const stored = receipt.value.value;
              if (
                stored.event !== args.event ||
                JSON.stringify(stored.data) !== data
              ) {
                return err(
                  StreamIdempotencyCollisionError.create(
                    'Stream idempotency key was already used for different data',
                    {
                      streamKey: args.streamKey,
                      idempotencyKey: args.idempotencyKey,
                    },
                  ),
                );
              }
              return ok({
                type: 'replayed',
                receipt: { cursor: String(stored.sequence) },
              });
            }
          }
          const head = unwrapDbResult(
            await dals.HEAD.get(this.logger, args.streamKey),
          );
          if (head.isErr()) return err(head.error);
          const sequence =
            (head.value?.value.sequence ?? this.sequenceFloor) + 1;
          const event = {
            id: `${args.streamKey}:${sequence}`,
            type: 'EVENT',
            streamKey: args.streamKey,
            sequence,
            event: args.event,
            data: args.data,
            timestamp: new Date().toISOString(),
            ...(args.idempotencyKey === undefined
              ? {}
              : { idempotencyKey: args.idempotencyKey }),
          } satisfies Omit<
            StreamEventRecord,
            'version' | 'created' | 'modified'
          >;
          const inserted = unwrapDbResult(
            await dals.EVENT.insert(this.logger, event),
          );
          if (inserted.isErr()) return err(inserted.error);
          const updated = unwrapDbResult(
            await dals.HEAD.upsert(this.logger, {
              id: args.streamKey,
              type: 'HEAD',
              streamKey: args.streamKey,
              sequence,
              ...(args.retention?.maxAgeMs === undefined
                ? {}
                : {
                    expiresAt: new Date(
                      Date.parse(event.timestamp) + args.retention.maxAgeMs,
                    ).toISOString(),
                  }),
            }),
          );
          if (updated.isErr()) return err(updated.error);
          if (args.idempotencyKey !== undefined) {
            const saved = unwrapDbResult(
              await dals.APPEND_RECEIPT.insert(this.logger, {
                id: `${args.streamKey}:${args.idempotencyKey}`,
                type: 'APPEND_RECEIPT',
                streamKey: args.streamKey,
                idempotencyKey: args.idempotencyKey,
                event: args.event,
                data: args.data,
                sequence,
              }),
            );
            if (saved.isErr()) return err(saved.error);
          }
          // A retention that would retire the event just appended leaves
          // readers behind the head with nothing to read and no gap to see.
          if (
            (args.retention?.maxLen !== undefined &&
              !(args.retention.maxLen >= 1)) ||
            (args.retention?.maxAgeMs !== undefined &&
              !(args.retention.maxAgeMs > 0))
          )
            return err(
              storageError(
                'Stream retention keeps at least one event: maxLen >= 1, maxAgeMs > 0',
              ),
            );
          // Retention retires at most one batch of the oldest events per
          // append, so a long backlog drains over appends instead of in one;
          // `purgeRetained` later removes the retired rows physically.
          if (args.retention?.maxAgeMs !== undefined) {
            const retired = unwrapDbResult(
              await dals.EVENT.removeWhere(this.logger, {
                filter: {
                  streamKey: {
                    operator: Filter.Operators.EQUAL,
                    value: args.streamKey,
                  },
                  // Never the event just appended, however long this
                  // append took: its own timestamp bounds the cutoff.
                  timestamp: {
                    operator: Filter.Operators.LESS_THAN,
                    value: new Date(
                      Math.min(
                        Date.now() - args.retention.maxAgeMs,
                        Date.parse(event.timestamp),
                      ),
                    ).toISOString(),
                  },
                },
                orderBy: [
                  { field: 'timestamp', direction: 'ASC' },
                  { field: 'sequence', direction: 'ASC' },
                ],
                limit: STREAM_RETENTION_BATCH,
              }),
            );
            if (retired.isErr()) return err(retired.error);
          }
          if (args.retention?.maxLen !== undefined) {
            const retired = unwrapDbResult(
              await dals.EVENT.removeWhere(this.logger, {
                filter: {
                  streamKey: {
                    operator: Filter.Operators.EQUAL,
                    value: args.streamKey,
                  },
                  sequence: {
                    operator: Filter.Operators.LESS_THAN_OR_EQUAL,
                    value: sequence - args.retention.maxLen,
                  },
                },
                orderBy: { field: 'sequence', direction: 'ASC' },
                limit: STREAM_RETENTION_BATCH,
              }),
            );
            if (retired.isErr()) return err(retired.error);
          }
          const receipt = { cursor: String(sequence) };
          return ok({
            type: 'appended',
            receipt,
            notification: { streamKey: args.streamKey, cursor: receipt.cursor },
          });
        } catch (cause) {
          return err(
            storageError(
              cause instanceof Error ? cause.message : String(cause),
            ),
          );
        }
      })(),
    ).andThen((result) => result);
  }

  notifyAppendCommitted(notification: StreamAppendNotification): void {
    this.#generation += 1;
    for (const waiter of this.#waiters) waiter();
    this.#waiters.clear();
    this.onAppended(notification);
  }

  private async rollback<E extends StreamsRuntimeAppendFailure>(
    tx: Transaction,
    failure: E,
  ): Promise<Result<never, E | StreamStorageError>> {
    if (!tx.isActive) return err(failure);
    try {
      const rolledBack = unwrapDbResult(await tx.rollback());
      return rolledBack.isErr()
        ? err(
            storageError(
              `${failure.code}: ${JSON.stringify(failure.data)}; rollback failed: ${rolledBack.error.data.reason}`,
            ),
          )
        : err(failure);
    } catch (cause) {
      return err(
        storageError(
          `${failure.code}: ${JSON.stringify(failure.data)}; rollback failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
      );
    }
  }
}
