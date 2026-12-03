import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Miniflare } from 'miniflare';
import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';
import { externalizeWorkerdNodeCompatPlugin } from '@inkibra/build-pack';
let miniflare: Miniflare;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: ['./__tests__/durable-sqlite-worker.ts'],
    target: 'browser',
    format: 'esm',
    splitting: false,
    packages: 'bundle',
    plugins: [externalizeWorkerdNodeCompatPlugin, loadSchemasPlugin],
    external: ['cloudflare:workers', 'node:async_hooks'],
  });
  if (!build.success || !build.outputs[0])
    throw new Error('Durable SQLite worker bundle failed');
  miniflare = new Miniflare({
    modules: true,
    script: await build.outputs[0].text(),
    durableObjects: {
      DURABLE: { className: 'DurableTestObject', useSQLite: true },
    },
    compatibilityDate: '2026-07-28',
    compatibilityFlags: ['nodejs_compat'],
  });
});

afterAll(async () => {
  await miniflare?.dispose();
});

describe('DurableSqliteDriver through real Durable Object SQLite', () => {
  test('reports a collection provisioned only once its table exists', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/provisioning-state',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      registered: false,
      provisioned: true,
      viaDriver: true,
      missing: false,
    });
  });

  test('global declared mode falls back for unsupported shapes while explicit declared stays strict', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/declared-index',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    const result = JSON.parse(body);
    expect(result).toMatchObject({
      first: { value: [{ id: 'active-1' }] },
      overridden: { value: [{ id: 'active-1' }] },
      ranged: { ids: ['active-3', 'active-2'] },
      quoted: ['active-2'],
      refined: { ids: ['active-1', 'active-3'] },
      count: 3,
      pages: ['active-1', 'active-2', 'active-3'],
      defaultOr: ['active-1', 'active-2'],
      strictOr: 'invalid-query',
      optimizer: ['active-1', 'active-2'],
      defaultIn: ['active-1', 'active-3'],
      strictIn: 'invalid-query',
      defaultWrongPrefix: ['active-2', 'history-2'],
      strictWrongPrefix: 'invalid-query',
      defaultSeparatePaths: ['active-1', 'active-3'],
      strictSeparatePaths: 'invalid-query',
      defaultWrongOrder: ['active-1', 'active-2', 'active-3'],
      strictWrongOrder: 'invalid-query',
      defaultListing: ['active-1', 'active-2', 'active-3'],
      strictListing: 'invalid-query',
      defaultGroupCount: {
        operation: 'groupCount',
        value: [{ value: 'active', count: 3 }],
      },
      strictGroupCount: 'invalid-query',
      activeRange: { value: { min: 1, max: 3 } },
      historyRange: { value: { min: 1, max: 2000 } },
      emptyRange: { value: null },
      activeSum: { value: 6 },
      emptySum: { value: 0 },
      uncoveredRange: 'invalid-query',
      uncoveredSum: 'invalid-query',
      defaultPartition: ['active-1', 'active-2', 'active-3'],
      strictPartition: 'invalid-query',
      analyzed: { value: [{ id: 'active-1' }] },
      empty: { value: [] },
      missingIndex: 'invalid-query',
    });
    for (const read of [
      result.first,
      result.overridden,
      result.ranged,
      result.refined,
      result.analyzed,
      result.empty,
      result.activeRange,
      result.historyRange,
      result.emptyRange,
      result.activeSum,
      result.emptySum,
    ])
      expect(read.rowsRead).toBeLessThanOrEqual(16);
  }, 30_000);

  test('uses live head paths without losing pinned branch or transactional reads', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/declared-index-views',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    const result = JSON.parse(body);
    expect(result).toMatchObject({
      current: [],
      pinned: [{ id: 'retained', state: 'before' }],
      transaction: [{ id: 'retained', state: 'after' }],
    });
    expect(result.currentRowsRead).toBeLessThanOrEqual(8);
  }, 30_000);

  test('indexes absent and explicit null payloads without treating empty strings or retained revisions as absent', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/presence-index',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      first: ['absent'],
      second: ['null'],
      current: ['null'],
    });
  }, 30_000);
  test('updates guarded ownership fields without reading retained payloads, preserving CAS and JSON absence', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/partial-updates',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toMatchObject({
      changed: 1,
      stale: 0,
      released: 1,
      staleCasRejected: true,
      payloadPreserved: true,
      ownerRemoved: true,
      explicitNullPreserved: true,
      booleanPreserved: true,
    });
  });
  test('normalizes limits and latches cumulative scan and byte budgets across transactions', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/read-budget',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      nullCount: 100,
      unlimitedCount: 150,
      oversized: 'invalid-query',
      firstPage: 75,
      scanFailure: 'read-budget-exceeded',
      subsequentFailure: 'read-budget-exceeded',
      byteFailure: 'read-budget-exceeded',
      triggers: 1,
      rolledBack: true,
      removedUnderBudget: true,
      removed: true,
    });
  }, 30_000);
  test('queries nested scalar IDs and preserves numeric ordering, missing values and uniqueness', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/nested-scalars',
    );
    const body = await response.text();
    if (response.status !== 200)
      throw new Error(
        `Nested scalar contract failed (${response.status}): ${body}`,
      );
    expect(JSON.parse(body)).toEqual({
      found: ['two'],
      ordered: ['one', 'two'],
      range: { min: 2, max: 10 },
      sum: 12,
      quartiles: {
        min: 2,
        lowerQuartile: 2,
        median: 10,
        upperQuartile: 10,
        max: 10,
      },
      emptyQuartiles: null,
      representatives: ['missing-leaf'],
      independentNulls: 4,
      noFallback: 0,
      population: {
        min: 2,
        lowerQuartile: 2,
        median: 2,
        upperQuartile: 2,
        max: 2,
      },
      seeded: [{ id: 'one' }, { id: 'missing-parent' }],
      occurrences: [
        { value: 'blue', count: 4 },
        { value: 'red', count: 8 },
      ],
      duplicateRejected: true,
      missing: ['missing-leaf', 'missing-parent'],
      explicitNull: ['missing-leaf', 'missing-parent', 'one', 'two'],
      projected: [
        { id: 'missing-leaf', providerIds: {}, flag: false, nullable: null },
        { id: 'missing-parent', flag: false, nullable: null },
        {
          id: 'one',
          providerIds: { checkoutId: 'cs_one', sequence: 2 },
          flag: false,
          nullable: null,
        },
        {
          id: 'two',
          providerIds: { checkoutId: 'cs_two', sequence: 10 },
          flag: false,
          nullable: null,
        },
      ],
    });
  }, 30_000);
  test('covers CRUD, CAS, filters/order, soft deletes, batches, partitions, and transaction atomicity', async () => {
    const response = await miniflare.dispatchFetch('https://contract.local/');
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error(
        `Durable Object request failed (${response.status}): ${body}`,
      );
    }
    expect(JSON.parse(body)).toEqual({
      insertCas: '1',
      duplicateCode: '23505',
      settled: ['fulfilled', 'rejected', 'fulfilled'],
      emptyFilter: true,
      emptyUpdates: true,
      emptyTxFilter: true,
      emptyTxUpdates: true,
      bulkDeletedSkip: true,
      txDeletedSkip: true,
      arrayCollisionRejected: true,
      incompatibleIndexRejected: true,
      upsertSettled: ['fulfilled', 'fulfilled'],
      ordered: ['d', 'b', 'a'],
      directFindPage: true,
      directCount: true,
      directBulkAffected: true,
      directRemoveCasRejected: true,
      directRemoveAbsent: true,
      directRemovePhysical: true,
      txFindPage: true,
      txCount: true,
      txBulkAffected: true,
      txRemoveCasRejected: true,
      txRemoveAbsent: true,
      txRemovePhysical: true,
      compositeIndexUsed: true,
      customUniqueIndexContract: true,
      affected: 1,
      active: ['b', 'c', 'd'],
      hiddenGet: true,
      hiddenMany: true,
      hiddenExists: true,
      hiddenTxGet: true,
      hiddenTxMany: true,
      hiddenTxExists: true,
      partition: [
        'aba',
        'b',
        'direct-aba',
        'direct-upsert',
        'e',
        'f',
        'other-row',
      ],
      unfilteredPartition: true,
      partitions: ['owner-1', 'owner-2'],
      undeclared: true,
      strictRejected: true,
      arraySchemaReady: true,
      findDefault: true,
      partitionDefault: true,
      readYourWrites: true,
      rolledBack: true,
      committed: true,
      replaceAdvanced: true,
      directBulkReplaceAdvanced: true,
      directBulkReplaceStaleRejected: true,
      txBulkReplaceAdvanced: true,
      txBulkReplaceStaleRejected: true,
      replacePreservedCreated: true,
      staleReplaceRejected: true,
      removed: true,
      removeUpsertNoAba: true,
      directUpsertManyPreservedCreated: true,
      directUpsertPreservedCreated: true,
      getManyOrder: true,
      directBulkCreatedPreserved: true,
      txBulkCreatedPreserved: true,
      directAbaNoAba: true,
      txReplacePreservedCreated: true,
      atomicMultiCollectionCommit: true,
      atomicMultiCollectionRollback: true,
      directAccessRejected: true,
      directWriteRejected: true,
      queuedTransactionsFifo: true,
      inactiveInsertMany: true,
      disposeRolledBack: true,
    });
  }, 30_000);
  test('releases admission after transaction participant setup failure', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/setup-failure',
    );
    const body = await response.text();
    if (response.status !== 200)
      throw new Error(
        `Setup failure contract failed (${response.status}): ${body}`,
      );
    expect(JSON.parse(body)).toEqual({
      setupFailed: true,
      successorReleased: true,
    });
  }, 30_000);
  test('releases admission after platform acquisition failure', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/acquisition-failure',
    );
    const body = await response.text();
    if (response.status !== 200)
      throw new Error(
        `Acquisition failure contract failed (${response.status}): ${body}`,
      );
    expect(JSON.parse(body)).toEqual({
      acquisitionFailed: true,
      successorReleased: true,
    });
  }, 30_000);
  test('releases queued successor after rollback', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/rollback-queue',
    );
    const body = await response.text();
    if (response.status !== 200)
      throw new Error(
        `Rollback queue contract failed (${response.status}): ${body}`,
      );
    expect(JSON.parse(body)).toEqual({
      rollbackReleased: true,
      successorReleased: true,
    });
  }, 30_000);
  test('defers collection reads while preserving transaction visibility and rollback', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/deferred-transaction',
    );
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error(
        `Durable Object request failed (${response.status}): ${body}`,
      );
    }
    expect(JSON.parse(body)).toEqual({
      readYourWrites: true,
      rolledBack: true,
      unrelatedCollectionIgnored: true,
      committed: true,
    });
  }, 30_000);
  test('stores no generated columns for declared models; an old generated-column table no longer starts', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/retired-columns',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      freshHasGenerated: false,
      oldLayoutRefused: expect.stringMatching(
        /^Collection retired_columns would remove or retype column /,
      ),
      layout: [
        [
          'other',
          [
            ['POST', 1, 1, 1],
            ['REPLY', 1, 2, 2],
          ],
        ],
      ],
      reportsBytes: true,
    });
  });
  test('head indexes answer main-view visibility; startup index work rebuilds old ones one per step', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/head-visibility',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      oldHeadIndexes: 2,
      rebuilt: [
        'rebuild index head_visibility_type_version_created_idx_head',
        'rebuild index head_visibility_QUEUE_byGroupRankId_head',
      ],
      convertedOnce: true,
      // Head indexes without purged = 0: the purged head at the top of the
      // range is read and discarded, and the default index is not covering.
      before: {
        range: { value: { min: 1, max: 1999 }, rowsRead: 3 },
        sum: { value: 1999000, rowsRead: 2000 },
        count: { value: 1999, rowsRead: 2000 },
        coveringCount: false,
      },
      // range seeks each end: two index entries, whatever the row count.
      after: {
        range: { value: { min: 1, max: 1999 }, rowsRead: 2 },
        sum: { value: 1999000, rowsRead: 1999 },
        count: { value: 1999, rowsRead: 1999 },
        coveringCount: true,
      },
    });
  });
  test('startup index work purges superseded revisions first, so index builds read head rows only', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/purge-before-indexes',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      before: 66,
      // 48 superseded call revisions, in bounded batches; notes untouched.
      after: 18,
      purges: [20, 20, 8],
      purgeBeforeIndexWork: true,
      built: [
        'build index purge_first_CALL_byOwnerId',
        'build index purge_first_CALL_byOwnerId_head',
      ],
      rebuiltIndexes: 2,
      // The full-history index built after the purge holds one entry per call.
      builtFullIndexEntries: 12,
      callRows: 12,
      noteRows: 6,
      convertedOnce: true,
    });
  });
  test('relationships seek the partition index per candidate instead of scanning the related type', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/partition-relationships',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    const result = JSON.parse(body);
    expect(result.having).toEqual(['post-3', 'post-7']);
    expect(result.lacking).toBe(18);
    // 20 candidate posts, each one seek; scanning replies would read about 40,000 rows.
    expect(result.rowsRead).toBeLessThan(100);
  });
  test('reads a partition as one ordered walk on its index, by keyset, in main and in a branch', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/partition-pages',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      firstPage: [
        'reaction-199',
        'reply-198',
        'reaction-197',
        'reaction-195',
        'reply-194',
      ],
      // One walk on the partition index: it reads only the page.
      firstRead: 5,
      secondPage: [
        'reaction-193',
        'reaction-191',
        'reply-190',
        'reaction-189',
        'reaction-187',
      ],
      walked: 151,
      ordered: true,
      endsWithPost: 'post-hot',
      branch: ['reply-branch', expect.any(String)],
      main: [expect.stringMatching(/^(reply|reaction)-/)],
    });
  });
  test('replaces the earlier default indexes with (type, version, created) without copying the table', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/default-indexes',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      indexes: [
        'default_indexes_type_version_created_idx',
        'default_indexes_type_version_created_idx_head',
      ],
      tableUnchanged: true,
      newest: 3,
    });
  });
  test('builds indexes outside the read budget while queries in the same scope stay budgeted', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/schema-maintenance-budget',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      built: true,
      buildError: '',
      indexExists: true,
      chargedForSchema: 0,
      queryStillBudgeted: true,
    });
  });
  test('adds indexed fields to populated SQLite without losing documents or invalidating CAS', async () => {
    const response = await fetch(
      new URL('/additive-schema', await miniflare.ready),
    );
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error(
        `Durable Object request failed (${response.status}): ${body}`,
      );
    }
    expect(JSON.parse(body)).toEqual({
      documentPreserved: true,
      casPreserved: true,
      matches: [{ id: 'retained', rank: 42 }],
      originalCasStillWritable: true,
      updatedMatches: [{ id: 'retained', rank: 43 }],
    });
  }, 30_000);
  test('replaces legacy generated value indexes with declared JSON indexes while preserving data, CAS, and upgrades', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/collection-builder-upgrade-index',
    );
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error(
        `Legacy value index cutover failed (${response.status}): ${body}`,
      );
    }
    expect(JSON.parse(body)).toEqual({
      numericOrder: [2, 10],
      numericDocumentPreserved: true,
      numericCasPreserved: true,
      numericOriginalCasStillWritable: true,
      documentPreserved: true,
      casPreserved: true,
      indexedQueryPreserved: true,
      upgradedReadPreserved: true,
      searchHits: [
        { id: 'authorization-legacy', status: 'enabled', version: 2 },
      ],
      searchMissing: [],
    });
  }, 30_000);
  test('evolves markerless legacy SQLite schemas without losing rows, constraints, or CAS floors', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/schema-migration',
    );
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error(
        `Durable Object request failed (${response.status}): ${body}`,
      );
    }
    const result = JSON.parse(body);
    if (!result.failureRejectedAtomically) {
      throw new Error(
        `Rollback invariant diagnostic: ${JSON.stringify(result.failureDiagnostic)}`,
      );
    }
    expect(result).toEqual({
      markerPublished: true,
      generatedFieldAdded: true,
      generatedExpressionChanged: true,
      legacyValueIndexExpression: true,
      generatedValueIndexRebuilt: true,
      liveReadPreserved: true,
      softDeletedHidden: true,
      generatedQueryWorks: true,
      generatedValueQueryWorks: true,
      storageMarkerPreserved: true,
      allocatorFloorRetained: true,
      partialUniqueRetained: true,
      newUniqueEnforced: true,
      destructiveChangeRejected: true,
      failureRejectedAtomically: true,
      oldDriverStillWorks: true,
    });
  }, 30_000);
  test('matches Boolean EQUAL and NOT_EQUAL filters on indexed and JSON fields', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/boolean-filters',
    );
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error(
        `Durable Object request failed (${response.status}): ${body}`,
      );
    }
    expect(JSON.parse(body)).toEqual({
      indexed: {
        equalTrue: ['indexed-true-json-false'],
        equalFalse: ['indexed-false-json-true'],
        notEqualTrue: ['indexed-false-json-true'],
        notEqualFalse: ['indexed-true-json-false'],
      },
      json: {
        equalTrue: ['indexed-false-json-true'],
        equalFalse: ['indexed-true-json-false'],
        notEqualTrue: ['indexed-true-json-false'],
        notEqualFalse: ['indexed-false-json-true'],
      },
    });
  }, 30_000);
  test('purges superseded revisions and tombstones by id, honouring pinned branches, without reading payloads (#1452)', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/superseded-revisions',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      coveringPlan: true,
      removedUnderBudget: true,
      // kept:a and kept:b with 5 revisions each; kept:gone with 2 and its
      // tombstone.
      before: 13,
      // While pinned: 4 of a, 4 of b, 2 of gone and its tombstone; a's head
      // at the pin stays.
      pinnedRemoved: 11,
      // Once the branch retires, that one goes too.
      batches: [1],
      after: 2,
      untouched: 3,
      currentRank: 5,
    });
  }, 60_000);
  test('a runtime driver registers collections behind an open transaction; reads still refuse', async () => {
    // Production: reloading MCP connections while a construct cell worked
    // re-registered their collections and failed with the refusal below.
    const response = await miniflare.dispatchFetch(
      'https://contract.local/external-schema-behind-transaction',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      collection: 'ran',
      index: 'ran',
      read: 'Direct driver operations are unavailable while a transaction is active',
    });
  }, 30_000);
  test('background purges wait behind an open transaction; they do not refuse', async () => {
    // Production 10.1.x: the voice maintenance alarm failed every run in a
    // busy cell with "Direct driver operations are unavailable while a
    // transaction is active".
    const response = await miniflare.dispatchFetch(
      'https://contract.local/upkeep-behind-transaction',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      direct:
        'Direct driver operations are unavailable while a transaction is active',
      waited: true,
      first: 'commit',
      supersededRemoved: 1,
      deletedRemoved: 1,
      directAfter: true,
    });
  }, 30_000);
  test('a branch opens once an open transaction finishes; it does not refuse', async () => {
    // A request's rehearsal and a model turn's script each preview on a
    // branch beside the other's transaction; refusing failed one of them
    // ("openBranch: Direct driver operations are unavailable while a
    // transaction is active").
    const response = await miniflare.dispatchFetch(
      'https://contract.local/branch-behind-transaction',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      opened: true,
      order: ['commit', 'branch'],
      retired: true,
    });
  }, 30_000);
  test('bounded removal soft-deletes the oldest matching rows a batch at a time, and purge removes tombstones past their grace keeping CAS floors', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/bounded-removal-purge',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      // 8 of stream a are expired: 3, 3, 2, then none left.
      marked: [3, 3, 2, 0],
      liveTimestamps: ['2026-08-27T00:00:08.000Z', '2026-08-27T00:00:09.000Z'],
      // Soft deletion keeps every row.
      beforePurge: 20,
      gracedRemoved: 0,
      // 5, then 3, then nothing: stream b and live rows untouched.
      purged: [5, 3, 0],
      afterPurge: 12,
      // Stream b's own tombstone is outside the purge's filter and stays.
      otherStreamMarked: 1,
      otherStreamTombstones: 1,
      highestRemoved: ['b:9'],
      infiniteLimitRefused: true,
      reinsertedCasAboveOne: true,
    });
  }, 60_000);
  test('keeps versioned branch reads pinned and retires branch views safely', async () => {
    const response = await miniflare.dispatchFetch(
      'https://contract.local/versioned-branch',
    );
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error(
        `Versioned branch contract failed (${response.status}): ${body}`,
      );
    }
    expect(JSON.parse(body)).toEqual({
      delayedFirstRead: true,
      branchWrites: ['fulfilled', 'fulfilled', 'rejected'],
      oldestPinRetained: true,
      retired: true,
      historyCollected: true,
      retiredViewTypedError: true,
    });
  }, 30_000);
  describe('findPage over a declared (group, sequence, id) index', () => {
    type ObservedPage = {
      ids: string[];
      hasNext: boolean;
      rowsRead: number;
      rowsReturned: number;
      selects: number;
      plans: string[];
    };
    type FindPageEvidence = {
      mainPages: ObservedPage[];
      branchPages: ObservedPage[];
      resizedIds: string[];
      retainedRecordPreserved: boolean;
      settledMain: ObservedPage;
      pinnedAfterSettlement: ObservedPage;
      rejections: Record<
        | 'mainCursorOnBranch'
        | 'branchCursorOnMain'
        | 'otherFilter'
        | 'otherOrder',
        string
      >;
      retired: boolean;
    };
    const size = 7;
    // 40 sequences x 5 tied ids; size 7 never aligns with a tie group.
    const liveRows = (extraId: string) =>
      [
        ...Array.from({ length: 40 }, (_, sequence) =>
          ['a', 'b', 'c', 'd', 'e'].map((letter) => ({
            id: `${letter}-${sequence}`,
            sequence,
          })),
        ).flat(),
        { id: extraId, sequence: 1 },
      ]
        .sort(
          (left, right) =>
            left.sequence - right.sequence ||
            (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
        )
        .map((row) => row.id);
    const chunks = (ids: string[]) =>
      Array.from({ length: Math.ceil(ids.length / size) }, (_, page) =>
        ids.slice(page * size, (page + 1) * size),
      );
    let evidence: FindPageEvidence;

    beforeAll(async () => {
      const response = await miniflare.dispatchFetch(
        'https://contract.local/find-page-read-cost',
      );
      const body = await response.text();
      if (response.status !== 200)
        throw new Error(
          `findPage read-cost contract failed (${response.status}): ${body}`,
        );
      evidence = JSON.parse(body);
    }, 120_000);
    test('upgrades retained revisions without changing records or pins, and excludes settled history from main scans', () => {
      expect(evidence.retainedRecordPreserved).toBe(true);
      expect(evidence.settledMain.ids).toEqual([]);
      expect(evidence.settledMain.rowsRead).toBeLessThan(20);
      expect(evidence.pinnedAfterSettlement.ids).toEqual(
        liveRows('zz-branch').slice(0, size),
      );
    });

    test('main view returns canonical tie-complete pages and continues across later writes', () => {
      const expected = liveRows('zz-main');
      expect(evidence.mainPages.map((page) => page.ids)).toEqual(
        chunks(expected),
      );
      // Only a short final page ends the walk; every full page carries a cursor.
      expect(evidence.mainPages.map((page) => page.hasNext)).toEqual(
        chunks(expected).map((ids) => ids.length === size),
      );
      // A cursor from a page of 7 continues correctly with a different size.
      expect(evidence.resizedIds).toEqual(expected.slice(size, size + 3));
    });

    test('checkpoint view pages its own pinned rows and never mixes main-only writes', () => {
      const expected = liveRows('zz-branch');
      expect(evidence.branchPages.map((page) => page.ids)).toEqual(
        chunks(expected),
      );
      expect(evidence.retired).toBe(true);
    });

    test('rejects cursors from another view, filter, or ordering', () => {
      expect(evidence.rejections).toEqual({
        mainCursorOnBranch: 'invalid-query',
        branchCursorOnMain: 'invalid-query',
        otherFilter: 'invalid-query',
        otherOrder: 'invalid-query',
      });
    });

    for (const view of ['mainPages', 'branchPages'] as const) {
      test(`${view}: continuation cost depends on tie phase, not on how much prefix precedes the cursor`, () => {
        const pages = evidence[view];
        // Pages 0-1 cover sequences 0-1 (11 rows including the later tie row).
        // From page 2 every page starts in a regular 5-id tie group, and 7
        // rows x 5 pages = 7 whole sequences, so pages k and k+5 begin at the
        // same offset inside a tie group and span the same index geometry. A
        // bounded seek therefore reads the same rows for both; a rescan of
        // the old prefix reads about 35 more entries per five pages. Short
        // final page excluded.
        const fullPages = pages.filter((page) => page.ids.length === size);
        const pairs = fullPages
          .slice(2, fullPages.length - 5)
          .map((page, offset) => [
            page.rowsRead,
            fullPages[offset + 7]?.rowsRead,
          ]);
        expect(pairs).toHaveLength(21);
        expect(pairs.filter(([early, late]) => early !== late)).toEqual([]);
        // No count/lookahead/over-fetch: SQL returned exactly the page.
        expect(
          pages.filter((page) => page.rowsReturned !== page.ids.length),
        ).toEqual([]);
      });

      test(`${view}: every page executes a SELECT with an obtainable query plan`, () => {
        const pages = evidence[view];
        expect(pages.filter((page) => page.selects < 1)).toEqual([]);
        expect(
          pages
            .flatMap((page) => page.plans)
            .filter((plan) => plan.startsWith('explain-failed')),
        ).toEqual([]);
      });
    }

    test('main continuation plans use the declared index for the equality prefix and ordering', () => {
      // Index (group, sequence, id) with group = ? supplies the requested
      // order directly, so a sort or an unindexed table scan means the
      // declared index is not being used. Branch visibility plans are not
      // held to this: their plans are reported for review only.
      const plans = evidence.mainPages.flatMap((page) => page.plans);
      expect(plans.some((plan) => /USING (COVERING )?INDEX/.test(plan))).toBe(
        true,
      );
      expect(
        plans.filter(
          (plan) =>
            /TEMP B-TREE/.test(plan) ||
            /^SCAN "?page_read_cost"?(?! USING)/.test(plan),
        ),
      ).toEqual([]);
    });
  });
});
