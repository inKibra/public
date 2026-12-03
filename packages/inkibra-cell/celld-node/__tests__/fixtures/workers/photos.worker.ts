// A Worker that uses Cloudflare's Images binding, written as for
// Cloudflare: from its `fetch` handler and from a Durable Object. On a
// fleet `env.IMAGES` is carried out by the node (cloudflare/images.ts).

type Result = {
  response(): Response;
  contentType(): string;
  image(): ReadableStream<Uint8Array>;
};
type Transformer = {
  transform(options: Record<string, unknown>): Transformer;
  draw(
    image: ReadableStream<Uint8Array> | Transformer,
    options?: Record<string, unknown>,
  ): Transformer;
  output(options: Record<string, unknown>): Promise<Result>;
};
type Images = {
  info(stream: ReadableStream<Uint8Array>): Promise<Record<string, unknown>>;
  input(stream: ReadableStream<Uint8Array>): Transformer;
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
type Env = { IMAGES: Images; ALBUM: Namespace };

const stream = (bytes: Uint8Array<ArrayBuffer>) =>
  new Response(bytes).body as ReadableStream<Uint8Array>;

/**
 * What a request asks for: `?format=image/jpeg&quality=90`, a transform as
 * JSON in `?transform=`, and with `?mark=1` the image itself, 32 wide, drawn
 * in its bottom right corner.
 */
async function convert(images: Images, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const bytes = new Uint8Array(await request.arrayBuffer());
  try {
    let chain = images.input(stream(bytes));
    const transform = url.searchParams.get('transform');
    if (transform !== null)
      chain = chain.transform(JSON.parse(transform) as Record<string, unknown>);
    if (url.searchParams.get('mark') === '1')
      chain = chain.draw(images.input(stream(bytes)).transform({ width: 32 }), {
        bottom: 4,
        right: 4,
      });
    const quality = url.searchParams.get('quality');
    const result = await chain.output({
      format: url.searchParams.get('format') ?? 'image/jpeg',
      ...(quality === null ? {} : { quality: Number(quality) }),
    });
    const out = new Uint8Array(
      await new Response(result.image()).arrayBuffer(),
    );
    // What the binding says of its own output.
    const info = await images.info(stream(out));
    return new Response(out, {
      headers: {
        'content-type': result.contentType(),
        'x-image-info': JSON.stringify(info),
      },
    });
  } catch (error) {
    const refused = error as { name?: string; code?: number; message?: string };
    return Response.json(
      { name: refused.name, code: refused.code, message: refused.message },
      { status: 422 },
    );
  }
}

/** A Durable Object that converts with the binding, and counts what it converted. */
export class Album {
  constructor(
    private readonly state: { storage: { sql: Sql } },
    private readonly env: Env,
  ) {
    state.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS converted (n INTEGER PRIMARY KEY AUTOINCREMENT, bytes INTEGER NOT NULL)',
    );
  }

  async fetch(request: Request): Promise<Response> {
    const sql = this.state.storage.sql;
    if (new URL(request.url).pathname === '/count')
      return Response.json({
        converted:
          sql.exec('SELECT count(*) AS n FROM converted').toArray()[0]?.n ?? 0,
      });
    const response = await convert(this.env.IMAGES, request);
    if (response.ok)
      sql.exec(
        'INSERT INTO converted (bytes) VALUES (?)',
        Number(response.headers.get('content-length') ?? 0),
      );
    return response;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.searchParams.get('via') === 'object' || url.pathname === '/count')
      return env.ALBUM.get(env.ALBUM.idFromName('album')).fetch(request);
    return convert(env.IMAGES, request);
  },
};
