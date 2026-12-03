// A Worker that runs code it is given at runtime, with the Worker Loader
// binding: in its fetch handler and in a Durable Object. Written as for
// Cloudflare, plus what the node's loader helper adds (functions passed to
// the loaded code, and a loaded Worker written out while it waits).

type Snapshot = { helper: Uint8Array<ArrayBuffer>; waiting: unknown[] };
type Loaded = {
  getEntrypoint(
    name?: string,
  ): Record<string, (...args: unknown[]) => Promise<unknown>>;
  snapshot(): Promise<Snapshot>;
};
type Loader = {
  hostCalls?: true;
  load(code: {
    mainModule: string;
    modules: Record<string, string>;
    globalOutbound: null;
    env?: Record<string, unknown>;
  }): Loaded;
  restore(
    snapshot: Snapshot,
    env: Record<string, unknown>,
  ): Promise<{ resume(): Promise<unknown> }>;
};
type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};
type Sql = {
  exec(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): Record<string, unknown>[] };
};
type Env = { LOADER: Loader; RUNNER: Namespace; API_TOKEN?: string };
type Run = { code: string; input?: unknown; tools?: Record<string, unknown> };

const INSTANCE = crypto.randomUUID().slice(0, 8);

/** Loads `run.code` and calls its default export's `run(input)`, with two functions of this Worker's to call. */
async function runLoaded(env: Env, run: Run): Promise<Response> {
  const asked: string[] = [];
  try {
    const worker = env.LOADER.load({
      mainModule: 'main.js',
      modules: { 'main.js': run.code },
      globalOutbound: null,
      env: {
        region: 'eu',
        // The loaded code waits on these; they run here, in the Worker.
        lookup: async (key: string) => {
          asked.push(key);
          return run.tools?.[key] ?? null;
        },
        shout: (text: string) => text.toUpperCase(),
      },
    });
    const result = await worker.getEntrypoint().run?.(run.input);
    const typed = result as
      { when?: unknown; bytes?: unknown; index?: unknown } | undefined;
    return Response.json({
      result:
        typed?.index instanceof Map
          ? { ...typed, index: [...typed.index] }
          : result,
      // What crossed back kept its type.
      types: {
        date: typed?.when instanceof Date,
        bytes: typed?.bytes instanceof Uint8Array,
        map: typed?.index instanceof Map,
      },
      asked,
      hostCalls: env.LOADER.hostCalls === true,
      instance: INSTANCE,
    });
  } catch (error) {
    return Response.json(
      {
        error: {
          name: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        },
        asked,
        instance: INSTANCE,
      },
      { status: 422 },
    );
  }
}

/** A Durable Object that runs loaded code whose every step is recorded, and can go on with it after a move. */
export class Runner {
  private readonly sql: Sql;
  private readonly order: string[] = [];
  constructor(
    private readonly state: {
      storage: { sql: Sql };
      blockConcurrencyWhile<T>(closure: () => Promise<T>): Promise<T>;
    },
    private readonly env: Env,
  ) {
    this.sql = state.storage.sql;
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS progress (n INTEGER PRIMARY KEY AUTOINCREMENT, step INTEGER NOT NULL, instance TEXT NOT NULL)',
    );
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS waiting (id INTEGER PRIMARY KEY CHECK (id = 1), helper BLOB NOT NULL, calls TEXT NOT NULL)',
    );
  }

  /** What the loaded code calls for each step: the object writes the code out as it waits, records the step, then answers. */
  private steps(loaded: () => Loaded | undefined, hangAt: number) {
    return {
      step: async (step: number) => {
        const worker = loaded();
        if (worker !== undefined) {
          const snapshot = await worker.snapshot();
          this.sql.exec(
            'INSERT OR REPLACE INTO waiting (id, helper, calls) VALUES (1, ?, ?)',
            snapshot.helper,
            JSON.stringify(snapshot.waiting),
          );
        }
        this.sql.exec(
          'INSERT INTO progress (step, instance) VALUES (?, ?)',
          step,
          INSTANCE,
        );
        // The drill's node is killed while the code waits here.
        if (step === hangAt)
          await new Promise((resolve) => setTimeout(resolve, 600_000));
        return `v${step}`;
      },
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/run')
      return runLoaded(this.env, (await request.json()) as Run);
    if (url.pathname === '/blocked') {
      // The loaded code calls back into this object while the object lets
      // nothing else in.
      const run = (await request.json()) as Run;
      return this.state.blockConcurrencyWhile(async () => {
        this.order.push('blocked: start');
        await new Promise((resolve) => setTimeout(resolve, 400));
        const response = await runLoaded(this.env, run);
        this.order.push('blocked: end');
        return response;
      });
    }
    if (url.pathname === '/mark') {
      this.order.push('mark');
      return Response.json({ order: this.order });
    }
    if (url.pathname === '/progress')
      return Response.json({
        progress: this.sql
          .exec('SELECT step, instance FROM progress ORDER BY n')
          .toArray(),
        waiting:
          this.sql
            .exec('SELECT length(helper) AS bytes FROM waiting')
            .toArray()[0]?.bytes ?? null,
        instance: INSTANCE,
      });
    if (url.pathname === '/start') {
      const { code, steps, hangAt } = (await request.json()) as {
        code: string;
        steps: number;
        hangAt: number;
      };
      let worker: Loaded | undefined;
      worker = this.env.LOADER.load({
        mainModule: 'main.js',
        modules: { 'main.js': code },
        globalOutbound: null,
        env: this.steps(() => worker, hangAt),
      });
      const result = await worker.getEntrypoint().run?.(steps);
      this.sql.exec('DELETE FROM waiting');
      return Response.json({ result, instance: INSTANCE });
    }
    if (url.pathname === '/resume') {
      const [row] = this.sql
        .exec('SELECT helper, calls FROM waiting')
        .toArray();
      if (row === undefined)
        return Response.json({ error: 'nothing is waiting' }, { status: 409 });
      const helper = new Uint8Array(row.helper as ArrayBuffer);
      const restored = await this.env.LOADER.restore(
        { helper, waiting: JSON.parse(row.calls as string) as unknown[] },
        this.steps(() => undefined, -1),
      );
      const result = await restored.resume();
      this.sql.exec('DELETE FROM waiting');
      return Response.json({ result, instance: INSTANCE });
    }
    return new Response('Not found', { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.searchParams.has('object'))
      return env.RUNNER.get(
        env.RUNNER.idFromName(url.searchParams.get('object') ?? ''),
      ).fetch(request);
    if (url.pathname === '/run')
      return runLoaded(env, (await request.json()) as Run);
    return new Response('Not found', { status: 404 });
  },
};
