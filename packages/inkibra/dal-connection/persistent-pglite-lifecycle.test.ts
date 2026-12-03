import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPersistentPgliteDriver } from './create-driver';
import {
  createOnceAsync,
  createPersistentPgliteShutdownRegistry,
} from './persistent-pglite-lifecycle';
import {
  getPersistentPgliteStartupLockPath,
  inspectPgliteLock,
  PersistentPgliteAlreadyOwnedError,
  PersistentPgliteMalformedLockError,
  PersistentPgliteStaleLockError,
  PersistentPgliteStartupLockError,
  preparePersistentPgliteDataDir,
} from './persistent-pglite-lock';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).flatMap((dir) => [
      rm(dir, { force: true, recursive: true }),
      rm(getPersistentPgliteStartupLockPath(dir), {
        force: true,
        recursive: true,
      }),
    ]),
  );
});

async function createTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dal-pglite-lifecycle-'));
  tempDirs.push(dir);
  return dir;
}

function createProcessTarget() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    on(event: 'SIGINT' | 'SIGTERM' | 'beforeExit', listener: () => void) {
      const set = listeners.get(event) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(event, set);
    },
    off(event: 'SIGINT' | 'SIGTERM' | 'beforeExit', listener: () => void) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: 'SIGINT' | 'SIGTERM' | 'beforeExit') {
      for (const listener of listeners.get(event) ?? []) {
        listener();
      }
    },
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

