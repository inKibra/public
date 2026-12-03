import { describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Operators } from '@inkibra/filters';
import { Logger } from '@inkibra/logger';
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../../collection-builder';
import { Index } from '../../declarations';
import { DrizzleDriver } from '../../drivers/drizzle-driver';
import { isDbCasConflict } from '../../error-codes';

type Claim = ModelBase & { type: 'CLAIM'; owner: string };
const logger = Logger.createLogger('postgres-concurrency', {}, 'fatal');

async function concurrentFixture(url: string) {
  const firstClient = postgres(url, { max: 1 });
  const secondClient = postgres(url, { max: 1 });
  const firstStatements: string[] = [];
  const first = DrizzleDriver.fromDb({
    db: drizzle(firstClient, {
      logger: {
        logQuery(query) {
          firstStatements.push(query);
        },
      },
    }),
  });
  const second = DrizzleDriver.fromDb({ db: drizzle(secondClient) });
  const name = `concurrency_${crypto.randomUUID().replaceAll('-', '')}`;
  const collection = defineCollection(name)
    .addModel('CLAIM', {
      version: 1,
      indexes: {},
      discriminator: discriminatorByType<Claim>('CLAIM'),
    })
    .build();
  try {
    await collection.initialize(logger, first, { createIfNotExists: true });
    await collection.initialize(logger, second, { createIfNotExists: true });
    const [firstPid, secondPid] = await Promise.all([
      firstClient`SELECT pg_backend_pid() AS pid`,
      secondClient`SELECT pg_backend_pid() AS pid`,
    ]);
    expect(firstPid[0]?.pid).not.toBe(secondPid[0]?.pid);
    return {
      first,
      second,
      collection,
      firstStatements,
      async close() {
        try {
          await firstClient`DROP TABLE ${firstClient(name)}`;
        } finally {
          await Promise.all([firstClient.end(), secondClient.end()]);
        }
      },
    };
  } catch (error) {
    await Promise.all([firstClient.end(), secondClient.end()]);
    throw error;
  }
}

const connectionString = process.env.DAL_POSTGRES_INTEGRATION_URL;

