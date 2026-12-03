/**
 * Single-connection transaction and CAS behavior.
 *
 * These PGlite cases exercise transaction-bound handles and sequential stale
 * tokens, not concurrent isolation. The PostgreSQL integration suite proves
 * overlapping serializable snapshots and CAS contention on distinct backends.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { Operators } from '@inkibra/filters';
import { Logger } from '@inkibra/logger';
import { drizzle } from 'drizzle-orm/pglite';
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../collection-builder';
import { Index, Key } from '../declarations';
import { isDbCasConflict } from '../error-codes';
import { DrizzleDriver } from '../drivers/drizzle-driver';

const mockLogger = Logger.createLogger('serializable-tx-cas', {}, 'fatal');

interface Claim extends ModelBase {
  id: string;
  type: 'CLAIM';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  ownerId: string;
  status: 'acquiring' | 'issued';
}

describe('Serializable-tx claim-shaped proof and CAS-conflict path', () => {
  let driver: DrizzleDriver;
  let pglite: PGlite;

  beforeEach(async () => {
    pglite = new PGlite();
    const db = drizzle(pglite);
    driver = DrizzleDriver.fromDb({ db });
  });

  afterEach(async () => {
    await pglite.close();
  });

  test('read -> replace-with-CAS inside a serializable transaction on a ModelDAL handle', async () => {
    const social = defineCollection('serializable_claim_test')
      .addPartition('owner_partition', { key: [Key.text<Claim['ownerId']>()] })
      .addModel('CLAIM', {
        version: 1,
        indexes: {
          byOwner: Index.value({ fields: ['ownerId'] }),
          byStatus: Index.value({ fields: ['status'] }),
        },
        partitions: { owner_partition: ['ownerId'] },
        discriminator: discriminatorByType<Claim>('CLAIM'),
      })
      .build();

    await social.initialize(mockLogger, driver, { createIfNotExists: true });

    const inserted = await social.bind(driver).models.CLAIM.insert(mockLogger, {
      id: 'claim_1',
      type: 'CLAIM',
      ownerId: 'owner_1',
      status: 'acquiring',
    });
    if (inserted.isErr()) throw inserted.error;

    await using tx = await driver.beginTransaction({
      isolation: 'serializable',
    });

    // Claim-shaped: get -> replace with the read CAS, all inside the tx.
    // No outer-driver read while the tx is open (PGlite single-connection
    // deadlock — drizzle-driver.test.ts:1423-1424).
    const bound = social.bind(tx);
    const current = await bound.models.CLAIM.get(mockLogger, 'claim_1');
    if (current.isErr()) throw current.error;
    if (!current.value.value)
      throw new Error('expected claim row to exist in-tx');
    const { value: claim, cas } = current.value.value;
    expect(claim.status).toBe('acquiring');

    const replaced = await bound.models.CLAIM.replace(
      mockLogger,
      { ...claim, status: 'issued' },
      { cas },
    );
    if (replaced.isErr()) throw replaced.error;

    await tx.commit();

    // Outer-driver assertion AFTER commit — the row is present with the
    // in-tx write applied.
    const afterCommit = await social
      .bind(driver)
      .models.CLAIM.get(mockLogger, 'claim_1');
    if (afterCommit.isErr()) throw afterCommit.error;
    expect(afterCommit.value.value?.value.status).toBe('issued');
  });

  test('CAS conflict on the non-tx path: a write racing between get and replace is refused, not silently accepted', async () => {
    const social = defineCollection('cas_conflict_test')
      .addPartition('owner_partition', { key: [Key.text<Claim['ownerId']>()] })
      .addModel('CLAIM', {
        version: 1,
        indexes: {
          byOwner: Index.value({ fields: ['ownerId'] }),
          byStatus: Index.value({ fields: ['status'] }),
        },
        partitions: { owner_partition: ['ownerId'] },
        discriminator: discriminatorByType<Claim>('CLAIM'),
      })
      .build();

    await social.initialize(mockLogger, driver, { createIfNotExists: true });

    const inserted = await social.bind(driver).models.CLAIM.insert(mockLogger, {
      id: 'claim_2',
      type: 'CLAIM',
      ownerId: 'owner_2',
      status: 'acquiring',
    });
    if (inserted.isErr()) throw inserted.error;

    // Reader A reads the row and holds its (soon-to-be-stale) CAS token.
    const readerA = await social
      .bind(driver)
      .models.CLAIM.get(mockLogger, 'claim_2');
    if (readerA.isErr()) throw readerA.error;
    if (!readerA.value.value) throw new Error('expected claim row to exist');
    const { value: claimForA, cas: staleCas } = readerA.value.value;

    // A concurrent writer races in between reader A's read and its write,
    // advancing the CAS.
    const readerB = await social
      .bind(driver)
      .models.CLAIM.get(mockLogger, 'claim_2');
    if (readerB.isErr()) throw readerB.error;
    if (!readerB.value.value) throw new Error('expected claim row to exist');
    const { value: claimForB, cas: casForB } = readerB.value.value;
    const writerB = await social
      .bind(driver)
      .models.CLAIM.replace(
        mockLogger,
        { ...claimForB, status: 'issued' },
        { cas: casForB },
      );
    if (writerB.isErr()) throw writerB.error;

    // Reader A's replace, using the now-stale CAS, must be refused —
    // asserting a CAS-mismatch error, never a silent overwrite of B's
    // write.
    const staleReplace = await social
      .bind(driver)
      .models.CLAIM.replace(
        mockLogger,
        { ...claimForA, status: 'issued' },
        { cas: staleCas },
      );
    expect(staleReplace.isErr()).toBe(true);
    if (staleReplace.isErr()) {
      expect(staleReplace.error.code).toBe('DB_QUERY');
      expect(isDbCasConflict(staleReplace.error)).toBe(true);
    }

    // B's write survived; A's stale write did not silently apply.
    const finalState = await social
      .bind(driver)
      .models.CLAIM.findOne(mockLogger, {
        filter: { ownerId: { operator: Operators.EQUAL, value: 'owner_2' } },
      });
    if (finalState.isErr()) throw finalState.error;
    expect(finalState.value.value?.status).toBe('issued');
  });
});
