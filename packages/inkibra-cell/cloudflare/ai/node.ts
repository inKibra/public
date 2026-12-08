// `env.AI` in an app: every call goes to the node's AI (capabilities/
// helper.ts), which runs the fleet's catalog with the credentials the node
// holds (docs/environments.md, "AI"). The app holds no provider and no
// credential; the binding is only the way to the node, as Images' is.
//
// A `websocket` run (Nova-3's live transcription) is a WebSocket to the
// node, which holds the provider's own socket and relays between them.

import type { Connect } from '../outbound-websocket';
import { upgradeFetch } from '../outbound-websocket';
import type { AiBackend } from './catalog';
import type {
  AiModelsSearchObject,
  AiModelsSearchParams,
  ConversionResponse,
  MarkdownDocument,
  WebSearchRequest,
} from './types';
import {
  encodeInputs,
  failed,
  isFailure,
  type RunCall,
  runParameter,
} from './wire';

/** How the app reaches the node's AI: a request, and a connection for a WebSocket run. */
export type NodeAi = {
  fetch(request: Request): Promise<Response>;
  connect: Connect;
};

/** Where the node's AI answers (the node routes by service; the host only names it). */
const ORIGIN = 'http://ai.node';

export function nodeAiBackend(node: NodeAi): AiBackend {
  const call = async (request: Request): Promise<Response> => {
    const response = await node.fetch(request);
    if (isFailure(response)) throw await failed(response);
    return response;
  };
  const json = async <T>(path: string, body: unknown): Promise<T> =>
    (await (
      await call(
        new Request(`${ORIGIN}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
    ).json()) as T;
  return {
    async run(model, inputs, options) {
      const { signal, ...rest } = options;
      signal?.throwIfAborted();
      const sent: RunCall = {
        model,
        inputs: (await encodeInputs(inputs)) as Record<string, unknown>,
        options: rest,
      };
      if (options.websocket === true)
        return await upgradeFetch(
          node.connect,
          new Request(`${ORIGIN}/ai/run?run=${runParameter(sent)}`, {
            headers: { upgrade: 'websocket' },
          }),
        );
      return await call(
        new Request(`${ORIGIN}/ai/run`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(sent),
          ...(signal === undefined ? {} : { signal }),
        }),
      );
    },
    models: (params: AiModelsSearchParams) =>
      json<AiModelsSearchObject[]>('/ai/models', params),
    async toMarkdown(
      files: MarkdownDocument[],
      options: Record<string, unknown>,
    ): Promise<ConversionResponse[]> {
      const form = new FormData();
      form.set('options', JSON.stringify(options));
      files.forEach((file, n) => form.set(`file${n}`, file.blob, file.name));
      return (await (
        await call(
          new Request(`${ORIGIN}/ai/markdown`, { method: 'POST', body: form }),
        )
      ).json()) as ConversionResponse[];
    },
    async supported() {
      return (await (
        await call(new Request(`${ORIGIN}/ai/markdown/supported`))
      ).json()) as { extension: string; mimeType: string }[];
    },
    websearch: (request: WebSearchRequest) =>
      call(
        new Request(`${ORIGIN}/ai/websearch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(request),
        }),
      ),
  };
}
