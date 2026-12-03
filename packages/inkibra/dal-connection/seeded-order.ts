import { sql, type SQL } from 'drizzle-orm';

/** FNV-1a over UTF-16 code units, matching JavaScript's charCodeAt/Math.imul.
 * Hash only rows selected by the caller's WHERE; return no population to JS.
 * The code-point expansion also preserves seeds containing supplementary Unicode.
 */
export function seededOrderSql(
  dialect: 'postgres' | 'sqlite',
  seed: string,
  id: SQL,
): SQL {
  const characterCode = dialect === 'postgres' ? sql`ascii` : sql`unicode`;
  return sql`(
    WITH RECURSIVE seed_input AS (
      SELECT ${seed} || ':' || ${id} AS text
    ), characters(position, code) AS (
      SELECT 1, ${characterCode}(substr(text, 1, 1)) FROM seed_input
      UNION ALL
      SELECT position + 1, ${characterCode}(substr(text, position + 1, 1))
      FROM characters, seed_input WHERE position < length(text)
    ), code_units AS (
      SELECT position * 2 AS position,
        CASE WHEN code > 65535 THEN 55296 + (code - 65536) / 1024 ELSE code END AS unit
      FROM characters
      UNION ALL
      SELECT position * 2 + 1, 56320 + (code - 65536) % 1024
      FROM characters WHERE code > 65535
    ), ordered_units AS MATERIALIZED (
      SELECT ROW_NUMBER() OVER (ORDER BY position) AS position, unit FROM code_units
    ), hashes(position, value) AS (
      SELECT 0, CAST(2166136261 AS BIGINT)
      UNION ALL
      SELECT hashes.position + 1,
        (((hashes.value | unit) - (hashes.value & unit)) * 16777619) % 4294967296
      FROM hashes JOIN ordered_units ON ordered_units.position = hashes.position + 1
    )
    SELECT value FROM hashes ORDER BY position DESC LIMIT 1
  )`;
}
