import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import type { Logger } from '@inkibra/logger';
import type { Filter as FilterType } from '@inkibra/observable-cache';
import { Filter } from '@inkibra/observable-cache';
import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import type { DALConfig } from '../collections';
import { createCollection } from '../collections';
import type { CollectionSchema, Driver, TypedObjectBase } from '../driver';

// Import the base DrizzleDriver class
import { DrizzleDriver } from './drizzle-driver';
import { ReadBudget } from '../read-safety';
import {
  isRetryableTransactionError,
  TxCommitFailedErrorDescriptor,
} from '../error-codes';
import { err } from 'neverthrow';

// Mock logger for testing
function createMockLogger(): Logger {
  let base: Pick<Logger, 'child' | 'info' | 'warn' | 'debug' | 'error'>;
  base = {
    child: () => base as unknown as Logger,
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
  };
  return base as unknown as Logger;
}

const mockLogger = createMockLogger();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Create a DrizzleDriver instance backed by PGlite.
 *
 * Goes through the real factory: building with Object.create skips every
 * field initializer on the class, which is what left circuitBreakerErrors
 * undefined and turned the first transient error into a TypeError instead
 * of a retry.
 */
function createPGliteDriver(pglite: PGlite): Driver {
  return DrizzleDriver.fromDb({ db: drizzle(pglite), driverType: 'pglite' });
}

// Test types
interface Post extends TypedObjectBase {
  type: 'POST';
  id: string;
  postId: string;
  authorId: string;
  title: string;
  content: string;
  status: 'draft' | 'published';
  publishedAt?: string;
  tags: string[];
  created: string;
  modified: string;
}

interface Comment extends TypedObjectBase {
  type: 'COMMENT';
  id: string;
  postId: string;
  authorId: string;
  content: string;
  created: string;
  modified: string;
}

const isPost = (data: unknown): data is Post =>
  isRecord(data) && data['type'] === 'POST';
const isComment = (data: unknown): data is Comment =>
  isRecord(data) && data['type'] === 'COMMENT';

