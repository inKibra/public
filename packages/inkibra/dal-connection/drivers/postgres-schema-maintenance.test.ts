import { describe, expect, test } from 'bun:test';
import {
  planSchemaMaintenance,
  type SchemaMaintenanceStep,
} from './postgres-schema-maintenance';

describe('planSchemaMaintenance', () => {
  test('builds indexes concurrently before the release and drops retired ones after it', () => {
    expect(
      planSchemaMaintenance([
        'CREATE INDEX "social_type_version_created_idx" ON "social" USING btree ("type","version","created");',
        'CREATE UNIQUE INDEX IF NOT EXISTS "auth_code_idx" ON "public"."auth" USING btree ((data->>\'code\')) WHERE "type" = \'CODE\';',
        'DROP INDEX "social_type_idx";',
        'CREATE TABLE "new_table" ("id" text PRIMARY KEY NOT NULL);',
      ]),
    ).toEqual([
      {
        kind: 'build-index',
        index: 'social_type_version_created_idx',
        table: 'social',
        unique: false,
        statement:
          'CREATE INDEX CONCURRENTLY IF NOT EXISTS "social_type_version_created_idx" ON "social" USING btree ("type","version","created")',
      },
      {
        kind: 'build-index',
        index: 'auth_code_idx',
        table: 'auth',
        unique: true,
        statement:
          'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "auth_code_idx" ON "public"."auth" USING btree ((data->>\'code\')) WHERE "type" = \'CODE\'',
      },
      {
        kind: 'drop-index',
        index: 'social_type_idx',
        statement: 'DROP INDEX CONCURRENTLY IF EXISTS "social_type_idx"',
      },
      {
        kind: 'push',
        statement: 'CREATE TABLE "new_table" ("id" text PRIMARY KEY NOT NULL)',
      },
    ]);
  });

  test('refuses destructive changes the online plan does not own', () => {
    expect(
      planSchemaMaintenance([
        'ALTER TABLE "social" DROP COLUMN "data";',
        'DROP TABLE "nkblogpost";',
        'ALTER TABLE "social" ALTER COLUMN "cas" SET DATA TYPE bigint;',
        // The old layout's generated columns are gone; a drop is a decision again.
        'ALTER TABLE "social" DROP COLUMN "part_owner";',
      ]).map((step) => step.kind),
    ).toEqual(['refused', 'refused', 'refused', 'refused']);
  });

  test('a definition change under the same name becomes one replacement, never a lone drop and a no-op build (#1471)', () => {
    const replacement: SchemaMaintenanceStep = {
      kind: 'replace-index',
      index: 'auth_code_idx',
      table: 'auth',
      unique: true,
      staging: 'auth_code_idx__next',
      build:
        'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "auth_code_idx__next" ON "public"."auth" USING btree ((data->>\'code\'),(data->>\'tenant\')) WHERE "type" = \'CODE\'',
      drop: 'DROP INDEX CONCURRENTLY IF EXISTS "public"."auth_code_idx"',
      rename:
        'ALTER INDEX IF EXISTS "public"."auth_code_idx__next" RENAME TO "auth_code_idx"',
      statement:
        'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "auth_code_idx" ON "public"."auth" USING btree ((data->>\'code\'),(data->>\'tenant\')) WHERE "type" = \'CODE\'',
    };
    // Before the release: drizzle-kit drops and rebuilds the name.
    expect(
      planSchemaMaintenance([
        'DROP INDEX "auth_code_idx";',
        'CREATE UNIQUE INDEX "auth_code_idx" ON "public"."auth" USING btree ((data->>\'code\'),(data->>\'tenant\')) WHERE "type" = \'CODE\';',
      ]),
    ).toEqual([replacement]);
    // After the release the staging index is also in the database, and
    // drizzle-kit would drop it: it is part of the same replacement.
    expect(
      planSchemaMaintenance([
        'DROP INDEX "auth_code_idx__next";',
        'DROP INDEX "auth_code_idx";',
        'CREATE UNIQUE INDEX "auth_code_idx" ON "public"."auth" USING btree ((data->>\'code\'),(data->>\'tenant\')) WHERE "type" = \'CODE\';',
      ]),
    ).toEqual([replacement]);
    // A swap interrupted after the old index was dropped: drizzle-kit would
    // build the name and drop the staging index, the only index left. The
    // plan resumes the replacement instead; its rename promotes the staging
    // index (#1487 review).
    expect(
      planSchemaMaintenance([
        'DROP INDEX "auth_code_idx__next";',
        'CREATE UNIQUE INDEX "auth_code_idx" ON "public"."auth" USING btree ((data->>\'code\'),(data->>\'tenant\')) WHERE "type" = \'CODE\';',
      ]),
    ).toEqual([replacement]);
    // A staging index without its replacement is a leftover to drop.
    expect(
      planSchemaMaintenance(['DROP INDEX "auth_code_idx__next";']),
    ).toEqual([
      {
        kind: 'drop-index',
        index: 'auth_code_idx__next',
        statement: 'DROP INDEX CONCURRENTLY IF EXISTS "auth_code_idx__next"',
      },
    ]);
  });
});
