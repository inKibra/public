// Local text embeddings: static embedding models compiled into the node's
// embeddings helper (`cell-embedd`, ../../../embed), answered in Workers
// AI's text-embedding shape (docs/embeddings.md). No GPU, no network and
// no credential: a text is embedded in about a microsecond on the node.
//
// - Ids are Cell's own, `@inkibra/encoders/<model>` (`ENCODERS_PREFIX`),
//   each one model at one width and quantization. A different model's
//   vectors are not comparable, so no Workers AI id is ever served here
//   (capabilities/spec.ts refuses such a row).
// - Input is Workers AI's (`@cf/baai/bge-*`): `{ text: string | string[],
//   pooling? }` or `{ requests: [{ text, pooling? }, …] }`, checked as
//   Workers AI's schema checks it (../embedding-input.ts). `pooling` may
//   only be `mean`: a static model has no `[CLS]` token.
// - The answer is `{ shape: [n, dimensions], data: number[][], pooling:
//   'mean' }`, every vector unit length.
// - `models()` lists what the helper has compiled in, as Text Embeddings.
//
// The helper is the node's (`CELL_EMBED_BIN`, which the node gives its
// capabilities helper); it is started with the first embedding and kept.

import { embeddingTexts } from '../embedding-input';
import { AI_ERROR } from '../errors';
import type { AiProvider, ProviderConfig, ProviderContext } from '../types';

type Config = Extract<ProviderConfig, { kind: 'encoders' }>;

/** Every local embedding model's id begins with this. */
export const ENCODERS_PREFIX = '@inkibra/encoders/';

/** One compiled-in model, as the helper lists it. */
export type EncoderModel = {
  /** The id's last part: the model and its width. */
  name: string;
  dimensions: number;
  /** The Hugging Face repository the weights came from, and its revision. */
  source: string;
  revision: string;
  license: string | null;
  multilingual: boolean;
  quantization: string;
};

/** What embeds: the node's helper, or a stand-in in a test. */
export type Embedder = {
  models(): Promise<EncoderModel[]>;
  /** Workers AI's answer for these texts, as JSON text. */
  embed(
    model: string,
    text: readonly string[],
    signal?: AbortSignal,
  ): Promise<string>;
};

type Waiting = {
  resolve(body: string): void;
  reject(error: Error): void;
};

/** How long one request to the helper may take: it embeds in microseconds, so this only ends a hang. */
const HELPER_TIMEOUT_MS = 10_000;