describe('DrizzleDriver with Generated Columns', () => {
  let pglite: PGlite;
  let driver: Driver;

  beforeAll(async () => {
    // Create in-memory PGlite instance
    pglite = new PGlite();

    // Create driver that uses PGlite
    driver = createPGliteDriver(pglite);
  });

  afterAll(async () => {
    await pglite.close();
  });

  test('bounds null reads and rolls back writes after cumulative result-budget exhaustion', async () => {
    const collection = 'read_budget_limits';
    await driver.ensureCollection(
      mockLogger,
      {
        name: collection,
        dals: [{ type: 'POST' }],
      },
      { createIfNotExists: true },
    );
    const rows: Post[] = Array.from({ length: 150 }, (_, index) => ({
      id: `budget-${index}`,
      type: 'POST',
      postId: `budget-${index}`,
      authorId: 'budget-author',
      title: `Post ${index}`,
      content: 'retained content',
      status: 'published',
      tags: [],
      created: '2026-10-13T00:00:00.000Z',
      modified: '2026-10-13T00:00:00.000Z',
    }));
    const inserted = await driver.insertMany(mockLogger, collection, rows);
    expect(inserted.isOk()).toBe(true);
    const bounded = await driver.find<Post>(mockLogger, collection, 'POST', {
      limit: null,
    });
    const unlimited = await driver.find<Post>(mockLogger, collection, 'POST', {
      limit: Infinity,
    });
    expect(bounded._unsafeUnwrap().value).toHaveLength(100);
    expect(unlimited._unsafeUnwrap().value).toHaveLength(150);
    const oversized = await driver.find<Post>(mockLogger, collection, 'POST', {
      limit: 10001,
    });
    expect(oversized._unsafeUnwrapErr().data.kind).toBe('invalid-query');
    const budget = new ReadBudget({
      rowsRead: 110,
      returnedBytes: 1000000,
      maxPageSize: 1000,
    });
    await budget.run(async () => {
      const first = await driver.find<Post>(mockLogger, collection, 'POST', {
        limit: 75,
      });
      expect(first._unsafeUnwrap().value).toHaveLength(75);
      const tx = await driver.beginTransaction();
      const created = await tx.insert(mockLogger, collection, {
        id: 'budget-rollback',
        type: 'POST',
        created: '2026-10-13T00:00:00.000Z',
        modified: '2026-10-13T00:00:00.000Z',
      });
      expect(created.isOk()).toBe(true);
      const second = await tx.find<Post>(mockLogger, collection, 'POST', {
        limit: 75,
      });
      expect(second._unsafeUnwrapErr().data.kind).toBe('read-budget-exceeded');
      const later = await tx.get<Post>(mockLogger, collection, 'budget-0');
      expect(later._unsafeUnwrapErr().data.kind).toBe('read-budget-exceeded');
      const committed = await tx.commit();
      expect(committed.isErr()).toBe(true);
    });
    expect(budget.usage.unmeasuredStatements).toBeGreaterThan(0);
    expect(budget.usage.rowsRead).toBe(0);
    const rolledBack = await driver.get(
      mockLogger,
      collection,
      'budget-rollback',
    );
    expect(rolledBack._unsafeUnwrap().value).toBeUndefined();
    const byteResult = await new ReadBudget({
      rowsRead: 1000,
      returnedBytes: 1,
      maxPageSize: 1000,
    }).run(() => driver.get(mockLogger, collection, 'budget-0'));
    expect(byteResult._unsafeUnwrapErr().data.kind).toBe(
      'read-budget-exceeded',
    );
  });
  test('does not commit a retry after another query exhausts the invocation budget', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    let interrupted = false;
    const db = new Proxy(drizzle(pglite), {
      get(target, property) {
        if (property === 'execute')
          return async (query: SQL) => {
            if (armed && !interrupted) {
              interrupted = true;
              entered.resolve();
              await release.promise;
              throw Object.assign(new Error('connection reset'), {
                code: 'ECONNRESET',
              });
            }
            return target.execute(query);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const retryDriver = DrizzleDriver.fromDb({ db, driverType: 'pglite' });
    const collection = 'read_budget_retry';
    await retryDriver.ensureCollection(
      mockLogger,
      {
        name: collection,
        dals: [{ type: 'ROW' }],
      },
      { createIfNotExists: true },
    );
    armed = true;
    const budget = new ReadBudget({
      rowsRead: 1,
      returnedBytes: 1000,
      maxPageSize: 1000,
    });
    await budget.run(async () => {
      const pending = retryDriver.insert(mockLogger, collection, {
        id: 'must-not-commit',
        type: 'ROW',
        created: '2026-10-13T00:00:00.000Z',
        modified: '2026-10-13T00:00:00.000Z',
      });
      await entered.promise;
      try {
        expect(() => budget.charge('concurrent read', 2, 0)).toThrow();
      } finally {
        release.resolve();
      }
      expect((await pending)._unsafeUnwrapErr().data.kind).toBe(
        'read-budget-exceeded',
      );
    });
    const absent = await retryDriver.get(
      mockLogger,
      collection,
      'must-not-commit',
    );
    expect(absent._unsafeUnwrap().value).toBeUndefined();
  });
  test('should create table with generated columns for partitions', async () => {
    const schema: CollectionSchema = {
      name: 'social',
      dals: [
        {
          type: 'POST',
          valueIndexes: ['authorId', 'status'],
          arrayIndexes: ['tags'],
          partitions: [
            {
              name: 'post_partition',
              valueField: 'postId', // Changed to postId so both types use same field
            },
          ],
        },
        {
          type: 'COMMENT',
          valueIndexes: ['authorId'],
          partitions: [
            {
              name: 'post_partition',
              valueField: 'postId',
            },
          ],
        },
      ],
    };

    await driver.ensureCollection(mockLogger, schema, {
      createIfNotExists: true,
    });

    // Check that table was created with generated columns
    const result = await pglite.query(`
      SELECT column_name, data_type, is_generated
      FROM information_schema.columns
      WHERE table_name = 'social'
      ORDER BY ordinal_position;
    `);

    const columns = result.rows.flatMap((r) => {
      if (!isRecord(r)) return [];
      const name = r['column_name'];
      const type = r['data_type'];
      const generated = r['is_generated'];
      if (typeof name !== 'string' || typeof type !== 'string') return [];
      return [{ name, type, generated: String(generated) }];
    });

    // Check base columns exist
    expect(columns.find((c) => c.name === 'id')).toBeTruthy();
    expect(columns.find((c) => c.name === 'type')).toBeTruthy();
    expect(columns.find((c) => c.name === 'data')).toBeTruthy();

    // Check generated partition column exists
    const partitionCol = columns.find((c) => c.name === 'part_post_partition');
    expect(partitionCol).toBeTruthy();
    expect(partitionCol?.generated).toBe('ALWAYS');

    // Check generated value columns exist (case-insensitive)
    const authorIdCol = columns.find(
      (c) => c.name.toLowerCase() === 'val_authorid',
    );
    expect(authorIdCol).toBeTruthy();
    expect(authorIdCol?.generated).toBe('ALWAYS');

    const statusCol = columns.find(
      (c) => c.name.toLowerCase() === 'val_status',
    );
    expect(statusCol).toBeTruthy();
    expect(statusCol?.generated).toBe('ALWAYS');

    // Check generated array column exists
    const tagsCol = columns.find((c) => c.name === 'arr_tags');
    expect(tagsCol).toBeTruthy();
    expect(tagsCol?.generated).toBe('ALWAYS');
  });

  test('should create indexes on generated columns', async () => {
    // Query pg_indexes to check indexes were created
    const result = await pglite.query(`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE tablename = 'social'
      ORDER BY indexname;
    `);

    const indexes = result.rows.flatMap((r) => {
      if (!isRecord(r)) return [];
      const name = r['indexname'];
      const def = r['indexdef'];
      if (typeof name !== 'string' || typeof def !== 'string') return [];
      return [{ name, def }];
    });

    // Check partition index
    const partitionIdx = indexes.find(
      (i) => i.name === 'social_part_post_partition_idx',
    );
    expect(partitionIdx).toBeTruthy();
    expect(partitionIdx?.def).toContain('type');
    expect(partitionIdx?.def).toContain('part_post_partition');

    // Check value indexes (case-insensitive)
    const authorIdIdx = indexes.find((i) =>
      i.name.toLowerCase().includes('val_authorid'),
    );
    expect(authorIdIdx).toBeTruthy();
    expect(authorIdIdx?.def).toContain('type');
    expect(authorIdIdx?.def.toLowerCase()).toContain('val_authorid');

    // Check GIN index on array column
    const tagsIdx = indexes.find((i) => i.name === 'social_arr_tags_gin_idx');
    expect(tagsIdx).toBeTruthy();
    expect(tagsIdx?.def).toContain('USING gin');
    expect(tagsIdx?.def).toContain('arr_tags');
  });

  test('should insert data and generated columns auto-populate', async () => {
    // First test: Insert data directly via PGlite to verify table structure
    await pglite.query(`
      INSERT INTO social (id, type, version, created, modified, data)
      VALUES (
        'post_test',
        'POST',
        1,
        '2024-01-01T00:00:00Z'::timestamp,
        '2024-01-01T00:00:00Z'::timestamp,
        '{"authorId": "user_direct", "title": "Direct Test", "content": "test", "status": "published", "tags": ["test"]}'::jsonb
      )
    `);

    // Verify generated columns populated
    const directCheck = await pglite.query(`
      SELECT id, type, part_post_partition, val_authorId, val_status, arr_tags
      FROM social WHERE id = 'post_test'
    `);

    expect(directCheck.rows.length).toBe(1);
    const directRow = directCheck.rows[0];
    if (!isRecord(directRow)) {
      throw new Error('Unexpected row shape from direct insert check');
    }
    expect(directRow['val_authorid'] ?? directRow['val_authorId']).toBe(
      'user_direct',
    );

    // Now test via driver
    // Note: postId must be added to data for partition column to work
    const postData: Post = {
      id: 'post_1',
      type: 'POST' as const,
      authorId: 'user_123',
      title: 'Test Post',
      content: 'This is a test post',
      status: 'published' as const,
      publishedAt: '2024-01-01T00:00:00Z',
      tags: ['test', 'demo'],
      postId: 'post_1', // Needed for partition column
      created: '2024-01-01T00:00:00Z',
      modified: '2024-01-01T00:00:00Z',
    };

    const result = await driver.insert<Post>(mockLogger, 'social', postData);
    if (result.isErr()) {
      console.error('Driver insert error:', result.error);
    }
    expect(result.isOk()).toBe(true);

    // Check that generated columns were populated
    const queryResult = await pglite.query(`
      SELECT
        id,
        type,
        part_post_partition,
        val_authorid,
        val_status,
        arr_tags
      FROM social
      WHERE id = 'post_1';
    `);

    expect(queryResult.rows.length).toBe(1);
    const row = queryResult.rows[0];
    if (!isRecord(row)) {
      throw new Error('Unexpected row shape from generated column check');
    }

    // Check generated columns have correct values
    expect(row['part_post_partition']).toBe('post_1'); // partition key = post.id
    expect(row['val_authorid']).toBe('user_123');
    expect(row['val_status']).toBe('published');
    expect(row['arr_tags']).toEqual(['test', 'demo']);
  });
  test('remove reports true and deletes a present row', async () => {
    const post: Post = {
      id: 'post_remove_present',
      type: 'POST',
      authorId: 'user_remove',
      title: 'Remove present',
      content: 'Remove present',
      status: 'draft',
      tags: [],
      postId: 'post_remove_present',
      created: '2024-01-01T00:00:00Z',
      modified: '2024-01-01T00:00:00Z',
    };
    const insertResult = await driver.insert(mockLogger, 'social', post);
    expect(insertResult.isOk()).toBe(true);

    const removeResult = await driver.remove(mockLogger, 'social', post.id);
    expect(removeResult.isOk()).toBe(true);
    if (removeResult.isOk()) {
      expect(removeResult.value.value.removed).toBe(true);
    }

    const readResult = await driver.get<Post>(mockLogger, 'social', post.id);
    expect(readResult.isOk()).toBe(true);
    if (readResult.isOk()) {
      expect(readResult.value.value).toBeUndefined();
    }
  });

  test('remove reports false when the row is absent', async () => {
    const removeResult = await driver.remove(
      mockLogger,
      'social',
      'post_remove_absent',
    );
    expect(removeResult.isOk()).toBe(true);
    if (removeResult.isOk()) {
      expect(removeResult.value.value.removed).toBe(false);
    }
  });

  test('remove reports false when the row was already deleted', async () => {
    const post: Post = {
      id: 'post_remove_twice',
      type: 'POST',
      authorId: 'user_remove',
      title: 'Remove twice',
      content: 'Remove twice',
      status: 'draft',
      tags: [],
      postId: 'post_remove_twice',
      created: '2024-01-01T00:00:00Z',
      modified: '2024-01-01T00:00:00Z',
    };
    const insertResult = await driver.insert(mockLogger, 'social', post);
    expect(insertResult.isOk()).toBe(true);

    const firstRemove = await driver.remove(mockLogger, 'social', post.id);
    expect(firstRemove.isOk()).toBe(true);
    if (firstRemove.isOk()) {
      expect(firstRemove.value.value.removed).toBe(true);
    }

    const secondRemove = await driver.remove(mockLogger, 'social', post.id);
    expect(secondRemove.isOk()).toBe(true);
    if (secondRemove.isOk()) {
      expect(secondRemove.value.value.removed).toBe(false);
    }
  });

  test('remove with a stale CAS returns an error', async () => {
    const post: Post = {
      id: 'post_remove_stale_cas',
      type: 'POST',
      authorId: 'user_remove',
      title: 'Remove stale CAS',
      content: 'Remove stale CAS',
      status: 'draft',
      tags: [],
      postId: 'post_remove_stale_cas',
      created: '2024-01-01T00:00:00Z',
      modified: '2024-01-01T00:00:00Z',
    };
    const insertResult = await driver.insert(mockLogger, 'social', post);
    expect(insertResult.isOk()).toBe(true);
    if (insertResult.isErr()) return;
    const initialCas = insertResult.value.value.cas;
    const replaceResult = await driver.replace(
      mockLogger,
      'social',
      initialCas,
      { ...post, title: 'Changed before remove' },
    );
    expect(replaceResult.isOk()).toBe(true);

    const staleRemove = await driver.remove(
      mockLogger,
      'social',
      post.id,
      initialCas,
    );
    expect(staleRemove.isErr()).toBe(true);
  });

  test('upsert inserts and updates records', async () => {
    const created = '2024-01-05T00:00:00Z';
    const modified1 = '2024-01-05T00:00:00Z';
    const modified2 = '2024-01-06T00:00:00Z';

    const post: Post = {
      id: 'post_upsert_1',
      type: 'POST' as const,
      postId: 'post_upsert_1',
      authorId: 'user_upsert',
      title: 'Upsert Title',
      content: 'Upsert Content',
      status: 'draft',
      tags: ['upsert'],
      created,
      modified: modified1,
    };

    const upsertInsertRes = await driver.upsert<Post>(
      mockLogger,
      'social',
      post,
    );
    expect(upsertInsertRes.isOk()).toBe(true);

    const afterInsert = await driver.get<Post>(mockLogger, 'social', post.id);
    expect(afterInsert.isOk()).toBe(true);
    if (afterInsert.isErr()) return;
    expect(afterInsert.value.value?.value.title).toBe('Upsert Title');
    expect(Date.parse(afterInsert.value.value!.value.created)).toBe(
      Date.parse(created),
    );

    const updated: Post = {
      ...post,
      title: 'Upsert Title Updated',
      modified: modified2,
    };

    const upsertUpdateRes = await driver.upsert<Post>(
      mockLogger,
      'social',
      updated,
    );
    expect(upsertUpdateRes.isOk()).toBe(true);

    const afterUpdate = await driver.get<Post>(mockLogger, 'social', post.id);
    expect(afterUpdate.isOk()).toBe(true);
    if (afterUpdate.isErr()) return;
    expect(afterUpdate.value.value?.value.title).toBe('Upsert Title Updated');
    // created should not be overwritten by upsert updates
    expect(Date.parse(afterUpdate.value.value!.value.created)).toBe(
      Date.parse(created),
    );
    expect(Date.parse(afterUpdate.value.value!.value.modified)).toBe(
      Date.parse(modified2),
    );
  });

  test('should use generated columns in WHERE queries for better performance', async () => {
    // Insert multiple posts with unique author IDs for this test
    const posts = [
      {
        id: 'post_query_1',
        type: 'POST' as const,
        authorId: 'user_query_test',
        title: 'Post 2',
        content: 'Content 2',
        status: 'published' as const,
        tags: ['tech'],
        postId: 'post_query_1', // Needed for partition
        created: '2024-01-02T00:00:00Z',
        modified: '2024-01-02T00:00:00Z',
      },
      {
        id: 'post_query_2',
        type: 'POST' as const,
        authorId: 'user_query_test',
        title: 'Post 2b',
        content: 'Content 2b',
        status: 'published' as const,
        tags: ['tech'],
        postId: 'post_query_2', // Needed for partition
        created: '2024-01-02T00:00:00Z',
        modified: '2024-01-02T00:00:00Z',
      },
      {
        id: 'post_query_3',
        type: 'POST' as const,
        authorId: 'user_456',
        title: 'Post 3',
        content: 'Content 3',
        status: 'draft' as const,
        tags: ['personal'],
        postId: 'post_query_3', // Needed for partition
        created: '2024-01-03T00:00:00Z',
        modified: '2024-01-03T00:00:00Z',
      },
    ];

    for (const post of posts) {
      await driver.insert(mockLogger, 'social', post);
    }

    // Query using filter (should use generated column val_authorid)
    const result = await driver.find<Post>(mockLogger, 'social', 'POST', {
      filter: {
        authorId: {
          operator: Filter.Operators.EQUAL,
          value: 'user_query_test',
        },
      },
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.value.length).toBe(2); // post_query_1 and post_query_2
      expect(
        result.value.value.every((p) => p.authorId === 'user_query_test'),
      ).toBe(true);
    }

    // Verify query plan uses the generated column index
    const explainResult = await pglite.query(`
      EXPLAIN (FORMAT JSON)
      SELECT * FROM social
      WHERE type = 'POST'
        AND deleted IS NULL
        AND val_authorid = 'user_query_test';
    `);

    const plan = JSON.stringify(explainResult.rows[0]).toLowerCase();
    // Should use one of the generated column indexes (planner chooses which one)
    const hasGeneratedColumnIndex =
      plan.includes('social_val_authorid_idx') ||
      plan.includes('social_val_status_idx');
    expect(hasGeneratedColumnIndex).toBe(true);
  });

  test('should support array filter operators (anyIn/everyIn/notAnyIn/notEveryIn)', async () => {
    const schema: CollectionSchema = {
      name: 'array_filters',
      dals: [
        {
          type: 'POST',
          valueIndexes: ['authorId'],
          arrayIndexes: ['tags'],
          partitions: [{ name: 'post_partition', valueField: 'postId' }],
        },
      ],
    };

    await driver.ensureCollection(mockLogger, schema, {
      createIfNotExists: true,
    });

    const posts: Post[] = [
      {
        id: 'post_arr_1',
        type: 'POST' as const,
        authorId: 'u1',
        title: 'A',
        content: 'A',
        status: 'draft',
        tags: ['foo', 'bar'],
        postId: 'p1',
        created: '2024-02-01T00:00:00Z',
        modified: '2024-02-01T00:00:00Z',
      },
      {
        id: 'post_arr_2',
        type: 'POST' as const,
        authorId: 'u2',
        title: 'B',
        content: 'B',
        status: 'draft',
        tags: ['baz'],
        postId: 'p2',
        created: '2024-02-01T00:00:00Z',
        modified: '2024-02-01T00:00:00Z',
      },
      {
        id: 'post_arr_3',
        type: 'POST' as const,
        authorId: 'u3',
        title: 'C',
        content: 'C',
        status: 'draft',
        tags: [],
        postId: 'p3',
        created: '2024-02-01T00:00:00Z',
        modified: '2024-02-01T00:00:00Z',
      },
    ];

    for (const post of posts) {
      await driver.insert<Post>(mockLogger, 'array_filters', post);
    }

    const anyInRes = await driver.find<Post>(
      mockLogger,
      'array_filters',
      'POST',
      {
        filter: {
          tags: { operator: 'anyIn', values: ['foo'] },
        } as unknown as FilterType<
          Post,
          keyof Post | 'created' | 'modified' | 'deleted'
        >,
      },
    );
    expect(anyInRes.isOk()).toBe(true);
    if (anyInRes.isOk()) {
      expect(anyInRes.value.value.map((p) => p.id).sort()).toEqual([
        'post_arr_1',
      ]);
    }

    const notAnyInRes = await driver.find<Post>(
      mockLogger,
      'array_filters',
      'POST',
      {
        filter: {
          tags: { operator: 'notAnyIn', values: ['foo'] },
        } as unknown as FilterType<
          Post,
          keyof Post | 'created' | 'modified' | 'deleted'
        >,
      },
    );
    expect(notAnyInRes.isOk()).toBe(true);
    if (notAnyInRes.isOk()) {
      expect(notAnyInRes.value.value.map((p) => p.id).sort()).toEqual([
        'post_arr_2',
        'post_arr_3',
      ]);
    }

    const everyInRes = await driver.find<Post>(
      mockLogger,
      'array_filters',
      'POST',
      {
        filter: {
          tags: { operator: 'everyIn', values: ['foo', 'bar'] },
        } as unknown as FilterType<
          Post,
          keyof Post | 'created' | 'modified' | 'deleted'
        >,
      },
    );
    expect(everyInRes.isOk()).toBe(true);
    if (everyInRes.isOk()) {
      // Canonical containment: column contains EVERY requested value.
      // post_arr_1 ['foo','bar'] contains both 'foo' and 'bar' -> true.
      // post_arr_2 ['baz'] and post_arr_3 [] contain neither -> false
      // (the empty array does NOT vacuously satisfy a non-empty `values`;
      // vacuous-true is reserved for `values: []`).
      expect(everyInRes.value.value.map((p) => p.id).sort()).toEqual([
        'post_arr_1',
      ]);
    }

    const notEveryInRes = await driver.find<Post>(
      mockLogger,
      'array_filters',
      'POST',
      {
        filter: {
          tags: { operator: 'notEveryIn', values: ['foo', 'bar'] },
        } as unknown as FilterType<
          Post,
          keyof Post | 'created' | 'modified' | 'deleted'
        >,
      },
    );
    expect(notEveryInRes.isOk()).toBe(true);
    if (notEveryInRes.isOk()) {
      // Negation of the corrected EVERY_IN: post_arr_2 and post_arr_3 are
      // each missing at least one of 'foo'/'bar'; post_arr_1 has both.
      expect(notEveryInRes.value.value.map((p) => p.id).sort()).toEqual([
        'post_arr_2',
        'post_arr_3',
      ]);
    }
  });

  test('should use partition columns for findByPartition queries', async () => {
    // First insert a post to ensure it exists
    // Note: We need to add postId to the data even though it's the same as id,
    // so the partition column (data->>'postId') works for both POST and COMMENT types
    const postData = {
      id: 'post_partition_test',
      type: 'POST' as const,
      authorId: 'user_partition',
      title: 'Partition Test Post',
      content: 'Testing partitions',
      status: 'published' as const,
      tags: ['partition'],
      postId: 'post_partition_test', // Added so partition column works
      created: '2024-01-04T00:00:00Z',
      modified: '2024-01-04T00:00:00Z',
    };
    await driver.insert(mockLogger, 'social', postData);

    // Insert a comment for the post
    const comment: Comment = {
      id: 'comment_partition_test',
      type: 'COMMENT',
      postId: 'post_partition_test',
      authorId: 'user_partition',
      content: 'Great post!',
      created: '2024-01-04T00:00:00Z',
      modified: '2024-01-04T00:00:00Z',
    };
    await driver.insert(mockLogger, 'social', comment);

    // Query by partition (should use part_post_partition generated column)
    const result = await driver.findByPartition(
      mockLogger,
      'social',
      'post_partition',
      'post_partition_test',
      ['POST', 'COMMENT'],
    );

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      // Should find both the post (where id='post_partition_test') and comment (where postId='post_partition_test')
      expect(result.value.value.length).toBeGreaterThanOrEqual(2);

      const post = result.value.value.find((r) => r.type === 'POST');
      const comment = result.value.value.find((r) => r.type === 'COMMENT');

      expect(post).toBeTruthy();
      expect(comment).toBeTruthy();
    }

    // Verify query plan uses partition index
    const explainResult = await pglite.query(`
      EXPLAIN (FORMAT JSON)
      SELECT * FROM social
      WHERE deleted IS NULL
        AND part_post_partition = 'post_1'
        AND type = ANY(ARRAY['POST', 'COMMENT']);
    `);

    const plan = JSON.stringify(explainResult.rows[0]);
    // Should use the partition index
    expect(plan).toContain('social_part_post_partition_idx');
  });

  test('should handle Collection with multiple DAL types', async () => {
    const postConfig: DALConfig<Post> = {
      type: 'POST',
      valueIndexes: ['authorId', 'status'],
      arrayIndexes: ['tags'],
      partitions: [{ name: 'post_partition', valueField: 'id' }],
      discriminator: isPost,
    };

    const commentConfig: DALConfig<Comment> = {
      type: 'COMMENT',
      valueIndexes: ['authorId'],
      partitions: [{ name: 'post_partition', valueField: 'postId' }],
      discriminator: isComment,
    };

    // Create collection with both DAL configs
    const collection = await createCollection(
      mockLogger,
      driver,
      {
        name: 'social_collection_test',
        partitions: ['post_partition'],
        dals: [postConfig, commentConfig],
      },
      { createIfNotExists: true },
    );

    expect(collection).toBeTruthy();
    expect(collection.getName()).toBe('social_collection_test');

    // Verify table was created with all necessary generated columns
    const result = await pglite.query(`
      SELECT column_name, is_generated
      FROM information_schema.columns
      WHERE table_name = 'social_collection_test'
        AND is_generated = 'ALWAYS'
      ORDER BY column_name;
    `);

    const generatedCols = result.rows.flatMap((r) => {
      if (!isRecord(r)) return [];
      const columnName = r['column_name'];
      return typeof columnName === 'string' ? [columnName] : [];
    });

    // Should have partition column
    expect(generatedCols).toContain('part_post_partition');

    // Should have value index columns (authorId is in both DALs, so should only appear once)
    expect(generatedCols).toContain('val_authorid');
    expect(generatedCols).toContain('val_status'); // Only in POST

    // Should have array index column
    expect(generatedCols).toContain('arr_tags'); // Only in POST
  });
  test('applies composite find ordering in list precedence order', async () => {
    await driver.ensureCollection(
      mockLogger,
      {
        name: 'composite_find_ordering',
        dals: [
          {
            type: 'POST',
            valueIndexes: ['authorId', 'status'],
            numericIndexes: ['postId'],
            arrayIndexes: ['tags'],
            partitions: [{ name: 'post_partition', valueField: 'postId' }],
          },
        ],
      },
      { createIfNotExists: true },
    );

    const rows: Post[] = [
      {
        id: 'post_order_a_10',
        type: 'POST',
        postId: '10',
        authorId: 'order-author-a',
        title: 'Draft',
        content: 'Composite ordering fixture',
        status: 'draft',
        tags: [],
        created: '2024-01-05T00:00:00Z',
        modified: '2024-01-05T00:00:00Z',
      },
      {
        id: 'post_order_b_1',
        type: 'POST',
        postId: '1',
        authorId: 'order-author-b',
        title: 'Published',
        content: 'Composite ordering fixture',
        status: 'published',
        tags: [],
        created: '2024-01-05T00:00:00Z',
        modified: '2024-01-05T00:00:00Z',
      },
      {
        id: 'post_order_a_9',
        type: 'POST',
        postId: '9',
        authorId: 'order-author-a',
        title: 'Published',
        content: 'Composite ordering fixture',
        status: 'published',
        tags: [],
        created: '2024-01-05T00:00:00Z',
        modified: '2024-01-05T00:00:00Z',
      },
    ];

    for (const row of rows) {
      const inserted = await driver.insert(
        mockLogger,
        'composite_find_ordering',
        row,
      );
      if (!inserted.isOk()) {
        throw new Error(JSON.stringify(inserted.error));
      }
    }

    const result = await driver.find<Post>(
      mockLogger,
      'composite_find_ordering',
      'POST',
      {
        orderBy: [
          { field: 'authorId', direction: 'ASC' },
          { field: 'postId', direction: 'ASC' },
        ],
      },
    );

    if (!result.isOk()) {
      throw new Error(JSON.stringify(result.error));
    }
    if (result.isOk()) {
      expect(result.value.value.map((row) => row.id)).toEqual([
        'post_order_a_9',
        'post_order_a_10',
        'post_order_b_1',
      ]);
    }
  });
});
describe('DrizzleDriver externally managed schema', () => {
  test('registers metadata without catalog or DDL I/O while queries use the registered schema', async () => {
    let executeCalls = 0;
    const pglite = new PGlite();
    const realDb = drizzle(pglite);
    const watchedDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return (...args: Parameters<typeof realDb.execute>) => {
          executeCalls += 1;
          return realDb.execute(...args);
        };
      },
    });
    const driver = DrizzleDriver.fromDb({
      db: watchedDb,
      driverType: 'pglite',
      schemaManagement: 'external',
    });
    const schema: CollectionSchema = {
      name: 'external_managed',
      dals: [{ type: 'POST' }],
    };
    await pglite.exec(`
      CREATE TABLE external_managed (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created TIMESTAMPTZ NOT NULL,
        modified TIMESTAMPTZ NOT NULL,
        deleted TIMESTAMPTZ,
        data JSONB NOT NULL
      );
    `);
    await driver.ensureCollection(mockLogger, schema);
    expect(executeCalls).toBe(0);
    const post: Post = {
      id: 'external-1',
      type: 'POST',
      postId: 'post-1',
      authorId: 'author-1',
      title: 'External',
      content: 'managed',
      status: 'published',
      tags: [],
      created: '2026-01-01T00:00:00.000Z',
      modified: '2026-01-01T00:00:00.000Z',
    };
    const inserted = await driver.insert(mockLogger, schema.name, post);
    expect(inserted.isOk()).toBe(true);
    const loaded = await driver.get<Post>(mockLogger, schema.name, post.id);
    expect(loaded.isOk()).toBe(true);
    if (loaded.isOk()) {
      const value = loaded.value.value?.value;
      if (value === undefined) throw new Error('Expected persisted row');
      expect(value).toMatchObject({
        id: post.id,
        type: post.type,
        postId: post.postId,
        authorId: post.authorId,
        title: post.title,
        content: post.content,
        status: post.status,
        tags: post.tags,
      });
      expect(new Date(value.created).toISOString()).toBe(
        new Date(post.created).toISOString(),
      );
      expect(new Date(value.modified).toISOString()).toBe(
        new Date(post.modified).toISOString(),
      );
    }

    const validation = await driver.validateSchema(mockLogger, {
      ...schema,
      name: 'missing_external_table',
    });
    expect(validation.valid).toBe(false);
    expect(validation.mismatches.length).toBeGreaterThan(0);
    await pglite.close();
  });
});

