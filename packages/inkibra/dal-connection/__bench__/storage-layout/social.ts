/**
 * Social-shaped partition measurements: a post and its activity (comments,
 * reactions, reposts) read newest first, across types, in one partition.
 *
 * Layouts share the base table without generated columns and the proposed
 * framework defaults: one `(type, version, created)` index (no `modified`),
 * plus the versioning indexes. They differ only in how the `post` partition is
 * indexed:
 * - `d`: per-type partition indexes `(key, created, id)`; a global page is a
 *   pinned `UNION ALL` of per-type pages, merged.
 * - `f`: one partition index over all member types, keyed by a `CASE` that picks
 *   each type's key field, then `created, id`.
 * - `fs`: as `f`, with the post sorted ahead of its activity, so the post and
 *   its latest activity come back in one walk.
 */
export const SOCIAL_MEMBERS = [
  'POST',
  'COMMENT',
  'REACTION',
  'REPOST',
] as const;
export type Member = (typeof SOCIAL_MEMBERS)[number];
const ACTIVITY = SOCIAL_MEMBERS.filter((type) => type !== 'POST');
export const KEY_FIELD: Record<Member, string> = {
  POST: 'id',
  COMMENT: "json_extract(data, '$.postId')",
  REACTION: "json_extract(data, '$.postId')",
  REPOST: "json_extract(data, '$.originalPostId')",
};
const list = (types: readonly string[]) =>
  types.map((type) => `'${type}'`).join(', ');
const keyCase = (types: readonly Member[]) =>
  `CASE ${types.map((type) => `WHEN type = '${type}' THEN ${KEY_FIELD[type]}`).join(' ')} END`;
const KEY_CASE = keyCase([...SOCIAL_MEMBERS]);
const MEMBERS = list(SOCIAL_MEMBERS);
/** The post sorts after every timestamp, so a newest-first walk meets it first. */
const SORT_CASE = `CASE WHEN type = 'POST' THEN '9999' ELSE created END`;

const BASE = `(
  "id" TEXT NOT NULL, "type" TEXT NOT NULL, "version" INTEGER NOT NULL DEFAULT 0,
  "created" TEXT NOT NULL, "modified" TEXT NOT NULL, "deleted" TEXT, "data" TEXT NOT NULL,
  "cas" INTEGER NOT NULL DEFAULT 1, "revision" INTEGER NOT NULL, "branch" TEXT,
  "purged" INTEGER NOT NULL DEFAULT 0, "is_head" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("id", "revision"))`;

/** Base table, versioning indexes and the proposed defaults. */
function baseLayout(table: string): string[] {
  return [
    `CREATE TABLE "${table}" ${BASE}`,
    `CREATE UNIQUE INDEX "${table}_head_id_idx" ON "${table}" ("id") WHERE "is_head" = 1`,
    `CREATE INDEX "${table}_identity_revision_idx" ON "${table}" ("id", "branch", "revision")`,
    `CREATE INDEX "${table}_branch_revision_idx" ON "${table}" ("branch", "revision")`,
    `CREATE INDEX "${table}_type_version_created_idx" ON "${table}" ("type", "version", "created")`,
    `CREATE INDEX "${table}_type_version_created_idx_head" ON "${table}" ("type", "version", "created") WHERE "is_head" = 1`,
  ];
}

export const LAYOUT_NAMES = ['d', 'f', 'fs'] as const;
export type LayoutName = (typeof LAYOUT_NAMES)[number];

export function layoutDdl(layout: LayoutName, table: string): string[] {
  switch (layout) {
    case 'd':
      return [
        ...baseLayout(table),
        ...ACTIVITY.flatMap((type) => [
          `CREATE INDEX "${table}_${type}_post" ON "${table}" (${KEY_FIELD[type]}, created, id) WHERE type = '${type}'`,
          `CREATE INDEX "${table}_${type}_post_head" ON "${table}" (${KEY_FIELD[type]}, created, id) WHERE type = '${type}' AND is_head = 1`,
        ]),
      ];
    case 'f':
      return [
        ...baseLayout(table),
        ...partitionIndex(table, 'post', [...SOCIAL_MEMBERS], 'created'),
      ];
    case 'fs':
      return [
        ...baseLayout(table),
        ...partitionIndex(table, 'post', [...SOCIAL_MEMBERS], `(${SORT_CASE})`),
      ];
  }
}

