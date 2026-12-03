import { describe, expect, test } from 'bun:test';
import { InputGate } from './input-gate';

/** A gate whose turn boundary the test advances by hand. */
function manual(interleave: boolean) {
  const turns: (() => void)[] = [];
  const gate = new InputGate(interleave, (run) => turns.push(run));
  const ran: string[] = [];
  const endTurn = () => turns.shift()?.();
  const drain = () => {
    while (turns.length > 0) endTurn();
  };
  return { gate, ran, endTurn, drain };
}

describe('InputGate', () => {
  test('delivers one at a time: the next waits for the turn to end', () => {
    const { gate, ran, endTurn } = manual(true);
    gate.deliver(1, () => ran.push('a'), true);
    gate.deliver(2, () => ran.push('b'), true);
    expect(ran).toEqual(['a']);
    endTurn();
    expect(ran).toEqual(['a', 'b']);
  });

  test('interleaves invocations at I/O', () => {
    const { gate, ran, drain } = manual(true);
    gate.deliver(
      1,
      () => {
        gate.started(1);
        ran.push('1 starts');
      },
      true,
    );
    gate.deliver(
      2,
      () => {
        gate.started(2);
        ran.push('2 starts');
      },
      true,
    );
    drain();
    // Invocation 1's fetch answers while 2 is still in flight.
    gate.deliver(1, () => ran.push('1 resumes'));
    drain();
    expect(ran).toEqual(['1 starts', '2 starts', '1 resumes']);
    expect(gate.stats.maxInFlight).toBe(2);
  });

  test('serial mode delivers a new invocation only after the last finished', () => {
    const { gate, ran, drain } = manual(false);
    gate.deliver(
      1,
      () => {
        gate.started(1);
        ran.push('1 starts');
      },
      true,
    );
    gate.deliver(
      2,
      () => {
        gate.started(2);
        ran.push('2 starts');
      },
      true,
    );
    drain();
    expect(ran).toEqual(['1 starts']);
    gate.deliver(1, () => ran.push('1 resumes'));
    drain();
    expect(ran).toEqual(['1 starts', '1 resumes']);
    gate.finished(1);
    drain();
    expect(ran).toEqual(['1 starts', '1 resumes', '2 starts']);
  });

  test('an open transaction admits only its own invocation', () => {
    const { gate, ran, drain } = manual(true);
    gate.deliver(
      1,
      () => {
        gate.started(1);
        gate.transactionOpened(1);
        ran.push('1 begins');
      },
      true,
    );
    drain();
    gate.deliver(2, () => ran.push('2 starts'), true);
    gate.deliver(3, () => ran.push('3 resumes'));
    gate.deliver(1, () => ran.push('1 resumes inside its transaction'));
    drain();
    expect(ran).toEqual(['1 begins', '1 resumes inside its transaction']);
    expect(gate.stats.heldForTransaction).toBe(2);
    gate.transactionClosed();
    drain();
    expect(ran).toEqual([
      '1 begins',
      '1 resumes inside its transaction',
      '2 starts',
      '3 resumes',
    ]);
  });

  test('a transaction outlives the invocation that started it, and keeps the gate', () => {
    // ConstructCell settles an admission in work its ingest started, after
    // the ingest answered (spike 7).
    const { gate, ran, drain } = manual(true);
    gate.deliver(
      1,
      () => {
        gate.started(1);
        gate.transactionOpened(1);
        ran.push('1 begins');
      },
      true,
    );
    drain();
    gate.finished(1);
    gate.deliver(2, () => ran.push('2 starts'), true);
    gate.deliver(1, () => ran.push("1's work resumes"));
    drain();
    expect(ran).toEqual(['1 begins', "1's work resumes"]);
    gate.transactionClosed();
    drain();
    expect(ran).toEqual(['1 begins', "1's work resumes", '2 starts']);
  });

  test('blockConcurrencyWhile admits only its own invocation across any await', () => {
    const { gate, ran, drain } = manual(true);
    gate.block(null);
    gate.deliver(1, () => ran.push('1 starts'), true);
    gate.deliver(null, () => ran.push('the start hook resumes'));
    drain();
    expect(ran).toEqual(['the start hook resumes']);
    gate.unblock();
    drain();
    expect(ran).toEqual(['the start hook resumes', '1 starts']);
  });
});
