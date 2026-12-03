import { spawn } from 'node:child_process';
import { startPostgresContainer, stopTestResources } from '../../containers';

// Fail unless run() settles: if Bun's event loop drains while a container is
// still starting, the process exits without ever reaching process.exit below.
process.exitCode = 1;

async function run(): Promise<number> {
  const postgres = await startPostgresContainer();

  let code = 1;
  let runError: unknown;
  try {
    code = await new Promise<number>((resolve, reject) => {
      const child = spawn('bun', ['test', './__tests__/integration'], {
        stdio: 'inherit',
        env: {
          ...process.env,
          TEST_SUPPORT_POSTGRES_URL: postgres.connectionString,
        },
      });

      child.on('error', reject);
      child.on('exit', (exitCode) => resolve(exitCode ?? 1));
    });
  } catch (error) {
    runError = error;
  }

  if (code !== 0 || runError) {
    postgres.logs.print();
  }

  let cleanupError: unknown;
  try {
    await stopTestResources([postgres]);
  } catch (error) {
    cleanupError = error;
  }

  if (runError && cleanupError) {
    throw new AggregateError(
      [runError, cleanupError],
      'Integration test execution and cleanup both failed',
    );
  }
  if (runError) throw runError;
  if (cleanupError) {
    console.error(cleanupError);
    return 1;
  }
  return code;
}

run().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