/** The node's embeddings helper, one process, started when first asked and again if it left. */
export function helperEmbedder(
  binary: () => string | undefined = () => process.env.CELL_EMBED_BIN,
): Embedder {
  let helper:
    | {
        stdin: { write(text: string): unknown; flush(): unknown };
        kill(): void;
      }
    | undefined;
  let next = 0;
  const waiting = new Map<number, Waiting>();
  /** The helper is no longer usable: everyone waiting is told, and the next request starts another. */
  const gone = (why: string) => {
    const left = helper;
    helper = undefined;
    try {
      left?.kill();
    } catch {
      // (Already gone.)
    }
    for (const { reject } of waiting.values())
      reject(new Error(`AI: the node's embeddings helper ${why}`));
    waiting.clear();
  };
  const start = () => {
    const path = binary();
    if (path === undefined || path === '')
      throw new Error(
        'AI: this node has no embeddings helper (CELL_EMBED_BIN)',
      );
    const child = Bun.spawn([path], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    });
    // (It leaves with this process: its stdin closes.)
    child.unref();
    const started = { stdin: child.stdin, kill: () => child.kill() };
    void (async () => {
      const decoder = new TextDecoder();
      let rest = '';
      const line = (text: string) => {
        const id = text.indexOf(' ');
        const status = text.indexOf(' ', id + 1);
        const number = id === -1 ? Number.NaN : Number(text.slice(0, id));
        const word = status === -1 ? '' : text.slice(id + 1, status);
        // A line that is not an answer: nothing after it can be trusted to
        // belong to the request that waits for it.
        if (!Number.isInteger(number) || (word !== 'ok' && word !== 'err'))
          throw new Error('answered a line that is not an answer');
        const asked = waiting.get(number);
        if (asked === undefined) return;
        waiting.delete(number);
        const body = text.slice(status + 1);
        if (word === 'ok') asked.resolve(body);
        else asked.reject(new Error(body));
      };
      let why = 'left';
      try {
        for await (const chunk of child.stdout) {
          rest += decoder.decode(chunk, { stream: true });
          for (;;) {
            const end = rest.indexOf('\n');
            if (end === -1) break;
            line(rest.slice(0, end));
            rest = rest.slice(end + 1);
          }
        }
      } catch (error) {
        why = error instanceof Error ? error.message : String(error);
      } finally {
        if (helper === started) gone(why);
      }
    })();
    helper = started;
    return started;
  };
  const ask = (
    verb: string,
    body = '',
    signal?: AbortSignal,
  ): Promise<string> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(signal.reason);
        return;
      }
      let id: number | undefined;
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        if (id !== undefined) waiting.delete(id);
      };
      const aborted = () => {
        settle();
        reject(signal?.reason);
      };
      // An answer that never comes means the helper is stuck: it is replaced.
      const timer = setTimeout(() => {
        settle();
        reject(new Error("AI: the node's embeddings helper did not answer"));
        gone('did not answer');
      }, HELPER_TIMEOUT_MS);
      signal?.addEventListener('abort', aborted, { once: true });
      try {
        const { stdin } = helper ?? start();
        id = next++;
        waiting.set(id, {
          resolve: (answer) => {
            settle();
            resolve(answer);
          },
          reject: (error) => {
            settle();
            reject(error);
          },
        });
        stdin.write(`${id} ${verb}${body === '' ? '' : ` ${body}`}\n`);
        stdin.flush();
      } catch (error) {
        settle();
        reject(error instanceof Error ? error : new Error(String(error)));
        // A pipe that cannot be written is a helper that has gone.
        if (helper !== undefined) gone('could not be written to');
      }
    });
  let listed: Promise<EncoderModel[]> | undefined;
  return {
    models: () =>
      (listed ??= ask('models').then(
        (body) => JSON.parse(body) as EncoderModel[],
        (error: unknown) => {
          listed = undefined;
          throw error;
        },
      )),
    // (A line is one request: a text's own line breaks are JSON's `\n`.)
    embed: (model, text, signal) =>
      ask('embed', JSON.stringify({ model, text }), signal),
  };
}

export function encodersProvider(
  _config: Config,
  _context: ProviderContext,
  embedder: Embedder = helperEmbedder(),
): AiProvider {
  const named = async (model: string): Promise<EncoderModel> => {
    const name = model.startsWith(ENCODERS_PREFIX)
      ? model.slice(ENCODERS_PREFIX.length)
      : model;
    const found = (await embedder.models()).find((row) => row.name === name);
    if (found === undefined) throw AI_ERROR.noSuchModel(model);
    return found;
  };
  return {
    async run(model, task, inputs, options) {
      if (task !== undefined && task !== 'Text Embeddings')
        throw AI_ERROR.noSuchModel(model);
      if (options.websocket === true)
        throw AI_ERROR.schema(`${model} has no WebSocket`);
      const { name } = await named(model);
      options.signal?.throwIfAborted();
      const body = await embedder.embed(
        name,
        embeddingTexts(inputs),
        options.signal,
      );
      return new Response(body, {
        headers: { 'content-type': 'application/json' },
      });
    },

    /** The compiled-in models, as rows the catalog lists (it filters and pages them). */
    async catalog() {
      return (await embedder.models()).map((row) => ({
        name: `${ENCODERS_PREFIX}${row.name}`,
        task: 'Text Embeddings' as const,
        description: `Static embedding model ${row.source}, ${row.dimensions} dimensions (${row.quantization}), embedded on the node; ${row.multilingual ? 'multilingual' : 'English'}. Its vectors compare only with this id's.`,
        properties: [
          { property_id: 'dimensions', value: String(row.dimensions) },
          { property_id: 'source', value: row.source },
          { property_id: 'revision', value: row.revision },
          { property_id: 'quantization', value: row.quantization },
          ...(row.license === null
            ? []
            : [{ property_id: 'license', value: row.license }]),
        ],
      }));
    },
  };
}
