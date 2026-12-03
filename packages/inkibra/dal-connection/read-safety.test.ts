import { describe, expect, test } from 'bun:test';
import {
  ReadBudget,
  ReadSafetyFailure,
  currentReadBudget,
  normalizeReadLimit,
  utf8ByteLength,
} from './read-safety';

const limits = { rowsRead: 10, returnedBytes: 100, maxPageSize: 5 };

describe('read safety', () => {
  test('reports the statements that filled the budget, largest first (#1452)', () => {
    const budget = new ReadBudget(
      { rowsRead: 1_000, returnedBytes: 10_000, maxPageSize: 100 },
      undefined,
      'diagnostic',
    );
    budget.run(() => {
      for (let call = 0; call < 3; call++) {
        budget.countStatement('SELECT voice');
        budget.charge('SELECT voice', 100, 4_000, 100);
      }
      budget.countStatement('SELECT conversation');
      budget.charge('SELECT conversation', 1, 300, 1);
      // Result-only backends count their statement as they charge it.
      budget.chargeReturned('SELECT pg', [{ id: 'a' }]);
    });
    expect(
      budget.topStatements(10).find((s) => s.operation === 'SELECT pg'),
    ).toMatchObject({ statements: 1, rowsReturned: 1 });
    expect(budget.topStatements(2)).toEqual([
      {
        operation: 'SELECT voice',
        statements: 3,
        rowsRead: 300,
        rowsReturned: 300,
        returnedBytes: 12_000,
      },
      {
        operation: 'SELECT conversation',
        statements: 1,
        rowsRead: 1,
        rowsReturned: 1,
        returnedBytes: 300,
      },
    ]);
  });

  test('diagnostic policy reports once and continues accounting without poisoning transactions', () => {
    let reports = 0;
    const budget = new ReadBudget(
      limits,
      (violation) => {
        reports++;
        expect(violation.usage).toEqual({
          rowsRead: 11,
          rowsReturned: 2,
          returnedBytes: 101,
          unmeasuredStatements: 0,
        });
      },
      'diagnostic',
    );
    budget.run(() => {
      budget.charge('first', 11, 101, 2);
      budget.charge('second', 12, 102, 3);
      expect(normalizeReadLimit(5)).toBe(5);
    });
    expect(reports).toBe(1);
    expect(budget.exceeded).toBeUndefined();
    expect(budget.usage).toEqual({
      rowsRead: 23,
      rowsReturned: 5,
      returnedBytes: 203,
      unmeasuredStatements: 0,
    });
  });

  test('null uses the operation default; finite overflow is rejected and Infinity does not disable accounting', () => {
    const budget = new ReadBudget(limits);
    budget.run(() => {
      expect(normalizeReadLimit(null, 3)).toBe(3);
      expect(normalizeReadLimit(undefined, 3)).toBe(3);
      expect(normalizeReadLimit(0)).toBe(0);
      expect(normalizeReadLimit(Infinity)).toBe(Infinity);
      for (const invalid of [6, -1, 1.5, NaN, -Infinity]) {
        expect(() => normalizeReadLimit(invalid)).toThrow(ReadSafetyFailure);
      }
      expect(() => budget.charge('unlimited query', 11, 0)).toThrow(
        ReadSafetyFailure,
      );
      expect(() => normalizeReadLimit(Infinity)).toThrow(ReadSafetyFailure);
    });
  });

  test('nested async scopes inherit cumulative accounting and latch only once', async () => {
    let triggers = 0;
    const parent = new ReadBudget(limits, () => {
      triggers++;
    });
    const child = new ReadBudget({
      rowsRead: 1000,
      returnedBytes: 1000,
      maxPageSize: 1000,
    });
    await parent.run(async () => {
      parent.charge('first transaction', 6, 10);
      await child.run(async () => {
        await Promise.resolve();
        expect(currentReadBudget()).toBe(parent);
        expect(() =>
          currentReadBudget()?.charge('second transaction', 5, 10),
        ).toThrow(ReadSafetyFailure);
      });
      expect(() => parent.charge('third transaction', 0, 0)).toThrow(
        ReadSafetyFailure,
      );
    });
    expect(triggers).toBe(1);
    expect(parent.usage.rowsRead).toBe(11);
    expect(currentReadBudget()).toBeUndefined();
  });

  test('a host event replaces registration context while its nested DAL work still shares accounting', async () => {
    const registration = new ReadBudget(limits);
    const event = new ReadBudget(limits);
    const nested = new ReadBudget(limits);
    await registration.run(async () => {
      registration.charge('connection', 8, 0);
      await event.runInvocation(async () => {
        event.charge('event first query', 3, 0);
        await nested.run(async () => {
          expect(currentReadBudget()).toBe(event);
          currentReadBudget()?.charge('event second query', 4, 0);
        });
      });
      expect(currentReadBudget()).toBe(registration);
    });
    expect(registration.usage.rowsRead).toBe(8);
    expect(event.usage.rowsRead).toBe(7);
    expect(nested.usage.rowsRead).toBe(0);
  });

  test('simultaneous invocations do not consume one another’s budgets', async () => {
    const first = new ReadBudget(limits);
    const second = new ReadBudget(limits);
    const gate = Promise.withResolvers<void>();
    await Promise.all([
      first.run(async () => {
        first.charge('first', 9, 0);
        gate.resolve();
        await Promise.resolve();
        expect(currentReadBudget()).toBe(first);
      }),
      second.run(async () => {
        await gate.promise;
        second.charge('second', 9, 0);
        expect(currentReadBudget()).toBe(second);
      }),
    ]);
    expect(first.usage.rowsRead).toBe(9);
    expect(second.usage.rowsRead).toBe(9);
  });

  test('result-only accounting reports scan blindness and rejects huge rows', () => {
    const budget = new ReadBudget(limits);
    expect(() =>
      budget.chargeReturned('postgres result', [{ content: 'x'.repeat(101) }]),
    ).toThrow(ReadSafetyFailure);
    expect(budget.usage).toEqual({
      rowsRead: 0,
      rowsReturned: 1,
      unmeasuredStatements: 1,
      returnedBytes: 108,
    });
  });

  test('result-only accounting charges every already-materialized row when a batch exceeds the budget', () => {
    const budget = new ReadBudget(limits);
    budget.chargeReturned('first batch', Array(6).fill(null));
    expect(() =>
      budget.chargeReturned('second batch', Array(6).fill(null)),
    ).toThrow(ReadSafetyFailure);
    expect(budget.usage.rowsReturned).toBe(12);
    expect(budget.usage.rowsRead).toBe(0);
  });

  test('UTF-8 accounting handles multibyte and unpaired surrogate data', () => {
    for (const value of [
      'ascii',
      'é',
      '漢字',
      '\ud83d\ude00',
      '\ud800',
      '\udc00',
      'a\ud800z',
    ]) {
      expect(utf8ByteLength(value)).toBe(
        new TextEncoder().encode(value).byteLength,
      );
    }
  });
});
