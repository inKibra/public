import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const staleLockMs = 10 * 60 * 1000;

export async function withVoltraIosCheckLock(packageRoot, action) {
  const lockDir = path.join(packageRoot, '.voltra-ios-check.lock');
  const token = `${process.pid}:${Date.now()}`;
  async function acquire() {
    try {
      await mkdir(lockDir);
      await writeFile(path.join(lockDir, 'owner'), token);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const info = await stat(lockDir).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return acquire();
    if (Date.now() - info.mtimeMs > staleLockMs) {
      await rm(lockDir, { recursive: true, force: true });
      return acquire();
    }
    const owner = await readFile(path.join(lockDir, 'owner'), 'utf8').catch(
      () => 'unknown',
    );
    throw new Error(
      `Another Voltra iOS check is running (${owner.trim()}); retry after it finishes.`,
    );
  }
  let released = false;
  async function release() {
    if (released) return;
    released = true;
    await rm(lockDir, { recursive: true, force: true }).catch(() => {});
  }
  await acquire();
  const signalHandler = () => {
    rm(lockDir, { recursive: true, force: true }).finally(() =>
      process.exit(130),
    );
  };
  process.once('SIGINT', signalHandler);
  process.once('SIGTERM', signalHandler);
  try {
    return await action();
  } finally {
    process.removeListener('SIGINT', signalHandler);
    process.removeListener('SIGTERM', signalHandler);
    await release();
  }
}
