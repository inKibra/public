// A Worker with Cron Triggers, written as for Cloudflare: `scheduled()`
// records each occurrence in a Durable Object, which the drill reads back.

type Sql = {
  exec(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): Record<string, unknown>[] };
};
type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};
type Env = { LOG: Namespace };
type Controller = { scheduledTime: number; cron: string; noRetry(): void };

const INSTANCE = crypto.randomUUID().slice(0, 8);
const log = (env: Env, path: string, body?: unknown) =>
  env.LOG.get(env.LOG.idFromName('log')).fetch(
    new Request(
      `http://log${path}`,
      body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) },
    ),
  );

/** What ran, and which occurrences are to fail on their first attempt. */
export class Log {
  private readonly sql: Sql;
  constructor(state: { storage: { sql: Sql } }) {
    this.sql = state.storage.sql;
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS ran (n INTEGER PRIMARY KEY AUTOINCREMENT, cron TEXT NOT NULL, scheduled INTEGER NOT NULL, at INTEGER NOT NULL, instance TEXT NOT NULL, part TEXT NOT NULL)',
    );
    this.sql.exec('CREATE TABLE IF NOT EXISTS failing (cron TEXT PRIMARY KEY)');
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/ran') {
      const entry = (await request.json()) as {
        cron: string;
        scheduled: number;
        instance: string;
        part: string;
      };
      this.sql.exec(
        'INSERT INTO ran (cron, scheduled, at, instance, part) VALUES (?, ?, ?, ?, ?)',
        entry.cron,
        entry.scheduled,
        Date.now(),
        entry.instance,
        entry.part,
      );
      // The first attempt of an occurrence of a failing expression fails.
      const attempts = this.sql
        .exec(
          "SELECT count(*) AS n FROM ran WHERE cron = ? AND scheduled = ? AND part = 'handler'",
          entry.cron,
          entry.scheduled,
        )
        .toArray()[0]?.n;
      const failing =
        this.sql
          .exec('SELECT 1 FROM failing WHERE cron = ?', entry.cron)
          .toArray().length > 0;
      return Response.json({
        fail: entry.part === 'handler' && failing && attempts === 1,
      });
    }
    if (url.pathname === '/fail') {
      this.sql.exec(
        'INSERT OR IGNORE INTO failing (cron) VALUES (?)',
        ((await request.json()) as { cron: string }).cron,
      );
      return Response.json({});
    }
    return Response.json({
      ran: this.sql
        .exec('SELECT cron, scheduled, at, instance, part FROM ran ORDER BY n')
        .toArray(),
    });
  }
}

export default {
  async scheduled(
    controller: Controller,
    env: Env,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<void> {
    const entry = {
      cron: controller.cron,
      scheduled: controller.scheduledTime,
      instance: INSTANCE,
    };
    const { fail } = (await (
      await log(env, '/ran', { ...entry, part: 'handler' })
    ).json()) as { fail: boolean };
    if (fail) throw new Error('this occurrence fails once');
    // Work the handler leaves behind belongs to the occurrence too.
    ctx.waitUntil(
      Bun.sleep(200).then(() =>
        log(env, '/ran', { ...entry, part: 'waitUntil' }),
      ),
    );
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/fail')
      return log(env, '/fail', await request.json());
    if (url.pathname === '/log') return log(env, '/log');
    return new Response('Not found', { status: 404 });
  },
};
