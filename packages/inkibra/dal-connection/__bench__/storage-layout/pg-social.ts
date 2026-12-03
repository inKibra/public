/**
 * PostgreSQL side of the social partition measurements (see social.ts).
 * Local only: BENCH_PG_URL points at a throwaway local container.
 */
import { SQL } from 'bun';

const url =
  process.env.BENCH_PG_URL ?? 'postgres://postgres:bench@127.0.0.1:55432/bench';
const size = Number(process.argv[2] ?? '100000');
const sql = new SQL(url, { max: 1 });
const posts = Math.max(50, Math.round(size / 100));
const hot = Math.round(size * 0.2);
const unrelated = Math.round(size * 0.2);
const perPost = Math.floor((size - posts - hot - unrelated) / (posts - 1));
const key = `CASE WHEN type = 'POST' THEN id WHEN type IN ('COMMENT','REACTION') THEN data ->> 'postId' WHEN type = 'REPOST' THEN data ->> 'originalPostId' END`;
const members = `'POST','COMMENT','REACTION','REPOST'`;
const activityType = `CASE WHEN x % 20 < 16 THEN 'REACTION' WHEN x % 20 < 19 THEN 'COMMENT' ELSE 'REPOST' END`;
const activityData = (post: string) =>
  `CASE WHEN x % 20 = 19 THEN jsonb_build_object('originalPostId', ${post}) ELSE jsonb_build_object('postId', ${post}, 'text', 'hello') END`;

await sql.unsafe('DROP TABLE IF EXISTS social_pg');
await sql.unsafe(`CREATE TABLE social_pg (id text PRIMARY KEY, type text NOT NULL, version integer NOT NULL DEFAULT 1,
  created timestamptz NOT NULL, modified timestamptz NOT NULL, deleted timestamptz, data jsonb NOT NULL)`);
const insert = (
  count: number,
  id: string,
  type: string,
  created: string,
  data: string,
) =>
  sql.unsafe(`INSERT INTO social_pg (id, type, created, modified, data)
    SELECT ${id}, ${type}, ${created}, ${created}, ${data} FROM generate_series(0, ${count - 1}) AS x`);
const at = (seconds: string) =>
  `timestamptz '2026-01-01' + (${seconds}) * interval '1 second'`;
await insert(
  posts,
  `'post-' || x`,
  `'POST'`,
  at('x'),
  `jsonb_build_object('text', 'a post')`,
);
await insert(
  hot,
  `'hot-' || x`,
  activityType,
  at('100000 + x'),
  activityData(`'post-0'`),
);
await insert(
  (posts - 1) * perPost,
  `'act-' || x`,
  activityType,
  at('100000 + x'),
  activityData(`'post-' || (1 + x % ${posts - 1})`),
);
await insert(
  unrelated,
  `'event-' || x`,
  `'FEED_EVENT'`,
  at('x'),
  `jsonb_build_object('kind', 'impression')`,
);
await sql.unsafe(
  'CREATE INDEX social_pg_type_version_created ON social_pg (type, version, created)',
);
await sql.unsafe(
  `CREATE INDEX social_pg_post ON social_pg ((${key}), created, id) WHERE type IN (${members})`,
);
for (const [type, field] of [
  ['COMMENT', 'postId'],
  ['REACTION', 'postId'],
  ['REPOST', 'originalPostId'],
])
  await sql.unsafe(
    `CREATE INDEX social_pg_${type}_post ON social_pg ((data ->> '${field}'), created, id) WHERE type = '${type}'`,
  );
await sql.unsafe('ANALYZE social_pg');

const explain = async (label: string, query: string) => {
  const rows = await sql.unsafe(
    `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF, SUMMARY OFF) ${query}`,
  );
  return {
    label,
    plan: rows.map((row: Record<string, string>) => Object.values(row)[0]),
  };
};
const cursor = async (page: number) =>
  (
    await sql.unsafe(`SELECT created::text AS created, id FROM social_pg WHERE type IN ('COMMENT','REACTION','REPOST') AND (${key}) = 'post-0'
      ORDER BY created DESC, id DESC LIMIT 1 OFFSET ${(page - 1) * 20 - 1}`)
  )[0] as { created: string; id: string };
const f = (extra = '', tail = '') =>
  `SELECT id, type, created FROM social_pg WHERE type IN (${members}) AND (${key}) = 'post-0' AND type != 'POST'${extra} ORDER BY created DESC, id DESC LIMIT 20${tail}`;
const dPart = (type: string, field: string, extra: string, take: number) =>
  `(SELECT id, type, created FROM social_pg WHERE type = '${type}' AND data ->> '${field}' = 'post-0'${extra} ORDER BY created DESC, id DESC LIMIT ${take})`;
const d = (extra = '', take = 20, tail = '') =>
  `SELECT * FROM (${dPart('COMMENT', 'postId', extra, take)} UNION ALL ${dPart('REACTION', 'postId', extra, take)} UNION ALL ${dPart('REPOST', 'originalPostId', extra, take)}) AS merged ORDER BY created DESC, id DESC LIMIT 20${tail}`;
const page100 = await cursor(100);
const keyset = ` AND (created, id) < ('${page100.created}'::timestamptz, '${page100.id}')`;
const results = [
  await explain('F: latest 20 across types', f()),
  await explain('F: page 100 by keyset', f(keyset)),
  await explain('F: page 100 by offset', f('', ' OFFSET 1980')),
  await explain(
    'F: the post + latest 20',
    `SELECT id, type, created FROM social_pg WHERE id = 'post-0' UNION ALL (${f()})`,
  ),
  await explain(
    'F: latest 20 reposts only',
    `SELECT id FROM social_pg WHERE type IN (${members}) AND (${key}) = 'post-0' AND type = 'REPOST' ORDER BY created DESC, id DESC LIMIT 20`,
  ),
  await explain('D: latest 20 across types', d()),
  await explain('D: page 100 by keyset', d(keyset)),
  await explain('D: page 100 by offset', d('', 2000, ' OFFSET 1980')),
  await explain(
    'D: latest 20 reposts only',
    dPart('REPOST', 'originalPostId', '', 20),
  ),
];
console.log(JSON.stringify(results, null, 2));
await sql.end();
