import { expect, test } from 'bun:test';
import { createTestDriver } from '@inkibra/dal-connection/create-driver';
import initLogger from '@inkibra/logger';
import { StreamsRuntime } from './streams-runtime';

test('joins append atomicity and preserves post-commit notification, replay, and ambient append behavior', async () => {
  const driver = await createTestDriver();
  const logger = initLogger('streams-runtime-joined-append-test');
  try {
    const runtime = await StreamsRuntime.create({ driver, logger });
    const streamKey = `joined:${crypto.randomUUID()}`;
    const controller = new AbortController();
    let wakeSettled = false;
    const wake = runtime.readWhenAvailable({
      streamKey,
      blockMs: 10_000,
      signal: controller.signal,
    });
    void wake.then(() => {
      wakeSettled = true;
    });
    await Promise.resolve();

    const rollbackTx = await driver.beginTransaction({
      isolation: 'serializable',
    });
    const rollback = await runtime.appendInTransaction(rollbackTx, {
      streamKey,
      event: 'discarded',
      data: { n: 0 },
    });
    expect(rollback.isOk()).toBe(true);
    await rollbackTx.rollback();
    await Promise.resolve();
    expect(wakeSettled).toBe(false);
    expect((await runtime.read({ streamKey }))._unsafeUnwrap()).toEqual({
      items: [],
    });

    const commitTx = await driver.beginTransaction({
      isolation: 'serializable',
    });
    const appended = await runtime.appendInTransaction(commitTx, {
      streamKey,
      event: 'committed',
      data: { n: 1 },
      idempotencyKey: 'joined-commit',
    });
    expect(appended.isOk() && appended.value.type === 'appended').toBe(true);
    await Promise.resolve();
    expect(wakeSettled).toBe(false);
    expect((await commitTx.commit()).isOk()).toBe(true);
    if (appended.isOk() && appended.value.type === 'appended') {
      runtime.notifyAppendCommitted(appended.value.notification);
    }
    expect((await wake)._unsafeUnwrap().items.map((item) => item.data)).toEqual(
      [{ n: 1 }],
    );

    const replayTx = await driver.beginTransaction({
      isolation: 'serializable',
    });
    const replay = await runtime.appendInTransaction(replayTx, {
      streamKey,
      event: 'committed',
      data: { n: 1 },
      idempotencyKey: 'joined-commit',
    });
    expect(replay.isOk() && replay.value.type === 'replayed').toBe(true);
    expect((await replayTx.commit()).isOk()).toBe(true);
    expect(
      (await runtime.read({ streamKey }))._unsafeUnwrap().items,
    ).toHaveLength(1);

    const ambient = await runtime.append({
      streamKey,
      event: 'ambient',
      data: { n: 2 },
    });
    expect(ambient.isOk()).toBe(true);
    expect(
      (await runtime.read({ streamKey }))
        ._unsafeUnwrap()
        .items.map((item) => item.data),
    ).toEqual([{ n: 1 }, { n: 2 }]);
    controller.abort();
  } finally {
    await driver.disconnect();
  }
});
