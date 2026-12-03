import { SQL } from 'bun';
import { drizzle } from 'drizzle-orm/bun-sql';
import {
  type DrizzleConfiguration,
  DrizzleDriver,
  HYPERDRIVE_MAX_CLIENT_CONNECTIONS,
} from './drivers/drizzle-driver';

/**
 * A driver over a Bun `SQL` client the caller already holds: a platform's
 * database binding, whose host opened the connection and keeps the
 * credentials. The caller owns the client, so `disconnect()` leaves it open.
 *
 * `createDriver` is for a URL this process connects to itself.
 */
export function createBunSqlDriver(
  client: SQL,
  options: {
    schemaManagement?: ConstructorParameters<
      typeof DrizzleDriver
    >[0]['schemaManagement'];
  } = {},
): DrizzleDriver {
  return DrizzleDriver.fromDb({
    db: drizzle({ client }),
    client: { end: async () => {} },
    driverType: 'bun-sql',
    schemaManagement: options.schemaManagement,
  });
}

/**
 * What `new DrizzleDriver(configuration)` is, on Bun's own client: the
 * process connects with `connectionString` itself and owns the client, so
 * `disconnect()` closes it. Statements are prepared (named), as the
 * postgres.js driver's are. A Hyperdrive string (`pooler: 'hyperdrive'`)
 * keeps the same connection budget; its origin TLS is Hyperdrive's.
 */
export function createBunSqlConnectionDriver(
  configuration: DrizzleConfiguration,
): DrizzleDriver {
  const max = configuration.maxConnections ?? 10;
  const client = new SQL(configuration.connectionString, {
    max:
      configuration.pooler === 'hyperdrive'
        ? Math.min(max, HYPERDRIVE_MAX_CLIENT_CONNECTIONS)
        : max,
    idleTimeout: configuration.idleTimeout ?? 20,
    connectionTimeout: configuration.connectTimeout ?? 10,
    prepare: true,
    ...(configuration.ssl === undefined
      ? {}
      : { tls: configuration.ssl !== false }),
  });
  return DrizzleDriver.fromDb({
    db: drizzle({ client }),
    client: { end: (options) => client.close(options) },
    driverType: 'bun-sql',
    schemaManagement: configuration.schemaManagement,
    acquireTimeoutMs: configuration.acquireTimeoutMs,
  });
}