describe('persistent PGlite lifecycle primitives', () => {
  test('createOnceAsync closes only once across repeated calls', async () => {
    let closeCount = 0;
    const closeOnce = createOnceAsync(async () => {
      closeCount += 1;
    });

    await Promise.all([closeOnce(), closeOnce(), closeOnce()]);

    expect(closeCount).toBe(1);
  });

  test('shutdown registry installs one listener per event and unregisters cleanly', () => {
    const target = createProcessTarget();
    const registry = createPersistentPgliteShutdownRegistry(target);
    const unregisterA = registry.register(async () => {});
    const unregisterB = registry.register(async () => {});

    expect(registry.callbackCount).toBe(2);
    expect(registry.installed).toBe(true);
    expect(target.listenerCount('SIGINT')).toBe(1);
    expect(target.listenerCount('SIGTERM')).toBe(1);
    expect(target.listenerCount('beforeExit')).toBe(1);

    unregisterA();
    expect(registry.callbackCount).toBe(1);
    expect(target.listenerCount('SIGINT')).toBe(1);

    unregisterB();
    expect(registry.callbackCount).toBe(0);
    expect(registry.installed).toBe(false);
    expect(target.listenerCount('SIGINT')).toBe(0);
    expect(target.listenerCount('SIGTERM')).toBe(0);
    expect(target.listenerCount('beforeExit')).toBe(0);
  });

  test('multiple register and unregister cycles do not leak listeners', () => {
    const target = createProcessTarget();
    const registry = createPersistentPgliteShutdownRegistry(target);

    for (let index = 0; index < 5; index += 1) {
      const unregister = registry.register(async () => {});
      expect(target.listenerCount('SIGINT')).toBe(1);
      unregister();
      expect(target.listenerCount('SIGINT')).toBe(0);
    }

    expect(registry.callbackCount).toBe(0);
  });

  test('signal listener runs callbacks and preserves termination', async () => {
    const target = createProcessTarget();
    const terminated: string[] = [];
    let closeCount = 0;
    const registry = createPersistentPgliteShutdownRegistry(target, (event) => {
      terminated.push(event);
    });
    registry.register(async () => {
      closeCount += 1;
    });

    target.emit('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(closeCount).toBe(1);
    expect(terminated).toEqual(['SIGTERM']);
  });
});

describe('persistent PGlite lock handling', () => {
  test('reports absent lock', async () => {
    const dir = await createTempDir();

    await expect(inspectPgliteLock(dir)).resolves.toMatchObject({
      status: 'absent',
    });
  });

  test('reports PGlite managed sentinel lock as reusable', async () => {
    const dir = await createTempDir();
    const lockPath = join(dir, 'postmaster.pid');
    await writeFile(lockPath, '-42\n/tmp/pglite/base\n1778811397\n5432\n');

    await expect(inspectPgliteLock(dir)).resolves.toMatchObject({
      status: 'pglite-managed',
    });
    await expect(
      preparePersistentPgliteDataDir(dir, 'remove-if-owner-dead'),
    ).resolves.toEqual({});
    await expect(readFile(lockPath, 'utf8')).resolves.toContain('-42');
  });

  test('reports live owner and leaves lock file untouched', async () => {
    const dir = await createTempDir();
    const lockPath = join(dir, 'postmaster.pid');
    await writeFile(lockPath, `${process.pid}\n`);

    await expect(
      preparePersistentPgliteDataDir(dir, 'remove-if-owner-dead'),
    ).rejects.toBeInstanceOf(PersistentPgliteAlreadyOwnedError);
    await expect(readFile(lockPath, 'utf8')).resolves.toContain(
      String(process.pid),
    );
  });

  test('removes dead-owner lock only when policy allows it', async () => {
    const dir = await createTempDir();
    const lockPath = join(dir, 'postmaster.pid');
    await writeFile(lockPath, '42424242\n');

    const preparation = await preparePersistentPgliteDataDir(
      dir,
      'remove-if-owner-dead',
    );
    expect(preparation.removedStaleLock).toEqual({
      path: lockPath,
      pid: 42424242,
    });

    await expect(readFile(lockPath, 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  test('fails dead-owner lock when policy is fail', async () => {
    const dir = await createTempDir();
    const lockPath = join(dir, 'postmaster.pid');
    await writeFile(lockPath, '42424242\n');

    await expect(
      preparePersistentPgliteDataDir(dir, 'fail'),
    ).rejects.toBeInstanceOf(PersistentPgliteStaleLockError);
    await expect(readFile(lockPath, 'utf8')).resolves.toContain('42424242');
  });

  test('fails malformed lock and leaves file untouched', async () => {
    const dir = await createTempDir();
    const lockPath = join(dir, 'postmaster.pid');
    await writeFile(lockPath, 'not-a-pid\n');

    await expect(
      preparePersistentPgliteDataDir(dir, 'remove-if-owner-dead'),
    ).rejects.toBeInstanceOf(PersistentPgliteMalformedLockError);
    await expect(readFile(lockPath, 'utf8')).resolves.toContain('not-a-pid');
  });

  test('does not execute automatic WAL reset commands', async () => {
    const lifecycleSource = await readFile(
      join(import.meta.dir, 'persistent-pglite-lock.ts'),
      'utf8',
    );
    const driverSource = await readFile(
      join(import.meta.dir, 'create-driver.ts'),
      'utf8',
    );

    expect(lifecycleSource).not.toContain('node:child_process');
    expect(lifecycleSource).not.toContain('Bun.spawn');
    expect(driverSource).not.toContain('node:child_process');
    expect(driverSource).not.toContain('Bun.spawn');
  });
});

describe('createPersistentPgliteDriver', () => {
  test('creates persistent PGlite driver and disconnect is idempotent', async () => {
    const dir = await createTempDir();
    const driver = await createPersistentPgliteDriver({
      dataDir: dir,
      installProcessShutdownHook: false,
    });

    await driver.disconnect();
    await driver.disconnect();
  });

  test('reopens persistent PGlite data directory after clean disconnect', async () => {
    const dir = await createTempDir();
    const first = await createPersistentPgliteDriver({
      dataDir: dir,
      installProcessShutdownHook: false,
    });

    await first.disconnect();

    const second = await createPersistentPgliteDriver({
      dataDir: dir,
      installProcessShutdownHook: false,
    });
    await second.disconnect();
  });

  test('serializes stale-lock cleanup across concurrent persistent opens', async () => {
    const dir = await createTempDir();
    await writeFile(join(dir, 'postmaster.pid'), '42424242\n');
    const firstRemoved: Array<{ pid: number; path: string }> = [];
    const secondRemoved: Array<{ pid: number; path: string }> = [];

    const [first, second] = await Promise.allSettled([
      createPersistentPgliteDriver({
        dataDir: dir,
        installProcessShutdownHook: false,
        onStaleLockRemoved: (lock) => firstRemoved.push(lock),
      }),
      createPersistentPgliteDriver({
        dataDir: dir,
        installProcessShutdownHook: false,
        onStaleLockRemoved: (lock) => secondRemoved.push(lock),
      }),
    ]);

    const fulfilled = [first, second].filter(
      (
        result,
      ): result is PromiseFulfilledResult<
        Awaited<ReturnType<typeof createPersistentPgliteDriver>>
      > => result.status === 'fulfilled',
    );
    const rejected = [first, second].filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(
      PersistentPgliteStartupLockError,
    );
    expect([...firstRemoved, ...secondRemoved]).toHaveLength(1);

    await fulfilled[0]?.value.disconnect();

    const reopened = await createPersistentPgliteDriver({
      dataDir: dir,
      installProcessShutdownHook: false,
    });
    await reopened.disconnect();
  });

  test('recovers orphaned startup lock left before owner file was written', async () => {
    const dir = await createTempDir();
    await mkdir(getPersistentPgliteStartupLockPath(dir));
    await new Promise((resolve) => setTimeout(resolve, 300));

    const driver = await createPersistentPgliteDriver({
      dataDir: dir,
      installProcessShutdownHook: false,
    });

    await driver.disconnect();
  });

  test('recovers dead-owner startup lock and preserves live or malformed locks', async () => {
    const deadDir = await createTempDir();
    const deadLockPath = getPersistentPgliteStartupLockPath(deadDir);
    await mkdir(deadLockPath);
    await writeFile(
      join(deadLockPath, 'owner.json'),
      JSON.stringify({ pid: 42424242 }),
    );

    const recovered = await createPersistentPgliteDriver({
      dataDir: deadDir,
      installProcessShutdownHook: false,
    });
    await recovered.disconnect();

    const liveDir = await createTempDir();
    const liveLockPath = getPersistentPgliteStartupLockPath(liveDir);
    await mkdir(liveLockPath);
    await writeFile(
      join(liveLockPath, 'owner.json'),
      JSON.stringify({ pid: process.pid }),
    );
    await expect(
      createPersistentPgliteDriver({
        dataDir: liveDir,
        installProcessShutdownHook: false,
      }),
    ).rejects.toBeInstanceOf(PersistentPgliteStartupLockError);

    const malformedDir = await createTempDir();
    const malformedLockPath = getPersistentPgliteStartupLockPath(malformedDir);
    await mkdir(malformedLockPath);
    await writeFile(join(malformedLockPath, 'owner.json'), '{');
    await expect(
      createPersistentPgliteDriver({
        dataDir: malformedDir,
        installProcessShutdownHook: false,
      }),
    ).rejects.toBeInstanceOf(PersistentPgliteStartupLockError);
  }, 10000);
});
