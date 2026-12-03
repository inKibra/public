import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const hasContainerEndpoints = Boolean(process.env.TEST_SUPPORT_POSTGRES_URL);

describe.skipIf(!hasContainerEndpoints)('shared container fixtures', () => {
  let pool: postgres.Sql;

  beforeAll(() => {
    pool = postgres(requireEnvironment('TEST_SUPPORT_POSTGRES_URL'), {
      max: 4,
    });
  });

  afterAll(async () => {
    await pool.end({ timeout: 5 });
  });

  test('PostgreSQL provides at least two independent backends', async () => {
    const first = await pool.reserve();
    const second = await pool.reserve();

    try {
      const [firstResult, secondResult] = await Promise.all([
        first`SELECT pg_backend_pid()::int AS backend_pid`,
        second`SELECT pg_backend_pid()::int AS backend_pid`,
      ]);
      const firstPid = firstResult[0]?.backend_pid;
      const secondPid = secondResult[0]?.backend_pid;

      expect(firstPid).toBeNumber();
      expect(secondPid).toBeNumber();
      expect(firstPid).not.toBe(secondPid);
    } finally {
      await Promise.all([first.release(), second.release()]);
    }
  });
});