describe('DrizzleDriver provisioning state', () => {
  test('reports a collection provisioned only once its table exists', async () => {
    const pglite = new PGlite();
    const managed = DrizzleDriver.fromDb({
      db: drizzle(pglite),
      driverType: 'pglite',
    });
    const external = DrizzleDriver.fromDb({
      db: drizzle(pglite),
      driverType: 'pglite',
      schemaManagement: 'external',
    });
    const schema: CollectionSchema = {
      name: 'provisioning_state',
      dals: [{ type: 'POST' }],
    };
    // Registering an externally managed schema does not provision it.
    await external.ensureCollection(mockLogger, schema);
    const before = await external.hasCollection(mockLogger, schema.name);
    expect(before.isOk() && before.value.value).toBe(false);
    await managed.ensureCollection(mockLogger, schema, {
      createIfNotExists: true,
    });
    const after = await external.hasCollection(mockLogger, schema.name);
    expect(after.isOk() && after.value.value).toBe(true);
    const other = await managed.hasCollection(mockLogger, 'never_provisioned');
    expect(other.isOk() && other.value.value).toBe(false);
    // Resolution follows search_path, as unqualified collection queries do.
    await pglite.exec(`
      CREATE SCHEMA later;
      CREATE TABLE later.on_search_path (id TEXT PRIMARY KEY);
      CREATE SCHEMA hidden;
      CREATE TABLE hidden.off_search_path (id TEXT PRIMARY KEY);
      CREATE VIEW not_a_table AS SELECT 1 AS id;
      SET search_path TO public, later;
    `);
    const later = await external.hasCollection(mockLogger, 'on_search_path');
    expect(later.isOk() && later.value.value).toBe(true);
    const hidden = await external.hasCollection(mockLogger, 'off_search_path');
    expect(hidden.isOk() && hidden.value.value).toBe(false);
    const view = await external.hasCollection(mockLogger, 'not_a_table');
    expect(view.isOk() && view.value.value).toBe(false);
    await pglite.close();
  });

  test('ensures the extensions declared search indexes need, even for externally managed schemas', async () => {
    const pglite = new PGlite({ extensions: { pg_trgm } });
    const driver = DrizzleDriver.fromDb({
      db: drizzle(pglite),
      driverType: 'pglite',
      schemaManagement: 'external',
    });
    const plain: CollectionSchema = { name: 'plain', dals: [{ type: 'POST' }] };
    const searchable: CollectionSchema = {
      name: 'searchable',
      dals: [
        {
          type: 'POST',
          indexes: {
            titleFragments: { kind: 'substring', fields: ['title'] },
            body: { kind: 'fullText', fields: ['content'] },
          },
        },
      ],
    };
    expect(await driver.ensureExtensions(mockLogger, [plain])).toEqual([]);
    const installedBefore = await pglite.query<{ extname: string }>(
      `SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'`,
    );
    expect(installedBefore.rows).toEqual([]);
    // PGlite has no TIN; full-text declarations never require it there.
    expect(
      await driver.ensureExtensions(mockLogger, [plain, searchable]),
    ).toEqual(['pg_trgm']);
    const installed = await pglite.query<{ extname: string }>(
      `SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'`,
    );
    expect(installed.rows).toEqual([{ extname: 'pg_trgm' }]);
    // Top-level schema indexes use the same access methods as DAL declarations.
    const topLevel: CollectionSchema = {
      name: 'top_level_search',
      indexes: [{ name: 'by_title', fields: ['title'], kind: 'substring' }],
    };
    expect(await driver.ensureExtensions(mockLogger, [topLevel])).toEqual([
      'pg_trgm',
    ]);
    // Idempotent on an already provisioned database.
    expect(await driver.ensureExtensions(mockLogger, [searchable])).toEqual([
      'pg_trgm',
    ]);
    await pglite.close();
  });
});

