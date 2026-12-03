import type { Stats } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const STARTUP_LOCK_SUFFIX = '.inkibra-pglite-startup.lock';
const STARTUP_LOCK_RETRY_MS = 25;
const DEFAULT_STARTUP_LOCK_TIMEOUT_MS = 1000;
const STARTUP_LOCK_ORPHAN_GRACE_MS = 250;

export type PersistentPgliteStaleLockPolicy = 'fail' | 'remove-if-owner-dead';

export type PgliteLockStatus =
  | { status: 'absent'; path: string }
  | { status: 'pglite-managed'; path: string }
  | { status: 'owned-live'; pid: number; path: string }
  | { status: 'stale-dead-owner'; pid: number; path: string }
  | { status: 'malformed'; path: string; reason: string };

export type PersistentPgliteDataDirPreparation = {
  removedStaleLock?: { pid: number; path: string };
};

export class PersistentPgliteAlreadyOwnedError extends Error {
  public constructor(lock: { path: string; pid: number }) {
    super(
      `Persistent PGlite data directory is already owned by live process ${lock.pid} at ${lock.path}. Stop the owning process before starting another instance.`,
    );
    this.name = 'PersistentPgliteAlreadyOwnedError';
  }
}

export class PersistentPgliteMalformedLockError extends Error {
  public constructor(lock: { path: string; reason: string }) {
    super(
      `Persistent PGlite lock file is malformed at ${lock.path}: ${lock.reason}. Refusing to remove it automatically; verify no process owns the data directory before manual cleanup.`,
    );
    this.name = 'PersistentPgliteMalformedLockError';
  }
}

export class PersistentPgliteStaleLockError extends Error {
  public constructor(lock: { path: string; pid: number }) {
    super(
      `Persistent PGlite lock file at ${lock.path} points to dead process ${lock.pid}. Remove it only after verifying no process owns the data directory, or use staleLockPolicy: 'remove-if-owner-dead'.`,
    );
    this.name = 'PersistentPgliteStaleLockError';
  }
}

export class PersistentPgliteOpenError extends Error {
  public constructor(dataDir: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `Failed to open persistent PGlite data directory ${dataDir}: ${detail}. If this is a WAL/checkpoint failure, stop the app, preserve a byte-for-byte backup, then follow the manual PGlite recovery flow; automatic pg_resetwal is intentionally not performed.`,
      { cause },
    );
    this.name = 'PersistentPgliteOpenError';
  }
}

export class PersistentPgliteStartupLockError extends Error {
  public constructor(path: string, timeoutMs: number) {
    super(
      `Timed out acquiring persistent PGlite startup lock at ${path} after ${timeoutMs}ms. Another process may be opening this data directory; retry after verifying the owner is not stuck.`,
    );
    this.name = 'PersistentPgliteStartupLockError';
  }
}

export type PersistentPgliteStartupLock = {
  path: string;
  release: () => Promise<void>;
};

export function getPersistentPgliteStartupLockPath(dataDir: string): string {
  return `${dataDir}${STARTUP_LOCK_SUFFIX}`;
}

type PidLiveness = 'live' | 'dead';

type InspectPgliteLockOptions = {
  isPidLive?: (pid: number) => PidLiveness;
};

export async function inspectPgliteLock(
  dataDir: string,
  options: InspectPgliteLockOptions = {},
): Promise<PgliteLockStatus> {
  const path = join(dataDir, 'postmaster.pid');
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return { status: 'absent', path };
    }
    throw error;
  }

  const firstLine = content.split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine) {
    return { status: 'malformed', path, reason: 'missing pid line' };
  }

  if (firstLine === '-42') {
    return { status: 'pglite-managed', path };
  }

  const pid = Number(firstLine);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { status: 'malformed', path, reason: `invalid pid ${firstLine}` };
  }

  const liveness = options.isPidLive?.(pid) ?? getPidLiveness(pid);
  if (liveness === 'live') {
    return { status: 'owned-live', pid, path };
  }
  return { status: 'stale-dead-owner', pid, path };
}

export async function preparePersistentPgliteDataDir(
  dataDir: string,
  policy: PersistentPgliteStaleLockPolicy,
): Promise<PersistentPgliteDataDirPreparation> {
  const lock = await inspectPgliteLock(dataDir);
  switch (lock.status) {
    case 'absent':
    case 'pglite-managed':
      return {};
    case 'owned-live':
      throw new PersistentPgliteAlreadyOwnedError(lock);
    case 'malformed':
      throw new PersistentPgliteMalformedLockError(lock);
    case 'stale-dead-owner':
      if (policy === 'remove-if-owner-dead') {
        await rm(lock.path, { force: false });
        return { removedStaleLock: { pid: lock.pid, path: lock.path } };
      }
      throw new PersistentPgliteStaleLockError(lock);
  }
}

export async function acquirePersistentPgliteStartupLock(
  dataDir: string,
  options: { timeoutMs?: number } = {},
): Promise<PersistentPgliteStartupLock> {
  const path = getPersistentPgliteStartupLockPath(dataDir);
  const timeoutMs = options.timeoutMs ?? DEFAULT_STARTUP_LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  await mkdir(dataDir, { recursive: true });

  while (true) {
    try {
      await mkdir(path, { recursive: false });
      await writeFile(
        join(path, 'owner.json'),
        JSON.stringify(
          { pid: process.pid, createdAt: new Date().toISOString() },
          null,
          2,
        ),
      );
      return {
        path,
        release: async () => {
          await rm(path, { force: true, recursive: true });
        },
      };
    } catch (error) {
      if (!isAlreadyExistsError(error)) {
        throw error;
      }
      if (await removeDeadStartupLock(path)) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new PersistentPgliteStartupLockError(path, timeoutMs);
      }
      await sleep(STARTUP_LOCK_RETRY_MS);
    }
  }
}

async function removeDeadStartupLock(path: string): Promise<boolean> {
  let owner: unknown;
  try {
    owner = JSON.parse(
      await readFile(join(path, 'owner.json'), 'utf8'),
    ) as unknown;
  } catch (error) {
    if (isNotFoundError(error)) {
      return removeOrphanedStartupLock(path);
    }
    return false;
  }

  if (owner === null || typeof owner !== 'object' || !('pid' in owner)) {
    return false;
  }
  const pid = owner.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (getPidLiveness(pid) === 'live') {
    return false;
  }

  await rm(path, { force: true, recursive: true });
  return true;
}
async function removeOrphanedStartupLock(path: string): Promise<boolean> {
  let info: Stats;
  try {
    info = await stat(path);
  } catch (error) {
    if (isNotFoundError(error)) {
      return true;
    }
    throw error;
  }

  if (!info.isDirectory()) {
    return false;
  }
  if (Date.now() - info.mtimeMs < STARTUP_LOCK_ORPHAN_GRACE_MS) {
    return false;
  }

  await rm(path, { force: true, recursive: true });
  return true;
}

function getPidLiveness(pid: number): PidLiveness {
  try {
    process.kill(pid, 0);
    return 'live';
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ESRCH'
    ) {
      return 'dead';
    }
    return 'live';
  }
}

function isAlreadyExistsError(error: unknown): boolean {
  return isNodeErrorCode(error, 'EEXIST');
}

function isNotFoundError(error: unknown): boolean {
  return isNodeErrorCode(error, 'ENOENT');
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === code
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
