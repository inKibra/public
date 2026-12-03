// The vector drill's Worker (drills/vectors.ts), written as a Worker is: two
// Durable Object classes over `ctx.storage.sql`. `library` asks for
// sqlite-vec; `plain` does not, and is refused a vec0 table.
// `--define __STORAGE__='"v2"'` builds the release for that storage version.
import { namespace } from '../../../cell/index';
import { worker } from '../../../cloudflare/worker';
import { type Exec, knn, seed } from './queries';
import { libraryV1, libraryV2 } from './storage';

declare const __STORAGE__: 'v1' | 'v2';

type SqlState = {
  storage: {
    sql: {
      exec(
        query: string,
        ...bindings: unknown[]
      ): { toArray(): Record<string, unknown>[] };
    };
  };
};

const execOf =
  (state: SqlState): Exec =>
  (sql, ...bindings) =>
    state.storage.sql.exec(sql, ...bindings).toArray();

export class Library {
  constructor(private readonly state: SqlState) {}
  async fetch(request: Request): Promise<Response> {
    const exec = execOf(this.state);
    const path = new URL(request.url).pathname;
    if (path === '/seed') {
      const from = Number(new URL(request.url).searchParams.get('from') ?? 1);
      const count = Number(
        new URL(request.url).searchParams.get('count') ?? 60,
      );
      seed(exec, from, count);
      return Response.json({ seeded: count });
    }
    if (path === '/knn')
      return Response.json({
        version: __STORAGE__,
        answers: knn(exec, __STORAGE__),
      });
    return new Response('not found', { status: 404 });
  }
}

export class Plain {
  constructor(private readonly state: SqlState) {}
  async fetch(): Promise<Response> {
    const exec = execOf(this.state);
    const attempt = (sql: string) => {
      try {
        exec(sql);
        return 'allowed';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    return Response.json({
      vec0: attempt('CREATE VIRTUAL TABLE v USING vec0(embedding float[4])'),
      fts5: attempt('CREATE VIRTUAL TABLE f USING fts5(body)'),
    });
  }
}

const objects = namespace('objects', {
  outbound: 'none',
  callers: ['ingress', 'app'],
  limits: { inFlight: 32 },
});

worker(
  {},
  {
    durableObjects: {
      library: {
        class: Library,
        options: {
          namespace: objects,
          storage: __STORAGE__ === 'v1' ? libraryV1 : libraryV2,
          sqliteVec: true,
        },
      },
      plain: { class: Plain, options: { namespace: objects } },
    },
  },
);