describe('DrizzleDriver listDistinctPartitionValues', () => {
  const schema: CollectionSchema = {
    name: 'distinct_partitions',
    dals: [
      {
        type: 'POST',
        partitions: [
          { name: 'workspace_partition', valueField: 'workspaceId' },
        ],
      },
      {
        type: 'COMMENT',
        partitions: [
          { name: 'workspace_partition', valueField: 'parentWorkspaceId' },
        ],
      },
      { type: 'EVENT' },
    ],
  };

  type DistinctRow = TypedObjectBase & {
    workspaceId?: string;
    parentWorkspaceId?: string;
    payload?: string;
  };

  let pglite: PGlite;
  let driver: Driver;

  beforeEach(async () => {
    pglite = new PGlite();
    driver = createPGliteDriver(pglite);
    await driver.ensureCollection(mockLogger, schema, {
      createIfNotExists: true,
    });
  });

  afterEach(async () => {
    await pglite.close();
  });

  async function seedRows() {
    const rows: DistinctRow[] = [
      {
        id: 'post-z-1',
        type: 'POST',
        version: 1,
        created: '2026-07-01T00:00:00Z',
        modified: '2026-07-01T00:00:00Z',
        workspaceId: 'zeta',
        payload: 'first zeta',
      },
      {
        id: 'post-z-2',
        type: 'POST',
        version: 1,
        created: '2026-07-01T00:00:00Z',
        modified: '2026-07-01T00:00:00Z',
        workspaceId: 'zeta',
        payload: 'second zeta',
      },
      {
        id: 'post-a-1',
        type: 'POST',
        version: 1,
        created: '2026-07-01T00:00:00Z',
        modified: '2026-07-01T00:00:00Z',
        workspaceId: 'alpha',
        payload: 'alpha',
      },
      {
        id: 'comment-a-1',
        type: 'COMMENT',
        version: 1,
        created: '2026-07-01T00:00:00Z',
        modified: '2026-07-01T00:00:00Z',
        parentWorkspaceId: 'alpha',
        payload: 'comment alpha',
      },
      {
        id: 'event-without-partition',
        type: 'EVENT',
        version: 1,
        created: '2026-07-01T00:00:00Z',
        modified: '2026-07-01T00:00:00Z',
        payload: 'not a partition row',
      },
    ];
    const result = await driver.insertMany(
      mockLogger,
      'distinct_partitions',
      rows,
    );
    if (result.isErr()) throw result.error;
  }

  test('returns each non-null partition value once in ascending order', async () => {
    await seedRows();

    const result = await driver.listDistinctPartitionValues(
      mockLogger,
      'distinct_partitions',
      'workspace_partition',
    );

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.value).toEqual(['alpha', 'zeta']);
    }
  });

  test('excludes a partition value when every row in it is soft-deleted', async () => {
    await seedRows();
    await pglite.query(
      `UPDATE distinct_partitions SET deleted = '2026-07-02T00:00:00Z' WHERE part_workspace_partition = 'zeta'`,
    );

    const result = await driver.listDistinctPartitionValues(
      mockLogger,
      'distinct_partitions',
      'workspace_partition',
    );

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.value).toEqual(['alpha']);
    }
  });

  test('excludes NULL partition cells from types that do not participate', async () => {
    await seedRows();

    const result = await driver.listDistinctPartitionValues(
      mockLogger,
      'distinct_partitions',
      'workspace_partition',
    );

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.value).not.toContain('');
      expect(result.value.value).toEqual(['alpha', 'zeta']);
    }
  });

  test('restricts values to the requested types', async () => {
    await seedRows();

    const posts = await driver.listDistinctPartitionValues(
      mockLogger,
      'distinct_partitions',
      'workspace_partition',
      { types: ['POST'] },
    );
    const comments = await driver.listDistinctPartitionValues(
      mockLogger,
      'distinct_partitions',
      'workspace_partition',
      { types: ['COMMENT'] },
    );

    expect(posts.isOk()).toBe(true);
    expect(comments.isOk()).toBe(true);
    if (posts.isOk() && comments.isOk()) {
      expect(posts.value.value).toEqual(['alpha', 'zeta']);
      expect(comments.value.value).toEqual(['alpha']);
    }
  });

  test('returns a clean error for undeclared partitions without executing SQL', async () => {
    let executeCalls = 0;
    const guardPglite = new PGlite();
    const realDb = drizzle(guardPglite);
    const watchedDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return () => {
          executeCalls += 1;
          throw new Error('SQL should not execute');
        };
      },
    });
    const unregistered = DrizzleDriver.fromDb({
      db: watchedDb,
      driverType: 'pglite',
    });

    const result = await unregistered.listDistinctPartitionValues(
      mockLogger,
      'unregistered_collection',
      'missing_partition',
    );
    await guardPglite.close();

    expect(result.isErr()).toBe(true);
    expect(executeCalls).toBe(0);
    if (result.isErr()) {
      expect(result.error.message).toContain('unknown partition');
    }
  });
});

