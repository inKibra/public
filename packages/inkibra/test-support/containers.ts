import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import postgres from 'postgres';
import type { StartedTestContainer } from 'testcontainers';

const POSTGRES_IMAGE = 'postgres:18-alpine';

export type ContainerLogs = {
  read: () => string;
  print: () => void;
  close: () => void;
};

export type TestContainerResource = {
  stop: () => Promise<void>;
};

export type PostgresTestContainer = TestContainerResource & {
  host: string;
  port: number;
  database: string;
  connectionString: string;
  logs: ContainerLogs;
};

export type ContainerService = 'PostgreSQL';

function createNamespace(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`;
}

async function captureLogs(
  service: ContainerService,
  container: Pick<StartedTestContainer, 'logs'>,
): Promise<ContainerLogs> {
  const chunks: string[] = [];
  const stream = await container.logs();
  stream.on('data', (chunk: unknown) => {
    chunks.push(String(chunk));
  });
  stream.on('error', (error) => {
    chunks.push(`\n[container log stream error: ${String(error)}]\n`);
  });

  return {
    read: () => chunks.join(''),
    print: () => {
      const output = chunks.join('').trim();
      console.error(`\n${service} container logs:`);
      console.error(output || '(no logs captured)');
    },
    close: () => stream.destroy(),
  };
}

async function runCleanup(
  actions: readonly (() => Promise<unknown>)[],
): Promise<void> {
  const results = await Promise.allSettled(
    actions.map(async (action) => action()),
  );
  const errors: unknown[] = [];
  for (const result of results) {
    if (result.status === 'rejected') errors.push(result.reason);
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, 'Test resource cleanup failed');
  }
}

export async function stopTestResources(
  resources: readonly TestContainerResource[],
): Promise<void> {
  await runCleanup(resources.map((resource) => () => resource.stop()));
}

async function cleanupFailure(
  error: unknown,
  actions: readonly (() => Promise<unknown>)[],
): Promise<unknown> {
  try {
    await runCleanup(actions);
  } catch (cleanupError) {
    return new AggregateError(
      [error, cleanupError],
      'Test resource setup failed and cleanup also failed',
    );
  }
  return error;
}

export function printContainerRuntimeDiagnostics(
  service: ContainerService,
  error: unknown,
): void {
  console.error(`Failed to start ${service} Testcontainer.`);
  console.error(String(error));
  console.error('\nContainer runtime diagnostics:');

  try {
    const dockerVersion = execFileSync(
      'docker',
      ['info', '--format', '{{.ServerVersion}}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    console.error(`- docker info: reachable (server version ${dockerVersion})`);
  } catch (dockerError) {
    console.error(`- docker info: unavailable (${String(dockerError)})`);
  }

  console.error(`- DOCKER_HOST: ${process.env.DOCKER_HOST ?? '(not set)'}`);
  console.error(
    `- TESTCONTAINERS_HOST_OVERRIDE: ${process.env.TESTCONTAINERS_HOST_OVERRIDE ?? '(not set)'}`,
  );
  console.error('\nEnsure Docker is running and reachable from this shell.');
}

export async function startPostgresContainer(): Promise<PostgresTestContainer> {
  const database = createNamespace('inkibra_test');
  const user = 'inkibra_test';
  const password = randomUUID();
  let container: StartedPostgreSqlContainer;

  try {
    container = await new PostgreSqlContainer(POSTGRES_IMAGE)
      .withDatabase(database)
      .withUsername(user)
      .withPassword(password)
      .start();
  } catch (error) {
    printContainerRuntimeDiagnostics('PostgreSQL', error);
    throw error;
  }

  const cleanupActions: (() => Promise<unknown>)[] = [
    () => container.stop({ timeout: 10_000 }),
  ];
  let printLogs: (() => void) | undefined;
  try {
    const connectionString = container.getConnectionUri();
    const logs = await captureLogs('PostgreSQL', container);
    printLogs = () => logs.print();
    cleanupActions.push(async () => logs.close());
    const sql = postgres(connectionString, {
      connect_timeout: 10,
      idle_timeout: 5,
      max: 4,
    });
    cleanupActions.push(() => sql.end({ timeout: 5 }));
    // raw-sql: container readiness probe; shared test infrastructure has no DAL collection to query.
    await sql`SELECT 1`;
    await sql.end({ timeout: 5 });
    cleanupActions.pop();
    let stopPromise: Promise<void> | undefined;

    return {
      host: container.getHost(),
      port: container.getPort(),
      database: container.getDatabase(),
      connectionString,
      logs,
      stop: () => {
        stopPromise ??= runCleanup(cleanupActions);
        return stopPromise;
      },
    };
  } catch (error) {
    printLogs?.();
    printContainerRuntimeDiagnostics('PostgreSQL', error);
    throw await cleanupFailure(error, cleanupActions);
  }
}
