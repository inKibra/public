// A Worker that keeps notes in D1, written as for Cloudflare: `env.DB` in
// its fetch handler and in a Durable Object. The same file is the `notes`
// deployment (which owns the database) and the `reader` deployment (which
// binds it too).

type Statement = {
  bind(...values: unknown[]): Statement;
  run(): Promise<Result>;
  all(): Promise<Result>;
  first(column?: string): Promise<unknown>;
  raw(): Promise<unknown[]>;
};
type Result = {
  success: boolean;
  results: Record<string, unknown>[];
  meta: Record<string, unknown>;
};
type Database = {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<Result[]>;
  exec(sql: string): Promise<{ count: number }>;
};
type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): {
    fetch(input: string | Request, init?: RequestInit): Promise<Response>;
  };
};
type Env = { DB: Database; AUDITOR?: Namespace };

const failed = (error: unknown) =>
  Response.json(
    {
      error: error instanceof Error ? error.message : String(error),
      cause:
        error instanceof Error && error.cause instanceof Error
          ? error.cause.message
          : null,
    },
    { status: 400 },
  );

/** A Durable Object that reads the same database: how many notes each author has, kept in its own storage too. */
export class Auditor {
  constructor(
    private readonly state: {
      storage: {
        sql: {
          exec(
            query: string,
            ...bindings: unknown[]
          ): { toArray(): Record<string, unknown>[] };
        };
      };
    },
    private readonly env: Env,
  ) {
    state.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS audits (at INTEGER PRIMARY KEY, notes INTEGER NOT NULL)',
    );
  }
  async fetch(): Promise<Response> {
    const counts = await this.env.DB.prepare(
      'SELECT author, count(*) AS notes FROM notes GROUP BY author ORDER BY author',
    ).all();
    this.state.storage.sql.exec(
      'INSERT OR REPLACE INTO audits (at, notes) VALUES (?, ?)',
      Date.now(),
      counts.results.reduce((n, row) => n + Number(row.notes), 0),
    );
    return Response.json({
      counts: counts.results,
      audits: this.state.storage.sql
        .exec('SELECT count(*) AS n FROM audits')
        .toArray()[0]?.n,
    });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/notes' && request.method === 'POST') {
        const note: {
          author: string;
          text: string;
          attachment?: number[];
          tags?: string[];
        } = await request.json();
        const inserted = await env.DB.prepare(
          'INSERT INTO notes (author, text, attachment) VALUES (?1, ?2, ?3)',
        )
          .bind(
            note.author,
            note.text,
            note.attachment === undefined
              ? null
              : new Uint8Array(note.attachment),
          )
          .run();
        const id = inserted.meta.last_row_id;
        // Its tags, all or none.
        if (note.tags !== undefined && note.tags.length > 0)
          await env.DB.batch(
            note.tags.map((tag) =>
              env.DB.prepare('INSERT INTO tags (note, tag) VALUES (?, ?)').bind(
                id,
                tag,
              ),
            ),
          );
        return Response.json({ id, meta: inserted.meta });
      }
      if (url.pathname === '/notes') {
        const author = url.searchParams.get('author');
        const notes =
          author === null
            ? await env.DB.prepare(
                'SELECT id, author, text, attachment FROM notes ORDER BY id',
              ).all()
            : await env.DB.prepare(
                'SELECT id, author, text, attachment FROM notes WHERE author = ? ORDER BY id',
              )
                .bind(author)
                .all();
        return Response.json({ notes: notes.results, meta: notes.meta });
      }
      if (url.pathname === '/note') {
        const id = Number(url.searchParams.get('id'));
        return Response.json({
          note: await env.DB.prepare(
            'SELECT author, text FROM notes WHERE id = ?',
          )
            .bind(id)
            .first(),
          text: await env.DB.prepare('SELECT text FROM notes WHERE id = ?')
            .bind(id)
            .first('text'),
          tags: (
            await env.DB.prepare(
              'SELECT tag FROM tags WHERE note = ? ORDER BY tag',
            )
              .bind(id)
              .raw()
          ).flat(),
        });
      }
      if (url.pathname === '/delete')
        return Response.json({
          meta: (
            await env.DB.prepare('DELETE FROM notes WHERE id = ?')
              .bind(Number(url.searchParams.get('id')))
              .run()
          ).meta,
        });
      // Two inserts in a batch whose second cannot succeed: neither is kept.
      if (url.pathname === '/bad-batch')
        return Response.json(
          await env.DB.batch([
            env.DB.prepare(
              "INSERT INTO notes (author, text) VALUES ('ghost', 'never kept')",
            ),
            env.DB.prepare('INSERT INTO nowhere VALUES (1)'),
          ]),
        );
      if (url.pathname === '/bad-sql')
        return Response.json(
          await env.DB.prepare('SELECT * FROM nowhere').all(),
        );
      if (url.pathname === '/audit' && env.AUDITOR !== undefined)
        return env.AUDITOR.get(env.AUDITOR.idFromName('auditor')).fetch(
          'https://auditor.internal/',
        );
      return new Response('Not found', { status: 404 });
    } catch (error) {
      return failed(error);
    }
  },
};