export function partitionIndex(
  table: string,
  name: string,
  types: readonly string[],
  sort: string,
) {
  // A type the shape does not know yet keys on `postId`, like comments.
  const fields: ReadonlyMap<string, string> = new Map(
    Object.entries(KEY_FIELD),
  );
  const key = `CASE ${types
    .map(
      (type) =>
        `WHEN type = '${type}' THEN ${fields.get(type) ?? "json_extract(data, '$.postId')"}`,
    )
    .join(' ')} END`;
  return [
    `CREATE INDEX "${table}_${name}" ON "${table}" ((${key}), ${sort}, id) WHERE type IN (${list(types)})`,
    `CREATE INDEX "${table}_${name}_head" ON "${table}" ((${key}), ${sort}, id) WHERE type IN (${list(types)}) AND is_head = 1`,
  ];
}

export type SocialCounts = {
  posts: number;
  hotActivity: number;
  activityPerPost: number;
  unrelated: number;
};

export function socialCounts(size: number): SocialCounts {
  const posts = Math.max(50, Math.round(size / 100));
  const hotActivity = Math.round(size * 0.2);
  const unrelated = Math.round(size * 0.2);
  const activityPerPost = Math.max(
    1,
    Math.floor((size - posts - hotActivity - unrelated) / (posts - 1)),
  );
  return { posts, hotActivity, activityPerPost, unrelated };
}

/**
 * Activity is 80% reactions, 15% comments, 5% reposts, interleaved in time.
 * `post-0` is hot; every other post has the same modest activity.
 */
export function seedStatements(table: string, counts: SocialCounts): string[] {
  const rows = (
    count: number,
    id: string,
    type: string,
    created: string,
    data: string,
  ) =>
    count > 0
      ? [
          `INSERT INTO "${table}" (id, revision, branch, purged, is_head, type, version, created, modified, deleted, data, cas)
      WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM n WHERE x + 1 < ${count})
      SELECT ${id}, 1, NULL, 0, 1, ${type}, 1, ${created}, ${created}, NULL, ${data}, 1 FROM n`,
        ]
      : [];
  const at = (seconds: string) =>
    `strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || (${seconds}) || ' seconds')`;
  const activityType = `CASE WHEN x % 20 < 16 THEN 'REACTION' WHEN x % 20 < 19 THEN 'COMMENT' ELSE 'REPOST' END`;
  const activityData = (post: string) =>
    `CASE WHEN x % 20 = 19 THEN json_object('originalPostId', ${post}, 'by', 'user-' || (x % 997))
      ELSE json_object('postId', ${post}, 'by', 'user-' || (x % 997), 'text', 'hello') END`;
  return [
    ...rows(
      counts.posts,
      `'post-' || x`,
      `'POST'`,
      at('x'),
      `json_object('author', 'user-' || (x % 997), 'text', 'a post')`,
    ),
    ...rows(
      counts.hotActivity,
      `'hot-' || x`,
      activityType,
      at('100000 + x'),
      activityData(`'post-0'`),
    ),
    ...rows(
      (counts.posts - 1) * counts.activityPerPost,
      `'act-' || x`,
      activityType,
      at('100000 + x'),
      activityData(`'post-' || (1 + x % ${counts.posts - 1})`),
    ),
    ...rows(
      counts.unrelated,
      `'event-' || x`,
      `'FEED_EVENT'`,
      at('x'),
      `json_object('kind', 'impression')`,
    ),
  ];
}

type Query = { query: string; bindings: unknown[] };
type Cursor = { sort: string; id: string };

