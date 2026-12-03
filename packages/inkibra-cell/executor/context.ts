// The native cell context (spike 11): what `cell(ctx => ...)` receives in an
// executor. Everything here is the runtime's: application code reaches the
// cell's data only through `ctx.sqlite`, its alarms only through
// `ctx.alarms`, and runtime-loaded code only through `ctx.loader`.

import type { RestrictedSqlite } from '../sqlite/restricted-sqlite';
import type {
  CellAlarms as Alarms,
  CellContainer,
  CellContext,
  CellLoader,
  Release,
} from '../cell/cell';
import type { CellAlarms } from './alarms';

export type ContextParts = {
  cell: string;
  key: string;
  sqlite: RestrictedSqlite;
  alarms: CellAlarms | undefined;
  loader: CellLoader;
  env: Readonly<Record<string, unknown>>;
  release: Release;
  /** The cell's container, when its type declares one. */
  container?: CellContainer;
  block(): void;
  unblock(): void;
  /** Whether the open transaction belongs to the running code's holder (the shim's input gate). */
  mayNest?(): boolean;
};

/**
 * `ctx.transaction`: BEGIN IMMEDIATE, the closure, then COMMIT or ROLLBACK.
 * The closure may await; the shim's input gate sees the transaction open
 * (through the connection's observer) and delivers nothing to any other
 * invocation until it closes, so no other event reads its uncommitted rows
 * or writes into it.
 *
 * **Nesting (spike 13).** A transaction opened while one is open on the
 * same holder's behalf (the invocation holding it, or its own concurrent
 * work) nests as a SAVEPOINT, as a Durable Object's do: its rollback undoes
 * its own writes only, and the enclosing transaction commits or rolls back
 * everything. A savepoint opened later is released first: a frame that
 * finishes early waits for the frames opened after it (so SQLite's stack is
 * never released out of order), and the outermost waits for all of them.
 * Spike 12's pilot lost 4 ConstructCell impulses in about 1 100 messages to
 * an overlap failing; queueing the overlap instead deadlocked, because
 * ConstructCell awaits, inside a transaction, work that opens another.
 *
 * A transaction asked for on another holder's behalf (which the input gate
 * should make impossible) waits for the open one to close, at most
 * `waitMs`, then fails as before.
 */
export function transactionOver(
  sqlite: RestrictedSqlite,
  options: { mayNest?: () => boolean; waitMs?: number } = {},
) {
  const mayNest = options.mayNest ?? (() => true);
  const waitMs = options.waitMs ?? 30_000;
  type Frame = { sequence: number; done: Promise<void>; finish: () => void };
  /** The open frames, outermost first. A frame waits for the ones above it, so they finish (and pop) in reverse order. */
  const frames: Frame[] = [];
  let sequence = 0;
  const above = (frame: Frame) =>
    Promise.all(
      frames.filter((f) => f.sequence > frame.sequence).map((f) => f.done),
    );
  return async <T>(
    closure: (transaction: { rollback(): void }) => Promise<T>,
  ): Promise<T> => {
    if ((frames.length > 0 || sqlite.inTransaction()) && !mayNest()) {
      const idle = Promise.all(frames.map((f) => f.done));
      const waited = await Promise.race([
        idle.then(() => true),
        Bun.sleep(waitMs).then(() => false),
      ]);
      if (!waited)
        throw new Error(
          'an asynchronous transaction is already open on this cell',
        );
    }
    // A raw `BEGIN` on ctx.sqlite is an open transaction too: nest inside it.
    const outermost = !sqlite.inTransaction();
    let finish!: () => void;
    const frame: Frame = {
      sequence: ++sequence,
      done: new Promise<void>((resolve) => (finish = resolve)),
      finish: () => finish(),
    };
    const name = `cell_tx_${frame.sequence}`;
    frames.push(frame);
    let rolledBack = false;
    sqlite.run(outermost ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
    try {
      let result: T;
      try {
        result = await closure({
          rollback() {
            rolledBack = true;
          },
        });
      } catch (error) {
        await above(frame);
        if (outermost) {
          if (sqlite.inTransaction()) sqlite.run('ROLLBACK');
        } else if (sqlite.inTransaction()) {
          sqlite.run(`ROLLBACK TO ${name}`);
          sqlite.run(`RELEASE ${name}`);
        }
        throw error;
      }
      await above(frame);
      if (outermost) sqlite.run(rolledBack ? 'ROLLBACK' : 'COMMIT');
      else {
        if (rolledBack) sqlite.run(`ROLLBACK TO ${name}`);
        sqlite.run(`RELEASE ${name}`);
      }
      return result;
    } finally {
      frames.splice(frames.indexOf(frame), 1);
      frame.finish();
    }
  };
}

const noAlarms = (): never => {
  throw new Error('this cell runs without alarms (no ownership epoch)');
};

export function createContext(parts: ContextParts): CellContext {
  const { alarms } = parts;
  const ctxAlarms: Alarms =
    alarms === undefined
      ? { set: noAlarms, get: noAlarms, delete: noAlarms, list: noAlarms }
      : {
          set: (name, at) => alarms.set(name, at),
          get: (name) => alarms.get(name),
          delete: (name) => alarms.delete(name),
          list: () => alarms.list(),
        };
  return {
    cell: parts.cell,
    key: parts.key,
    sqlite: parts.sqlite,
    transaction: transactionOver(
      parts.sqlite,
      parts.mayNest === undefined ? {} : { mayNest: parts.mayNest },
    ),
    alarms: ctxAlarms,
    loader: parts.loader,
    env: parts.env,
    release: parts.release,
    async blockConcurrencyWhile(closure) {
      parts.block();
      try {
        return await closure();
      } finally {
        parts.unblock();
      }
    },
    waitUntil(promise) {
      promise.then(undefined, (error: unknown) => {
        console.error('waitUntil work failed', error);
      });
    },
    ...(parts.container === undefined ? {} : { container: parts.container }),
  };
}