describe('DrizzleDriver transient retry', () => {
  let retryPglite: PGlite;

  beforeAll(() => {
    retryPglite = new PGlite();
  });

  afterAll(async () => {
    await retryPglite.close();
  });

  test('retries upsert once after transient connection errors', async () => {
    const realDb = drizzle(retryPglite);
    let attempts = 0;
    // A Proxy keeps the real drizzle type and the real execute for attempt 2,
    // so the retry runs against genuine query machinery instead of a
    // hand-shaped fake that drifts from the driver.
    const flakyDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return () => {
          attempts += 1;
          if (attempts === 1) {
            const error = new Error(
              'write CONNECTION_ENDED gcp-us-central1-1.pg.psdb.cloud:6432',
            );
            (error as Error & { code?: string }).code = 'CONNECTION_ENDED';
            throw error;
          }
          return target.execute(sql`SELECT '42'::text AS xmin`);
        };
      },
    });

    const driver = DrizzleDriver.fromDb({
      db: flakyDb,
      driverType: 'postgres-js',
    });

    const result = await driver.upsert(mockLogger, 'test_collection', {
      id: 'doc-1',
      type: 'TEST',
      created: '2026-03-14T00:00:00.000Z',
      modified: '2026-03-14T00:00:00.000Z',
    });

    expect(attempts).toBe(2);
    if (result.isErr()) {
      throw result.error;
    }
    expect(result.value.value.cas.value).toBe('42');
  });
  test('does not retry upsert inside an open transaction after transient connection errors', async () => {
    const realDb = drizzle(retryPglite);
    let transactionAttempts = 0;
    let driverAttempts = 0;
    const flakyDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return () => {
            driverAttempts += 1;
            if (driverAttempts === 1) {
              const error = new Error(
                'write CONNECTION_ENDED gcp-us-central1-1.pg.psdb.cloud:6432',
              );
              (error as Error & { code?: string }).code = 'CONNECTION_ENDED';
              throw error;
            }
            return target.execute(sql`SELECT '42'::text AS xmin`);
          };
        }
        if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
        return (...args: any[]) => {
          const [callback, config] = args;
          return target.transaction(
            (transactionDb) =>
              callback(
                new Proxy(transactionDb, {
                  get(transactionTarget, transactionProp, transactionReceiver) {
                    if (transactionProp !== 'execute') {
                      return Reflect.get(
                        transactionTarget,
                        transactionProp,
                        transactionReceiver,
                      );
                    }
                    return () => {
                      transactionAttempts += 1;
                      const error = new Error(
                        'write CONNECTION_ENDED gcp-us-central1-1.pg.psdb.cloud:6432',
                      );
                      (error as Error & { code?: string }).code =
                        'CONNECTION_ENDED';
                      throw error;
                    };
                  },
                }),
              ),
            config,
          );
        };
      },
    });

    const driver = DrizzleDriver.fromDb({
      db: flakyDb,
      driverType: 'postgres-js',
    });
    const transaction = await driver.beginTransaction();
    const result = await transaction.upsert(mockLogger, 'test_collection', {
      id: 'doc-transaction-no-retry',
      type: 'TEST',
      created: '2026-03-14T00:00:00.000Z',
      modified: '2026-03-14T00:00:00.000Z',
    });
    await transaction.rollback();

    expect(transactionAttempts).toBe(1);
    expect(driverAttempts).toBe(0);
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toContain(
        'transaction upsert operation failed',
      );
    }
  });

  test('reports an empty upsert result as such when no CAS was supplied', async () => {
    const realDb = drizzle(retryPglite);
    const emptyDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return () => target.execute(sql`SELECT '1'::text AS xmin WHERE false`);
      },
    });

    const driver = DrizzleDriver.fromDb({
      db: emptyDb,
      driverType: 'postgres-js',
    });

    const result = await driver.upsert(mockLogger, 'test_collection', {
      id: 'doc-1',
      type: 'TEST',
      created: '2026-03-14T00:00:00.000Z',
      modified: '2026-03-14T00:00:00.000Z',
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      // Without a CAS predicate nothing could have mismatched.
      expect(result.error.message).toContain('upsert returned no row');
      expect(result.error.message).not.toContain('CAS mismatch');
    }
  });
});

describe('DrizzleDriver Performance with Generated Columns', () => {
  let pglite: PGlite;
  let driver: Driver;

  beforeAll(async () => {
    pglite = new PGlite();
    driver = createPGliteDriver(pglite);

    // Create collection
    await driver.ensureCollection(
      mockLogger,
      {
        name: 'posts',
        dals: [
          {
            type: 'POST',
            valueIndexes: ['authorId', 'status'],
          },
        ],
      },
      { createIfNotExists: true },
    );

    // Insert test data
    const posts: Post[] = [];
    for (let i = 0; i < 100; i++) {
      posts.push({
        id: `post_${i}`,
        type: 'POST' as const,
        postId: `post_${i}`,
        authorId: `user_${i % 10}`, // 10 different authors
        title: `Post ${i}`,
        content: `Content ${i}`,
        status: i % 2 === 0 ? 'published' : 'draft',
        tags: [`tag${i % 5}`],
        created: '2024-01-01T00:00:00Z',
        modified: '2024-01-01T00:00:00Z',
      });
    }

    for (const post of posts) {
      await driver.insert<Post>(mockLogger, 'posts', post);
    }
  });

  afterAll(async () => {
    await pglite.close();
  });

  test('generated columns enable index-only scans', async () => {
    // Query that should use generated column index
    const explainResult = await pglite.query(`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT id, type, data
      FROM posts
      WHERE type = 'POST'
        AND val_authorid = 'user_5'
        AND deleted IS NULL;
    `);

    const firstRow = explainResult.rows[0];
    if (!isRecord(firstRow)) {
      throw new Error('Unexpected EXPLAIN response shape');
    }
    const queryPlan = firstRow['QUERY PLAN'];
    if (!Array.isArray(queryPlan) || queryPlan.length === 0) {
      throw new Error('Unexpected EXPLAIN plan shape');
    }
    const plan = queryPlan[0];
    const planStr = JSON.stringify(plan).toLowerCase();

    // Should use the val_authorid index (case-insensitive check)
    expect(planStr).toContain('posts_val_authorid_idx');

    // Log execution time for reference
    if (isRecord(plan)) {
      console.log('Query execution time:', plan['Execution Time']);
    }
  });
});

