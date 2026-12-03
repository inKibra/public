/**
 * A partition's one index: every member type's key fields, then `created, id`.
 * All members of one partition value sit together in the index, newest or
 * oldest first, so a partition read is one seek and an ordered walk that can
 * stop at a page. Both drivers derive the index expression and the query
 * expression from here, so the planner always matches them.
 */
import type { CollectionSchema, PartitionIndexConfig } from './driver';
import { postgresScalarPath, scalarPathSegments } from './scalar-path';

const BASE_COLUMNS = new Set(['id', 'type', 'version', 'created', 'modified']);

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

export function partitionIndexName(collection: string, partition: string) {
  return `${collection}_partition_${partition}`;
}

export function partitionIndexFor(
  schema: CollectionSchema,
  partition: string,
): PartitionIndexConfig | undefined {
  return schema.partitionIndexes?.find(
    (index) => index.partition === partition,
  );
}

/** `'A', 'B'`: the member types, for the index predicate and every query on it. */
export function partitionMembersSql(index: PartitionIndexConfig): string {
  return index.members.map((member) => quote(member.type)).join(', ');
}

function keyCase(
  index: PartitionIndexConfig,
  slot: number,
  typeColumn: string,
  field: (path: string) => string,
): string {
  const branches = index.members.map((member) => {
    const path = member.fields[slot];
    if (path === undefined)
      throw new Error(
        `Partition ${index.partition} member ${member.type} has no key slot ${slot}`,
      );
    return `WHEN ${typeColumn} = ${quote(member.type)} THEN ${field(path)}`;
  });
  return `CASE ${branches.join(' ')} END`;
}

/** SQLite expression for key slot `slot`, as both the index and its queries spell it. */
export function sqlitePartitionKey(
  index: PartitionIndexConfig,
  slot: number,
): string {
  return keyCase(index, slot, '"type"', (path) =>
    BASE_COLUMNS.has(path)
      ? `"${path}"`
      : (scalarPathSegments(path), `json_extract(data, '$.${path}')`),
  );
}

/** PostgreSQL expression for key slot `slot`; text in every branch, so `id` can join JSON fields. */
export function postgresPartitionKey(
  index: PartitionIndexConfig,
  slot: number,
): string {
  return keyCase(index, slot, 'type', (path) =>
    BASE_COLUMNS.has(path) ? `"${path}"::text` : postgresScalarPath(path, true),
  );
}

export function partitionKeySlots(index: PartitionIndexConfig): number {
  return index.members[0]?.fields.length ?? 0;
}
