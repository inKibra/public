// Cloudflare's Images binding (`env.IMAGES`), carried out by the node's
// image helper (../images/helper.ts): `info`, and `input().transform()
// .draw().output()`. The binding collects what a chain asks for and sends
// it, with the images, when `output()` is called; the helper does the work
// in its own process, on the node the code runs on.
//
// What the helper does not carry out (../images/engine.ts lists it) is
// refused there, as an `ImagesError`. `text()` and hosted images are
// refused here.

import type { Info, Plan, Refusal, RunRequest, Step } from '../images/plan';
import { bodyBytes } from './r2';

type Fetcher = {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};
type Source = ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer | Blob;

/** As Cloudflare's `ImagesError`: a `code` beside the message. */
export class ImagesError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'ImagesError';
  }
}

const bytesOf = async (
  source: Source,
  encoding?: string,
): Promise<Uint8Array<ArrayBuffer>> => {
  const bytes = await bodyBytes(source);
  return encoding === 'base64'
    ? Uint8Array.from(atob(new TextDecoder().decode(bytes).trim()), (c) =>
        c.charCodeAt(0),
      )
    : new Uint8Array(bytes);
};

async function answer(response: Response): Promise<Response> {
  if (response.ok) return response;
  const refusal = (await response.json().catch(() => null)) as Refusal | null;
  throw new ImagesError(
    refusal?.code ?? response.status,
    refusal?.message ?? `the node's image helper answered ${response.status}`,
  );
}

/** One image of a chain: its bytes (read when the chain is sent) and what is done to them. */
type Chain = {
  source: { bytes: Source; encoding?: string };
  steps: (
    | { transform: Record<string, unknown> }
    | { draw: { image: Chain; options?: Record<string, unknown> } }
  )[];
};

class Transformer {
  constructor(
    private readonly service: Fetcher,
    readonly chain: Chain,
  ) {}

  transform(transform: Record<string, unknown>): Transformer {
    return new Transformer(this.service, {
      ...this.chain,
      steps: [...this.chain.steps, { transform }],
    });
  }

  draw(
    image: Source | Transformer,
    options?: Record<string, unknown>,
  ): Transformer {
    const drawn: Chain =
      image instanceof Transformer
        ? image.chain
        : { source: { bytes: image }, steps: [] };
    return new Transformer(this.service, {
      ...this.chain,
      steps: [
        ...this.chain.steps,
        {
          draw: { image: drawn, ...(options === undefined ? {} : { options }) },
        },
      ],
    });
  }

  async output(options: Record<string, unknown>) {
    // The chain's images, in the order the plan names them.
    const images: Uint8Array<ArrayBuffer>[] = [];
    const plan = async (chain: Chain): Promise<Plan> => {
      const input =
        images.push(await bytesOf(chain.source.bytes, chain.source.encoding)) -
        1;
      const steps: Step[] = [];
      for (const step of chain.steps)
        steps.push(
          'transform' in step
            ? step
            : {
                draw: {
                  image: await plan(step.draw.image),
                  ...(step.draw.options === undefined
                    ? {}
                    : { options: step.draw.options }),
                },
              },
        );
      return { input, steps };
    };
    const request: RunRequest = {
      plan: await plan(this.chain),
      output: options,
    };
    const form = new FormData();
    form.set('request', JSON.stringify(request));
    for (const [n, bytes] of images.entries())
      form.set(`image${n}`, new Blob([bytes]), `image${n}`);
    const response = await answer(
      await this.service.fetch('https://images.internal/run', {
        method: 'POST',
        body: form,
      }),
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    const contentType =
      response.headers.get('content-type') ?? 'application/octet-stream';
    return {
      contentType: () => contentType,
      response: (init?: { headers?: HeadersInit }) => {
        const headers = new Headers(init?.headers);
        headers.set('content-type', contentType);
        return new Response(bytes, { headers });
      },
      image: (as?: { encoding?: 'base64' }) =>
        new Response(
          as?.encoding === 'base64'
            ? Buffer.from(bytes).toString('base64')
            : bytes,
        ).body as ReadableStream<Uint8Array>,
    };
  }
}

/** `env.IMAGES`, over requests to the node's image helper. */
export function imagesBinding(service: Fetcher) {
  return {
    async info(
      stream: Source,
      options?: { encoding?: 'base64' },
    ): Promise<Info> {
      const response = await answer(
        await service.fetch('https://images.internal/info', {
          method: 'POST',
          body: await bytesOf(stream, options?.encoding),
        }),
      );
      return (await response.json()) as Info;
    },
    input(stream: Source, options?: { encoding?: 'base64' }): Transformer {
      return new Transformer(service, {
        source: {
          bytes: stream,
          ...(options?.encoding === undefined
            ? {}
            : { encoding: options.encoding }),
        },
        steps: [],
      });
    },
    text(): never {
      throw new ImagesError(9400, 'text() is not supported on a fleet');
    },
    get hosted(): never {
      throw new ImagesError(9400, 'hosted images are not available on a fleet');
    },
  };
}