describe('DrizzleDriver Transactions', () => {
  let pglite: PGlite;
  let driver: Driver;

  beforeAll(async () => {
    pglite = new PGlite();
    driver = createPGliteDriver(pglite);

    await driver.ensureCollection(
      mockLogger,
      {
        name: 'bulk_update_test',
        dals: [
          {
            type: 'POST',
            valueIndexes: ['authorId'],
          },
        ],
      },
      { createIfNotExists: true },
    );

    // Create collection for transaction tests
    await driver.ensureCollection(
      mockLogger,
      {
        name: 'tx_test',
        dals: [
          {
            type: 'POST',
            valueIndexes: ['authorId'],
            arrayIndexes: ['tags'],
          },
        ],
      },
      { createIfNotExists: true },
    );

    // Collections for commit-time failure tests (deferred FK checked at commit)
    await driver.ensureCollection(
      mockLogger,
      {
        name: 'tx_parent',
        dals: [
          {
            type: 'PARENT',
          },
        ],
      },
      { createIfNotExists: true },
    );

    await driver.ensureCollection(
      mockLogger,
      {
        name: 'tx_child',
        dals: [
          {
            type: 'CHILD',
            valueIndexes: ['parentId'],
          },
        ],
      },
      { createIfNotExists: true },
    );

    // Add a DEFERRABLE INITIALLY DEFERRED FK so violations surface on commit.
    // NOTE: tx_child has a generated `val_parentid` column from valueIndexes.
    try {
      await pglite.query(`
        ALTER TABLE "tx_child"
        ADD CONSTRAINT "tx_child_parent_fk"
        FOREIGN KEY (val_parentid)
        REFERENCES "tx_parent"(id)
        DEFERRABLE INITIALLY DEFERRED;
      `);
    } catch {
      // Ignore if already exists (tests may reuse the same in-memory db across runs)
    }
  });

  afterAll(async () => {
    await driver.disconnect();
  });

  test('should commit transaction with using pattern', async () => {
    // Insert within transaction using 'await using'
    {
      await using tx = await driver.beginTransaction();

      await tx.insert(mockLogger, 'tx_test', {
        id: 'tx_post_1',
        type: 'POST',
        authorId: 'tx_user_1',
        title: 'Transaction Test',
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
      });

      // Should be able to read our own write within transaction
      const readResult = await tx.get(mockLogger, 'tx_test', 'tx_post_1');
      expect(readResult.isOk()).toBe(true);
      if (readResult.isOk()) {
        expect(readResult.value.value).toBeTruthy();
        expect(readResult.value.value?.value?.id).toBe('tx_post_1');
      }
      expect((await tx.commit()).isOk()).toBe(true);
    }

    // Verify data persisted after transaction completed
    const result = await driver.get(mockLogger, 'tx_test', 'tx_post_1');
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.value).toBeTruthy();
      expect(result.value.value?.value?.id).toBe('tx_post_1');
    }
  });

  test('an await-using scope rolls back on return, returned failure and throw without commit', async () => {
    const write = (id: string) => ({
      id,
      type: 'POST',
      authorId: 'tx_user_1',
      title: 'Uncommitted',
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
    });
    const forgotten = async () => {
      await using tx = await driver.beginTransaction();
      await tx.insert(mockLogger, 'tx_test', write('tx_dispose_forgotten'));
    };
    const failed = async () => {
      await using tx = await driver.beginTransaction();
      await tx.insert(mockLogger, 'tx_test', write('tx_dispose_failed'));
      return err('domain failure');
    };
    const thrown = async () => {
      await using tx = await driver.beginTransaction();
      await tx.insert(mockLogger, 'tx_test', write('tx_dispose_thrown'));
      throw new Error('unexpected');
    };
    await forgotten();
    expect((await failed()).isErr()).toBe(true);
    await expect(thrown()).rejects.toThrow('unexpected');
    for (const id of [
      'tx_dispose_forgotten',
      'tx_dispose_failed',
      'tx_dispose_thrown',
    ]) {
      const stored = await driver.get(mockLogger, 'tx_test', id);
      expect(stored.isOk() && stored.value.value).toBeUndefined();
    }
  });

  test('commit should surface deferred constraint failures', async () => {
    const tx = await driver.beginTransaction();

    // Insert a child referencing a missing parent. Because the FK is deferrable+deferred,
    // this should succeed now and fail only at commit.
    await tx.insert(mockLogger, 'tx_child', {
      id: 'tx_child_missing_parent',
      type: 'CHILD',
      parentId: 'tx_parent_does_not_exist',
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
    });

    const commitResult = await tx.commit();
    if (commitResult.isOk()) throw new Error('Expected a commit failure');
    // The SQLSTATE survives COMMIT, and a constraint failure is not retryable.
    if (!TxCommitFailedErrorDescriptor.is(commitResult.error))
      throw new Error(
        `Expected a commit failure, got ${commitResult.error.code}`,
      );
    expect(commitResult.error.data.pgCode).toBe('23503');
    expect(isRetryableTransactionError(commitResult.error)).toBe(false);

    // The failed commit should not persist the row.
    const result = await driver.get(
      mockLogger,
      'tx_child',
      'tx_child_missing_parent',
    );
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.value).toBeUndefined();
    }
  });

  test('should support replace within transaction', async () => {
    // First insert outside transaction
    await driver.insert(mockLogger, 'tx_test', {
      id: 'tx_post_replace',
      type: 'POST',
      authorId: 'tx_user_1',
      title: 'Before replace',
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
    });

    {
      await using tx = await driver.beginTransaction();

      // Replace without CAS (transaction isolation handles concurrency)
      await tx.replace(mockLogger, 'tx_test', undefined, {
        id: 'tx_post_replace',
        type: 'POST',
        authorId: 'tx_user_1',
        title: 'After replace',
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
      });
      expect((await tx.commit()).isOk()).toBe(true);
    }

    // Check result after transaction (must be outside the using block to avoid deadlock)
    const result = await driver.get(mockLogger, 'tx_test', 'tx_post_replace');
    expect(result.isOk()).toBe(true);
    if (result.isOk() && result.value.value?.value) {
      expect((result.value.value.value as Post).title).toBe('After replace');
    }
  });

  test('should support remove within transaction', async () => {
    // First insert outside transaction
    await driver.insert(mockLogger, 'tx_test', {
      id: 'tx_post_remove',
      type: 'POST',
      authorId: 'tx_user_1',
      title: 'To be removed',
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
    });

    {
      await using tx = await driver.beginTransaction();
      const presentRemove = await tx.remove(
        mockLogger,
        'tx_test',
        'tx_post_remove',
      );
      expect(presentRemove.isOk()).toBe(true);
      if (presentRemove.isOk()) {
        expect(presentRemove.value.value.removed).toBe(true);
      }

      const absentRemove = await tx.remove(
        mockLogger,
        'tx_test',
        'tx_post_remove_absent',
      );
      expect(absentRemove.isOk()).toBe(true);
      if (absentRemove.isOk()) {
        expect(absentRemove.value.value.removed).toBe(false);
      }
      expect((await tx.commit()).isOk()).toBe(true);
    }

    // Check result after transaction - should be deleted (must be outside using block)
    const result = await driver.get(mockLogger, 'tx_test', 'tx_post_remove');
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.value).toBeUndefined();
    }
  });

  test('should support insertMany + getMany within transaction, visible in-tx, and committed to the outer driver', async () => {
    const tx = await driver.beginTransaction();

    const insertResult = await tx.insertMany<Post>(mockLogger, 'tx_test', [
      {
        id: 'tx_getmany_commit_1',
        type: 'POST',
        postId: 'p1',
        authorId: 'tx_user_1',
        title: 'getMany commit 1',
        content: '',
        status: 'draft',
        tags: [],
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
      },
      {
        id: 'tx_getmany_commit_2',
        type: 'POST',
        postId: 'p2',
        authorId: 'tx_user_1',
        title: 'getMany commit 2',
        content: '',
        status: 'draft',
        tags: [],
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
      },
    ]);
    expect(insertResult.isOk()).toBe(true);
    if (insertResult.isOk()) {
      expect(insertResult.value.value).toHaveLength(2);
      expect(
        insertResult.value.value.every((r) => r.status === 'fulfilled'),
      ).toBe(true);
    }

    // getMany INSIDE the still-open transaction must see the in-tx insert.
    const inTxResult = await tx.getMany<Post>(mockLogger, 'tx_test', [
      'tx_getmany_commit_1',
      'tx_getmany_commit_2',
    ]);
    expect(inTxResult.isOk()).toBe(true);
    if (inTxResult.isOk()) {
      const ids = inTxResult.value.value.map((r) => r.value.id).sort();
      expect(ids).toEqual(['tx_getmany_commit_1', 'tx_getmany_commit_2']);
    }

    await tx.commit();

    // Outer-driver read only AFTER commit — reading while the tx is open
    // deadlocks PGlite's single connection (see the rollback test failure
    // above and 'should support replace within transaction').
    const afterCommit = await driver.getMany<Post>(mockLogger, 'tx_test', [
      'tx_getmany_commit_1',
      'tx_getmany_commit_2',
    ]);
    expect(afterCommit.isOk()).toBe(true);
    if (afterCommit.isOk()) {
      const ids = afterCommit.value.value.map((r) => r.value.id).sort();
      expect(ids).toEqual(['tx_getmany_commit_1', 'tx_getmany_commit_2']);
    }
  });

  test('should discard insertMany rows on rollback, invisible to the outer driver', async () => {
    const tx = await driver.beginTransaction();

    await tx.insertMany<Post>(mockLogger, 'tx_test', [
      {
        id: 'tx_getmany_rollback_1',
        type: 'POST',
        postId: 'p3',
        authorId: 'tx_user_1',
        title: 'getMany rollback 1',
        content: '',
        status: 'draft',
        tags: [],
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
      },
    ]);

    // Visible in-tx before rollback.
    const inTxResult = await tx.getMany<Post>(mockLogger, 'tx_test', [
      'tx_getmany_rollback_1',
    ]);
    expect(inTxResult.isOk()).toBe(true);
    if (inTxResult.isOk()) {
      expect(inTxResult.value.value).toHaveLength(1);
    }

    await tx.rollback();

    // Outer-driver read only AFTER rollback.
    const afterRollback = await driver.getMany<Post>(mockLogger, 'tx_test', [
      'tx_getmany_rollback_1',
    ]);
    expect(afterRollback.isOk()).toBe(true);
    if (afterRollback.isOk()) {
      expect(afterRollback.value.value).toHaveLength(0);
    }
  });

  test('should support find within transaction', async () => {
    await using tx = await driver.beginTransaction();

    // Insert multiple records
    await tx.insert(mockLogger, 'tx_test', {
      id: 'tx_find_1',
      type: 'POST',
      authorId: 'find_user',
      title: 'Find test 1',
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
    });

    await tx.insert(mockLogger, 'tx_test', {
      id: 'tx_find_2',
      type: 'POST',
      authorId: 'find_user',
      title: 'Find test 2',
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
    });

    // Find within transaction
    const result = await tx.find<Post>(mockLogger, 'tx_test', 'POST', {
      filter: {
        authorId: {
          operator: Filter.Operators.EQUAL,
          value: 'find_user',
        },
      } as FilterType<Post, keyof Post | 'created' | 'modified' | 'deleted'>,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.value.length).toBe(2);
    }
  });

  test('filters transaction find with canonical operators and excludes soft-deleted rows', async () => {
    await using tx = await driver.beginTransaction();

    const rows: Post[] = [
      {
        id: 'tx_find_filter_1',
        type: 'POST',
        postId: 'tx_find_filter_1',
        authorId: 'tx_find_author_a',
        title: 'Transaction filter 1',
        content: 'Transaction filter content 1',
        status: 'draft',
        tags: ['tx-find-red'],
        created: '2024-02-01T00:00:00.000Z',
        modified: '2024-02-01T00:00:00.000Z',
      },
      {
        id: 'tx_find_filter_2',
        type: 'POST',
        postId: 'tx_find_filter_2',
        authorId: 'tx_find_author_b',
        title: 'Transaction filter 2',
        content: 'Transaction filter content 2',
        status: 'published',
        tags: ['tx-find-blue'],
        created: '2024-02-01T00:00:00.000Z',
        modified: '2024-02-01T00:00:00.000Z',
      },
      {
        id: 'tx_find_filter_3',
        type: 'POST',
        postId: 'tx_find_filter_3',
        authorId: 'tx_find_author_c',
        title: 'Transaction filter 3',
        content: 'Transaction filter content 3',
        status: 'draft',
        tags: ['tx-find-green'],
        created: '2024-02-01T00:00:00.000Z',
        modified: '2024-02-01T00:00:00.000Z',
      },
      {
        id: 'tx_find_filter_4',
        type: 'POST',
        postId: 'tx_find_filter_4',
        authorId: 'tx_find_author_a',
        title: 'Transaction filter 4',
        content: 'Transaction filter content 4',
        status: 'published',
        tags: ['tx-find-blue'],
        created: '2024-02-01T00:00:00.000Z',
        modified: '2024-02-01T00:00:00.000Z',
      },
      {
        id: 'tx_find_filter_deleted',
        type: 'POST',
        postId: 'tx_find_filter_deleted',
        authorId: 'tx_find_author_a',
        title: 'Transaction filter deleted',
        content: 'Transaction filter deleted content',
        status: 'draft',
        tags: ['tx-find-red'],
        created: '2024-02-01T00:00:00.000Z',
        modified: '2024-02-01T00:00:00.000Z',
        deleted: '2024-02-02T00:00:00.000Z',
      },
    ];

    for (const row of rows) {
      await tx.insert<Post>(mockLogger, 'tx_test', row);
    }

    const inResult = await tx.find<Post>(mockLogger, 'tx_test', 'POST', {
      filter: {
        authorId: {
          operator: Filter.Operators.IN,
          values: ['tx_find_author_a', 'tx_find_author_c'],
        },
      } as FilterType<Post, keyof Post | 'created' | 'modified' | 'deleted'>,
    });
    expect(inResult.isOk()).toBe(true);
    if (inResult.isOk()) {
      expect(inResult.value.value.map((row) => row.id).sort()).toEqual([
        'tx_find_filter_1',
        'tx_find_filter_3',
        'tx_find_filter_4',
      ]);
    }

    const anyInResult = await tx.find<Post>(mockLogger, 'tx_test', 'POST', {
      filter: {
        tags: {
          operator: Filter.Operators.ANY_IN,
          values: ['tx-find-red', 'tx-find-green'],
        },
      } as FilterType<Post, keyof Post | 'created' | 'modified' | 'deleted'>,
    });
    expect(anyInResult.isOk()).toBe(true);
    if (anyInResult.isOk()) {
      expect(anyInResult.value.value.map((row) => row.id).sort()).toEqual([
        'tx_find_filter_1',
        'tx_find_filter_3',
      ]);
    }

    const equalResult = await tx.find<Post>(mockLogger, 'tx_test', 'POST', {
      filter: {
        authorId: {
          operator: Filter.Operators.EQUAL,
          value: 'tx_find_author_b',
        },
      } as FilterType<Post, keyof Post | 'created' | 'modified' | 'deleted'>,
    });
    expect(equalResult.isOk()).toBe(true);
    if (equalResult.isOk()) {
      expect(equalResult.value.value.map((row) => row.id).sort()).toEqual([
        'tx_find_filter_2',
      ]);
    }
  });

  test('bulkUpdate should update matching rows', async () => {
    const now = '2024-02-01T10:00:00.000Z';

    await driver.insert<Post>(mockLogger, 'bulk_update_test', {
      id: 'bulk_post_1',
      type: 'POST',
      postId: 'bulk_post_1',
      authorId: 'bulk_user_1',
      title: 'Bulk 1',
      content: 'Bulk content 1',
      status: 'draft',
      tags: [],
      created: '2024-02-01T00:00:00.000Z',
      modified: '2024-02-01T00:00:00.000Z',
    });

    await driver.insert<Post>(mockLogger, 'bulk_update_test', {
      id: 'bulk_post_2',
      type: 'POST',
      postId: 'bulk_post_2',
      authorId: 'bulk_user_1',
      title: 'Bulk 2',
      content: 'Bulk content 2',
      status: 'draft',
      tags: ['tag1'],
      created: '2024-02-01T00:00:00.000Z',
      modified: '2024-02-01T00:00:00.000Z',
    });

    await driver.insert<Post>(mockLogger, 'bulk_update_test', {
      id: 'bulk_post_3',
      type: 'POST',
      postId: 'bulk_post_3',
      authorId: 'bulk_user_2',
      title: 'Bulk 3',
      content: 'Bulk content 3',
      status: 'published',
      tags: ['tag2'],
      created: '2024-02-01T00:00:00.000Z',
      modified: '2024-02-01T00:00:00.000Z',
    });

    const updateResult = await driver.bulkUpdate<Post>(
      mockLogger,
      'bulk_update_test',
      'POST',
      {
        authorId: {
          operator: Filter.Operators.EQUAL,
          value: 'bulk_user_1',
        },
      } as FilterType<Post, keyof Post | 'created' | 'modified' | 'deleted'>,
      {
        deleted: now,
        modified: now,
      },
    );

    expect(updateResult.isOk()).toBe(true);
    if (updateResult.isOk()) {
      expect(updateResult.value.value.affected).toBe(2);
    }

    const updatedRows = await driver.find<Post>(
      mockLogger,
      'bulk_update_test',
      'POST',
      {
        filter: {
          authorId: {
            operator: Filter.Operators.EQUAL,
            value: 'bulk_user_1',
          },
        } as FilterType<Post, keyof Post | 'created' | 'modified' | 'deleted'>,
        orderBy: { field: 'id', direction: 'ASC' },
      },
    );

    expect(updatedRows.isOk()).toBe(true);
    if (updatedRows.isOk()) {
      const values = updatedRows.value.value;
      expect(values.length).toBe(0);
    }

    const rawRows = await pglite.query(`
      SELECT id, deleted, modified, data
      FROM bulk_update_test
      WHERE id IN ('bulk_post_1', 'bulk_post_2')
      ORDER BY id ASC;
    `);

    const row1 = rawRows.rows[0];
    const row2 = rawRows.rows[1];
    if (!isRecord(row1) || !isRecord(row2)) {
      throw new Error('Unexpected bulk update query response');
    }
    expect(new Date(String(row1['deleted'])).toISOString()).toBe(now);
    expect(new Date(String(row2['deleted'])).toISOString()).toBe(now);
    expect(new Date(String(row1['modified'])).toISOString()).toBe(now);
    expect(new Date(String(row2['modified'])).toISOString()).toBe(now);

    const data1 = row1['data'];
    const data2 = row2['data'];
    const parsedData1 = typeof data1 === 'string' ? JSON.parse(data1) : data1;
    const parsedData2 = typeof data2 === 'string' ? JSON.parse(data2) : data2;
    if (!isRecord(parsedData1) || !isRecord(parsedData2)) {
      throw new Error('Unexpected data column response');
    }
    expect(parsedData1['title']).toBe('Bulk 1');
    expect(parsedData2['title']).toBe('Bulk 2');

    const remainingResult = await driver.find<Post>(
      mockLogger,
      'bulk_update_test',
      'POST',
      {
        filter: {
          authorId: {
            operator: Filter.Operators.EQUAL,
            value: 'bulk_user_2',
          },
        } as FilterType<Post, keyof Post | 'created' | 'modified' | 'deleted'>,
      },
    );

    expect(remainingResult.isOk()).toBe(true);
    if (remainingResult.isOk()) {
      expect(remainingResult.value.value.length).toBe(1);
      expect(remainingResult.value.value[0]?.id).toBe('bulk_post_3');
    }
  });

  test('bulkUpdate should skip empty filters', async () => {
    const updateResult = await driver.bulkUpdate<Post>(
      mockLogger,
      'bulk_update_test',
      'POST',
      {} as FilterType<Post, keyof Post | 'created' | 'modified' | 'deleted'>,
      {
        deleted: '2024-02-02T00:00:00.000Z',
        modified: '2024-02-02T00:00:00.000Z',
      },
    );

    expect(updateResult.isOk()).toBe(true);
    if (updateResult.isOk()) {
      expect(updateResult.value.value.affected).toBe(0);
    }

    const remainingResult = await driver.find<Post>(
      mockLogger,
      'bulk_update_test',
      'POST',
      {
        filter: {
          authorId: {
            operator: Filter.Operators.EQUAL,
            value: 'bulk_user_2',
          },
        } as FilterType<Post, keyof Post | 'created' | 'modified' | 'deleted'>,
      },
    );

    expect(remainingResult.isOk()).toBe(true);
    if (remainingResult.isOk()) {
      expect(remainingResult.value.value.length).toBe(1);
      expect(remainingResult.value.value[0]?.id).toBe('bulk_post_3');
    }
  });

  test('Transaction gains countFiltered and bulkUpdate; base-column id filter works inside a transaction', async () => {
    await driver.insert<Post>(mockLogger, 'tx_test', {
      id: 'tx_countfiltered_1',
      type: 'POST',
      postId: 'tx_countfiltered_1',
      authorId: 'tx_countfiltered_author',
      title: 'a',
      content: 'a',
      status: 'draft',
      tags: [],
      created: '2024-03-01T00:00:00Z',
      modified: '2024-03-01T00:00:00Z',
    });
    await driver.insert<Post>(mockLogger, 'tx_test', {
      id: 'tx_countfiltered_2',
      type: 'POST',
      postId: 'tx_countfiltered_2',
      authorId: 'tx_countfiltered_author',
      title: 'b',
      content: 'b',
      status: 'draft',
      tags: [],
      created: '2024-03-01T00:00:00Z',
      modified: '2024-03-01T00:00:00Z',
    });

    {
      await using tx = await driver.beginTransaction();

      const countResult = await tx.countFiltered(
        mockLogger,
        'tx_test',
        'POST',
        {
          authorId: {
            operator: Filter.Operators.EQUAL,
            value: 'tx_countfiltered_author',
          },
        },
      );
      expect(countResult.isOk()).toBe(true);
      if (countResult.isOk()) {
        expect(countResult.value.value).toBe(2);
      }

      // Base-column `id` filter through bulkUpdate, inside the transaction
      // (the softDelete write path's id arity).
      const bulkUpdateResult = await tx.bulkUpdate<Post>(
        mockLogger,
        'tx_test',
        'POST',
        {
          id: {
            operator: Filter.Operators.EQUAL,
            value: 'tx_countfiltered_1',
          },
        } as FilterType<Post, keyof Post | 'created' | 'modified' | 'deleted'>,
        {
          deleted: '2024-03-02T00:00:00.000Z',
          modified: '2024-03-02T00:00:00.000Z',
        },
      );
      expect(bulkUpdateResult.isOk()).toBe(true);
      if (bulkUpdateResult.isOk()) {
        expect(bulkUpdateResult.value.value.affected).toBe(1);
      }

      // In-tx: the soft-deleted row is hidden from tx.get.
      const inTxGet = await tx.get<Post>(
        mockLogger,
        'tx_test',
        'tx_countfiltered_1',
      );
      expect(inTxGet.isOk()).toBe(true);
      if (inTxGet.isOk()) {
        expect(inTxGet.value.value).toBeUndefined();
      }
      expect((await tx.commit()).isOk()).toBe(true);
    }

    // After commit, the outer driver sees the soft-delete persisted.
    const afterCommit = await driver.get<Post>(
      mockLogger,
      'tx_test',
      'tx_countfiltered_1',
    );
    expect(afterCommit.isOk()).toBe(true);
    if (afterCommit.isOk()) {
      expect(afterCommit.value.value).toBeUndefined();
    }
  });

  test('tx.countFiltered uses corrected EVERY_IN containment semantics', async () => {
    const schema: CollectionSchema = {
      name: 'tx_array_filters',
      dals: [
        {
          type: 'POST',
          valueIndexes: ['authorId'],
          arrayIndexes: ['tags'],
        },
      ],
    };
    await driver.ensureCollection(mockLogger, schema, {
      createIfNotExists: true,
    });

    await driver.insert<Post>(mockLogger, 'tx_array_filters', {
      id: 'tx_arr_partial',
      type: 'POST',
      postId: 'tx_arr_p1',
      authorId: 'tx_arr_author',
      title: 'a',
      content: 'a',
      status: 'draft',
      tags: ['foo'],
      created: '2024-03-01T00:00:00Z',
      modified: '2024-03-01T00:00:00Z',
    });
    await driver.insert<Post>(mockLogger, 'tx_array_filters', {
      id: 'tx_arr_full',
      type: 'POST',
      postId: 'tx_arr_p2',
      authorId: 'tx_arr_author',
      title: 'b',
      content: 'b',
      status: 'draft',
      tags: ['foo', 'bar'],
      created: '2024-03-01T00:00:00Z',
      modified: '2024-03-01T00:00:00Z',
    });

    await using tx = await driver.beginTransaction();

    const everyInCount = await tx.countFiltered(
      mockLogger,
      'tx_array_filters',
      'POST',
      {
        tags: {
          operator: Filter.Operators.EVERY_IN,
          values: ['foo', 'bar'],
        },
      },
    );
    expect(everyInCount.isOk()).toBe(true);
    if (everyInCount.isOk()) {
      // Only tx_arr_full contains BOTH 'foo' and 'bar' — the corrected
      // containment direction (row ⊇ values), not the old row ⊆ values
      // (which would also have counted tx_arr_partial as a subset match).
      expect(everyInCount.value.value).toBe(1);
    }
  });
});

