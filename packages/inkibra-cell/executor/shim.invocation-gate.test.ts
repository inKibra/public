// Regression tests matching the Quint formal model (invocation-gate.qnt) for
// inkibra-cell's executor/shim.ts + InputGate + RestrictedSqlite lifecycle:
//   - outliving waitUntil transactions after the spawning invocation returns;
//   - I/O & timer continuations preserving AsyncLocalStorage InvocationState
//     so they pass InputGate (#holder) and RestrictedSqlite ownership checks;
//   - detached hostCall/hostFetch still sending chain = null (no expired
//     parent deadline leak from commit 33bb2750a5f2).

import { AsyncLocalStorage } from 'node:async_hooks';
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { RestrictedSqlite } from '../sqlite/restricted-sqlite';
import { InputGate, type Invocation } from './input-gate';

type State = { id: number; chain: { id: string; deadlineMs: number } };

/** Minimal harness mirroring executor/shim.ts's FixedShim wiring. */
function makeShimHarness() {
  const invocation = new AsyncLocalStorage<State>();
  const inFlight = new Map<number, State>();
  const turns: (() => void)[] = [];
  const gate = new InputGate(true, (run) => turns.push(run));
  const raw = new Database(':memory:');
  const sqlite = new RestrictedSqlite(raw);
  sqlite.run('CREATE TABLE items (v TEXT)');

  const activeInvocation = (): State | undefined => {
    const store = invocation.getStore();
    return store !== undefined && inFlight.has(store.id) ? store : undefined;
  };
  const current = (): Invocation => invocation.getStore()?.id ?? null;

  sqlite.observe({
    before() {
      const holder = gate.holder();
      if (holder !== undefined && holder !== current()) {
        throw new Error(
          `storage used by invocation ${current()} while invocation ${holder} holds a transaction`,
        );
      }
    },
    after({ transitions }) {
      for (const t of transitions) {
        if (t === 'opened') gate.transactionOpened(current());
        else gate.transactionClosed();
      }
    },
  });

  const drain = () => {
    while (turns.length > 0) turns.shift()?.();
  };

  /** Mirrors shim.ts `gated()` timer wrapper. */
  const scheduleTimer = (fn: () => void) => {
    const store = invocation.getStore();
    return () =>
      gate.deliver(store?.id ?? null, () => {
        if (store === undefined) fn();
        else invocation.run(store, fn);
      });
  };

  /** Mirrors shim.ts `here()` + `resumeIn()`. */
  const captureIo = () => {
    const state = invocation.getStore();
    return { invocation: state?.id ?? null, state };
  };
  const resumeIn =
    (ctx: { invocation: Invocation; state?: State }, fn: () => void) => () =>
      gate.deliver(ctx.invocation, () => {
        const store =
          ctx.state ??
          (ctx.invocation === null ? undefined : inFlight.get(ctx.invocation));
        if (store === undefined) fn();
        else invocation.run(store, fn);
      });

  /** Mirrors shim.ts `hostCall()` outbound chain + reply delivery. */
  const sentChains: Array<State['chain'] | null> = [];
  const startHostCall = (onReply: () => void) => {
    sentChains.push(activeInvocation()?.chain ?? null);
    const store = invocation.getStore();
    return () =>
      gate.deliver(store?.id ?? null, () => {
        if (store === undefined) onReply();
        else invocation.run(store, onReply);
      });
  };

  return {
    invocation,
    inFlight,
    gate,
    sqlite,
    activeInvocation,
    current,
    drain,
    scheduleTimer,
    captureIo,
    resumeIn,
    startHostCall,
    sentChains,
  };
}