/** Newest-first page of a post's activity across types, after an optional keyset cursor. */
export function globalPage(
  layout: LayoutName,
  table: string,
  post: string,
  options: {
    limit: number;
    after?: Cursor;
    offset?: number;
    includePost?: boolean;
  },
): Query {
  const after =
    options.after === undefined ? [] : [options.after.sort, options.after.id];
  if (layout === 'd') {
    const take = options.limit + (options.offset ?? 0);
    const parts = ACTIVITY.map(
      (type) =>
        `SELECT * FROM (SELECT id, type, created FROM "${table}" INDEXED BY "${table}_${type}_post_head" WHERE type = '${type}' AND is_head = 1 AND ${KEY_FIELD[type]} = ?1${options.after === undefined ? '' : ' AND (created, id) < (?2, ?3)'} ORDER BY created DESC, id DESC LIMIT ${take})`,
    );
    return {
      query: `SELECT id, type, created FROM (${parts.join(' UNION ALL ')}) ORDER BY created DESC, id DESC LIMIT ${options.limit}${options.offset ? ` OFFSET ${options.offset}` : ''}`,
      bindings: [post, ...after],
    };
  }
  const sort = layout === 'fs' ? `(${SORT_CASE})` : 'created';
  const limit = options.limit + (options.includePost ? 1 : 0);
  return {
    query: `SELECT id, type, created FROM "${table}" INDEXED BY "${table}_post_head" WHERE type IN (${MEMBERS}) AND is_head = 1 AND (${KEY_CASE}) = ?${options.after === undefined ? '' : ` AND (${sort}, id) < (?, ?)`}${options.includePost ? '' : " AND type != 'POST'"} ORDER BY ${sort} DESC, id DESC LIMIT ${limit}${options.offset ? ` OFFSET ${options.offset}` : ''}`,
    bindings: [post, ...after],
  };
}

/** Newest-first page of one activity type only. */
export function typePage(
  layout: LayoutName,
  table: string,
  post: string,
  type: Member,
  limit: number,
): Query {
  if (layout === 'd')
    return {
      query: `SELECT id, type, created FROM "${table}" INDEXED BY "${table}_${type}_post_head" WHERE type = '${type}' AND is_head = 1 AND ${KEY_FIELD[type]} = ? ORDER BY created DESC, id DESC LIMIT ${limit}`,
      bindings: [post],
    };
  const sort = layout === 'fs' ? `(${SORT_CASE})` : 'created';
  return {
    query: `SELECT id, type, created FROM "${table}" INDEXED BY "${table}_post_head" WHERE type IN (${MEMBERS}) AND is_head = 1 AND (${KEY_CASE}) = ? AND type = '${type}' ORDER BY ${sort} DESC, id DESC LIMIT ${limit}`,
    bindings: [post],
  };
}

/** The cursor that starts page `page` (1-based) of a post's activity feed. Setup only. */
export function cursorQuery(
  table: string,
  post: string,
  page: number,
  limit: number,
): Query {
  return {
    query: `SELECT created AS sort, id FROM "${table}" WHERE type IN (${list(ACTIVITY)}) AND is_head = 1 AND (${KEY_CASE}) = ? ORDER BY created DESC, id DESC LIMIT 1 OFFSET ${(page - 1) * limit - 1}`,
    bindings: [post],
  };
}

/** A model-only listing served by the proposed `(type, version, created)` default. */
export function newestPosts(table: string): Query {
  return {
    query: `SELECT id FROM "${table}" INDEXED BY "${table}_type_version_created_idx_head" WHERE type = 'POST' AND version = 1 AND is_head = 1 ORDER BY created DESC LIMIT 20`,
    bindings: [],
  };
}

/** The post by its id, then its latest activity from the partition index: two seeks, one statement. */
export function postWithActivity(
  table: string,
  post: string,
  limit: number,
): Query {
  const page = globalPage('f', table, post, { limit });
  return {
    query: `SELECT id, type, created FROM "${table}" INDEXED BY "${table}_head_id_idx" WHERE id = ?1 AND is_head = 1 UNION ALL SELECT * FROM (${page.query.replace('= ?', '= ?1')})`,
    bindings: [post],
  };
}