describe('DrizzleDriver read-view identity', () => {
  test('a Hyperdrive client keeps one identity across its per-isolate hosts', async () => {
    const drivers = [
      '2624add75712521a3c1380f52bafe43a',
      '38cfdf6466af957e0fac75ecabaea194',
    ].map(
      (host) =>
        new DrizzleDriver({
          connectionString: `postgresql://cfg-user:secret@${host}.hyperdrive.local:5432/cfg-id?sslmode=disable`,
          pooler: 'hyperdrive',
        }),
    );
    expect(drivers[0]!.readViewIdentity).toBe('hyperdrive:cfg-user/cfg-id');
    expect(drivers[1]!.readViewIdentity).toBe(drivers[0]!.readViewIdentity);
    await Promise.all(drivers.map((driver) => driver.disconnect()));
  });

  test('a direct client is identified by its connection target, never its password', async () => {
    const driver = new DrizzleDriver({
      connectionString: 'postgresql://role:secret@db.example:6432/postgres',
    });
    expect(driver.readViewIdentity).toBe(
      'postgres:role@db.example:6432/postgres',
    );
    await driver.disconnect();
  });
});

describe('DrizzleDriver beginTransaction', () => {
  // inkibra-cell spike 13: a transaction that failed before its callback ran
  // (BEGIN on a dropped connection) left beginTransaction awaiting forever,
  // so a construct's alarm hung until its 15-minute deadline.
  test('rejects when the transaction fails to begin, instead of hanging', async () => {
    const pglite = new PGlite();
    const driver = createPGliteDriver(pglite);
    await pglite.close();
    const outcome = await Promise.race([
      driver.beginTransaction().then(
        () => 'began',
        () => 'rejected',
      ),
      Bun.sleep(5_000).then(() => 'hung'),
    ]);
    expect(outcome).toBe('rejected');
  });

  // #1446: postgres.js waits for a pool connection with no limit, so a pool
  // whose connections never come back hung every later transaction. PGlite
  // has one connection, so a held transaction stands in for a lost one.
  test('rejects with TX_BEGIN_TIMEOUT when no connection frees up, and gives back one that arrives late', async () => {
    const pglite = new PGlite();
    const driver = DrizzleDriver.fromDb({
      db: drizzle(pglite),
      driverType: 'pglite',
      acquireTimeoutMs: 200,
    });
    try {
      const holder = await driver.beginTransaction();
      const started = performance.now();
      const waiting = await Promise.race([
        driver.beginTransaction().then(
          () => 'began',
          (error: unknown) => error,
        ),
        Bun.sleep(5_000).then(() => 'hung'),
      ]);
      expect(waiting).toMatchObject({
        code: 'TX_BEGIN_TIMEOUT',
        data: { timeoutMs: 200 },
      });
      expect(performance.now() - started).toBeLessThan(2_000);

      // The timed-out transaction gets the connection once the holder ends;
      // it must roll back at once, or the next transaction waits behind it.
      expect((await holder.commit()).isOk()).toBe(true);
      const next = await driver.beginTransaction();
      expect((await next.commit()).isOk()).toBe(true);
    } finally {
      await pglite.close();
    }
  });
});