describe('executor/shim invocation gate & outliving transactions (invocation-gate.qnt)', () => {
  test('outliving waitUntil transaction completes across I/O, timer, and hostCall without deadlocking or leaking expired chain', () => {
    const h = makeShimHarness();
    const events: string[] = [];
    let fireIo1: (() => void) | undefined;
    let fireTimer: (() => void) | undefined;
    let fireHostReply: (() => void) | undefined;

    // 1. Invocation 1694 starts, opens a SQLite transaction, schedules waitUntil I/O, then returns.
    const state1694: State = {
      id: 1694,
      chain: { id: 'ch-1694', deadlineMs: 1000 },
    };
    h.gate.deliver(
      1694,
      () => {
        h.inFlight.set(1694, state1694);
        h.gate.started(1694);
        h.invocation.run(state1694, () => {
          h.sqlite.run('BEGIN');
          expect(h.gate.holder()).toBe(1694);
          const ioCtx = h.captureIo();
          // Schedule waitUntil I/O continuation before 1694 returns.
          fireIo1 = h.resumeIn(ioCtx, () => {
            events.push('io1-resumed');
            // Nested timer scheduled AFTER 1694 returned must still carry 1694 for the gate.
            fireTimer = h.scheduleTimer(() => {
              events.push('timer-fired');
              // Detached hostCall AFTER 1694 returned must NOT leak 1694's expired chain.
              fireHostReply = h.startHostCall(() => {
                events.push('hostcall-replied');
                h.sqlite.run(
                  "INSERT INTO items (v) VALUES ('committed-by-1694')",
                );
                h.sqlite.run('COMMIT');
                events.push('tx-committed');
              });
            });
          });
        });
        // Invocation 1694 answers and leaves inFlight while waitUntil still holds the tx.
        h.inFlight.delete(1694);
        h.gate.finished(1694);
        events.push('1694-returned');
      },
      true,
    );
    h.drain();

    expect(events).toEqual(['1694-returned']);
    expect(h.inFlight.size).toBe(0);
    expect(h.gate.holder()).toBe(1694);

    // 2. Concurrent RPC 1750 arrives while 1694's waitUntil still holds the transaction -> must wait.
    const state1750: State = {
      id: 1750,
      chain: { id: 'ch-1750', deadlineMs: 2000 },
    };
    h.gate.deliver(
      1750,
      () => {
        h.inFlight.set(1750, state1750);
        h.gate.started(1750);
        h.invocation.run(state1750, () => {
          const rows = h.sqlite
            .query<{ v: string }>('SELECT v FROM items')
            .all();
          events.push(`1750-saw:${rows.map((r) => r.v).join(',')}`);
        });
        h.inFlight.delete(1750);
        h.gate.finished(1750);
      },
      true,
    );
    h.drain();
    // 1750 is cleanly queued behind holder 1694 (transaction isolation).
    expect(events).toEqual(['1694-returned']);
    expect(h.gate.snapshot().queued).toEqual([
      { invocation: 1750, invoke: true },
    ]);

    // 3. Fire waitUntil I/O -> timer -> hostCall reply -> COMMIT. None deadlock, none throw.
    fireIo1!();
    h.drain();
    expect(events).toEqual(['1694-returned', 'io1-resumed']);

    fireTimer!();
    h.drain();
    expect(events).toEqual(['1694-returned', 'io1-resumed', 'timer-fired']);
    // Detached hostCall after 1694 returned MUST send chain = null (preserves #6 fix).
    expect(h.sentChains).toEqual([null]);

    fireHostReply!();
    h.drain();
    // Transaction committed cleanly, holder released, and 1750 immediately ran and read the row!
    expect(h.gate.holder()).toBeUndefined();
    expect(events).toEqual([
      '1694-returned',
      'io1-resumed',
      'timer-fired',
      'hostcall-replied',
      'tx-committed',
      '1750-saw:committed-by-1694',
    ]);
  });

  test('in-flight hostCall still propagates active chain while invocation is running', () => {
    const h = makeShimHarness();
    const state42: State = { id: 42, chain: { id: 'ch-42', deadlineMs: 5000 } };
    h.gate.deliver(
      42,
      () => {
        h.inFlight.set(42, state42);
        h.gate.started(42);
        h.invocation.run(state42, () => {
          const reply = h.startHostCall(() => {});
          reply();
        });
        h.inFlight.delete(42);
        h.gate.finished(42);
      },
      true,
    );
    h.drain();
    expect(h.sentChains).toEqual([{ id: 'ch-42', deadlineMs: 5000 }]);
  });
});
