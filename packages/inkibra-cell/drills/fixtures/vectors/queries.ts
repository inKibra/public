// The vector drill's data and questions (drills/vectors.ts): fixed vectors,
// fixed KNN queries, asked the same way by the Durable Object and by the
// drill of an exported copy, so their answers compare exactly.

/** SQL against a database with sqlite-vec: rows as objects. */
export type Exec = (
  sql: string,
  ...bindings: (string | number)[]
) => Record<string, unknown>[];

const vector = (i: number) =>
  JSON.stringify([Math.sin(i), Math.cos(i), (i % 7) / 7, (i % 5) / 5 - 0.5]);

/** The documents (with a deleted few, so the copy has gaps) and the tags. */
export function seed(exec: Exec, from = 1, count = 60) {
  for (let i = from; i < from + count; i++) {
    exec('INSERT INTO docs (id, title) VALUES (?1, ?2)', i, `doc-${i}`);
    exec(
      'INSERT INTO docs_vec (rowid, embedding, kind, title) VALUES (?1, ?2, ?3, ?4)',
      i,
      vector(i),
      i % 3 === 0 ? 'x' : 'y',
      `doc-${i}`,
    );
  }
  for (let i = from; i < from + count; i++)
    if (i % 11 === 0) exec('DELETE FROM docs_vec WHERE rowid = ?1', i);
  for (let i = from; i < from + Math.ceil(count / 5); i++)
    exec(
      'INSERT INTO tags_vec (tag, embedding) VALUES (?1, ?2)',
      `tag-${i}`,
      vector(i * 13),
    );
}

const QUERIES = [
  [0.1, 0.9, 0.5, 0.2],
  [-0.7, 0.2, 0.0, -0.4],
  [0.5, -0.5, 0.9, 0.3],
].map((q) => JSON.stringify(q));

/** Every question, with its answer: rows, ids and distances exactly as SQLite gave them. */
export function knn(exec: Exec, version: 'v1' | 'v2') {
  const has = (name: string) =>
    exec('SELECT count(*) AS n FROM sqlite_schema WHERE name = ?1', name)[0]
      ?.n === 1;
  const out: Record<string, unknown> = {
    docs: exec('SELECT count(*) AS n FROM docs_vec')[0]?.n,
    tags: exec('SELECT count(*) AS n FROM tags_vec')[0]?.n,
  };
  for (const [i, q] of QUERIES.entries()) {
    out[`docs-${i}`] = exec(
      'SELECT rowid, title, distance FROM docs_vec WHERE embedding MATCH ?1 AND k = 7 ORDER BY distance',
      q,
    );
    out[`docs-x-${i}`] = exec(
      "SELECT rowid, kind, distance FROM docs_vec WHERE embedding MATCH ?1 AND k = 5 AND kind = 'x' ORDER BY distance",
      q,
    );
    out[`tags-${i}`] = exec(
      'SELECT tag, distance FROM tags_vec WHERE embedding MATCH ?1 AND k = 3 ORDER BY distance',
      q,
    );
    if (version === 'v2' && has('recent_vec'))
      out[`recent-${i}`] = exec(
        'SELECT rowid, distance FROM recent_vec WHERE embedding MATCH ?1 AND k = 4 ORDER BY distance',
        q,
      );
  }
  return out;
}

/** The answers both versions give (v2 adds `recent-*`). */
export const shared = (answers: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(answers).filter(([key]) => !key.startsWith('recent-')),
  );