describe.skipIf(!connectionString)(
  'PostgreSQL multi-backend concurrency',
  () => {
    if (!connectionString) return;
    test('[postgres-container] serializable bound handles reject an overlapping stale snapshot', async () => {
      const fixture = await concurrentFixture(connectionString);
      try {
        const first = fixture.collection.bind(fixture.first).models.CLAIM;
        (
          await first.insert(logger, {
            id: 'claim',
            type: 'CLAIM',
            owner: 'unclaimed',
          })
        )._unsafeUnwrap();
        await using firstTx = await fixture.first.beginTransaction({
          isolation: 'serializable',
        });
        await using secondTx = await fixture.second.beginTransaction({
          isolation: 'serializable',
        });
        try {
          const firstBound = fixture.collection.bind(firstTx).models.CLAIM;
          const secondBound = fixture.collection.bind(secondTx).models.CLAIM;
          const firstSnapshot = (
            await firstBound.get(logger, 'claim')
          )._unsafeUnwrap().value;
          const secondSnapshot = (
            await secondBound.get(logger, 'claim')
          )._unsafeUnwrap().value;
          if (!firstSnapshot || !secondSnapshot)
            throw new Error('Missing claim snapshots');
          (
            await firstBound.replace(
              logger,
              { ...firstSnapshot.value, owner: 'first' },
              { cas: firstSnapshot.cas },
            )
          )._unsafeUnwrap();
          (await firstTx.commit())._unsafeUnwrap();
          const stale = await secondBound.replace(
            logger,
            { ...secondSnapshot.value, owner: 'second' },
            { cas: secondSnapshot.cas },
          );
          expect(stale.isErr()).toBe(true);
          if (stale.isOk())
            throw new Error('Serializable stale writer committed');
          expect(stale.error.data.pgCode).toBe('40001');
          (await secondTx.rollback())._unsafeUnwrap();
          expect(
            (await first.get(logger, 'claim'))._unsafeUnwrap().value?.value
              .owner,
          ).toBe('first');
        } catch (error) {
          await firstTx.rollback();
          await secondTx.rollback();
          throw error;
        }
      } finally {
        await fixture.close();
      }
    });

    test('[postgres-container] retained deletion races one CAS update and preserves the winner', async () => {
      const fixture = await concurrentFixture(connectionString);
      try {
        const first = fixture.collection.bind(fixture.first).models.CLAIM;
        const second = fixture.collection.bind(fixture.second).models.CLAIM;
        (
          await first.insert(logger, {
            id: 'claim',
            type: 'CLAIM',
            owner: 'original',
          })
        )._unsafeUnwrap();
        const snapshot = (await first.get(logger, 'claim'))._unsafeUnwrap()
          .value;
        if (!snapshot) throw new Error('Missing claim snapshot');
        fixture.firstStatements.length = 0;
        const [removed, replaced] = await Promise.all([
          first.remove(logger, 'claim', { cas: snapshot.cas }),
          second.replace(
            logger,
            { ...snapshot.value, owner: 'writer' },
            { cas: snapshot.cas },
          ),
        ]);
        expect(Number(removed.isOk()) + Number(replaced.isOk())).toBe(1);
        const loser = removed.isErr() ? removed : replaced;
        if (loser.isOk()) throw new Error('Both stale writers succeeded');
        expect(isDbCasConflict(loser.error)).toBe(true);
        expect(fixture.firstStatements).toHaveLength(1);
        expect(
          fixture.firstStatements[0]?.trimStart().startsWith('UPDATE'),
        ).toBe(true);
        const retained = (
          await first.get(logger, 'claim', { includeDeleted: true })
        )._unsafeUnwrap().value;
        if (!retained) throw new Error('Deletion purged the claim');
        expect(retained.value.owner).toBe(
          removed.isOk() ? 'original' : 'writer',
        );
        if (removed.isOk()) {
          expect(
            (await first.get(logger, 'claim'))._unsafeUnwrap().value,
          ).toBeUndefined();
          (
            await first.restore(logger, 'claim', { cas: retained.cas })
          )._unsafeUnwrap();
          expect(
            (await first.get(logger, 'claim'))._unsafeUnwrap().value?.value
              .owner,
          ).toBe('original');
        } else {
          expect(retained.value.deleted).toBeUndefined();
        }
      } finally {
        await fixture.close();
      }
    });

    test('[postgres-container] two backends claim distinct rows with FOR UPDATE SKIP LOCKED', async () => {
      const pool = postgres(connectionString, { max: 4 });

      try {
        await pool`
          CREATE TABLE driver_contract_claims (
            id integer PRIMARY KEY,
            status text NOT NULL
          )
        `;
        await pool`
          INSERT INTO driver_contract_claims (id, status)
          VALUES (1, 'pending'), (2, 'pending')
        `;

        const first = await pool.reserve();
        let firstBegun = false;
        try {
          const second = await pool.reserve();
          let secondBegun = false;
          try {
            await first`BEGIN`;
            firstBegun = true;
            await second`BEGIN`;
            secondBegun = true;
            const [firstPid, secondPid] = await Promise.all([
              first`SELECT pg_backend_pid()::int AS backend_pid`,
              second`SELECT pg_backend_pid()::int AS backend_pid`,
            ]);
            expect(firstPid[0]?.backend_pid).not.toBe(
              secondPid[0]?.backend_pid,
            );

            const firstClaim = await first`
              SELECT id
              FROM driver_contract_claims
              WHERE status = 'pending'
              ORDER BY id
              LIMIT 1
              FOR UPDATE SKIP LOCKED
            `;
            await second`SET LOCAL lock_timeout = '250ms'`;
            const secondClaim = await second`
              SELECT id
              FROM driver_contract_claims
              WHERE status = 'pending'
              ORDER BY id
              LIMIT 1
              FOR UPDATE SKIP LOCKED
            `;

            expect(firstClaim[0]?.id).toBe(1);
            expect(secondClaim[0]?.id).toBe(2);
          } finally {
            try {
              if (secondBegun) await second`ROLLBACK`;
            } finally {
              second.release();
            }
          }
        } finally {
          try {
            if (firstBegun) await first`ROLLBACK`;
          } finally {
            first.release();
          }
        }
      } finally {
        try {
          await pool`DROP TABLE IF EXISTS driver_contract_claims`;
        } finally {
          await pool.end({ timeout: 5 });
        }
      }
    });

    test('[postgres-container] a transported page cursor continues on an independently connected driver', async () => {
      type Entry = ModelBase & { type: 'ENTRY'; group: string; rank: number };
      const name = `cursor_${crypto.randomUUID().replaceAll('-', '')}`;
      const collection = defineCollection(name)
        .addModel('ENTRY', {
          version: 1,
          indexes: {
            byGroupRank: Index.value({ fields: ['group', 'rank', 'id'] }),
          },
          discriminator: discriminatorByType<Entry>('ENTRY'),
        })
        .build();
      // Two servers serving the same database: separate drivers and pools.
      const producer = new DrizzleDriver({
        connectionString,
        maxConnections: 1,
      });
      const consumer = new DrizzleDriver({
        connectionString,
        maxConnections: 1,
      });
      const selection = {
        filter: { group: { operator: Operators.EQUAL, value: 'a' } },
        orderBy: [
          { field: 'rank', direction: 'ASC' },
          { field: 'id', direction: 'ASC' },
        ],
      } as const;
      try {
        await collection.initialize(logger, producer, {
          createIfNotExists: true,
        });
        await collection.initialize(logger, consumer, {
          createIfNotExists: true,
        });
        const produced = collection.bind(producer).models.ENTRY;
        (
          await produced.insertMany(logger, [
            { id: 'a', type: 'ENTRY', group: 'a', rank: 1 },
            { id: 'b', type: 'ENTRY', group: 'a', rank: 2 },
            { id: 'c', type: 'ENTRY', group: 'a', rank: 3 },
          ])
        )._unsafeUnwrap();
        const first = (
          await produced.findPage(logger, { ...selection, page: { size: 2 } })
        )._unsafeUnwrap().value;
        expect(first.items.map((row) => row.id)).toEqual(['a', 'b']);
        if (first.nextCursor === undefined)
          throw new Error('Expected continuation');
        const consumed = collection.bind(consumer).models.ENTRY;
        const next = await consumed.findPage(logger, {
          ...selection,
          page: { size: 2, after: { untrusted: `${first.nextCursor}` } },
        });
        expect(next._unsafeUnwrap().value.items.map((row) => row.id)).toEqual([
          'c',
        ]);
        const forged = await consumed.findPage(logger, {
          ...selection,
          page: {
            size: 2,
            after: {
              untrusted: JSON.stringify({
                fingerprint: 'forged',
                position: [1, 'a'],
              }),
            },
          },
        });
        expect(forged.isErr() && forged.error.data.kind).toBe('invalid-query');
      } finally {
        try {
          await producer.executeRaw(logger, `DROP TABLE IF EXISTS "${name}"`);
        } finally {
          await Promise.all([producer.disconnect(), consumer.disconnect()]);
        }
      }
    });
  },
);
