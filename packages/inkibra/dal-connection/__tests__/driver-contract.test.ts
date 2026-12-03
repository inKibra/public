import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { DrizzleDriver } from '../drivers/drizzle-driver';
import { runDriverContractSuite } from './driver-contract-suite';

runDriverContractSuite({
  tier: 'pglite',
  create: async () => {
    const pglite = new PGlite();
    const driver = DrizzleDriver.fromDb({
      db: drizzle(pglite),
      driverType: 'pglite',
    });
    return {
      driver,
      close: () => pglite.close(),
    };
  },
});
