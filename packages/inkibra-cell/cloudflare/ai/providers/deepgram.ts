// Deepgram's own API as a Workers AI provider: the models Workers AI hosts
// from Deepgram (Nova-3, Aura-2) on a fleet's Deepgram account, with
// Workers AI's inputs and answers.
//
// - Automatic Speech Recognition: `POST /v1/listen?model=…` with the audio
//   (`{ audio: { body, contentType } }`, Workers AI's Nova-3 input), its
//   JSON as the answer; with `websocket`, `wss://…/v1/listen` with the
//   inputs as its query: the same stream protocol Workers AI relays.
// - Text-to-Speech: `POST /v1/speak?model=aura-2-<speaker>-en` with
//   `{ text }`, Aura-2's input (`text`, `speaker`, `encoding`), the audio
//   as the answer.
//
// A catalog row names Deepgram's model (`nova-3`, `aura-2-en`).

import { AI_ERROR, InferenceUpstreamError } from '../errors';
import type { AiProvider, ProviderConfig, ProviderContext } from '../types';

type Config = Extract<ProviderConfig, { kind: 'deepgram' }>;

export function deepgramProvider(
  config: Config,
  context: ProviderContext,
): AiProvider {
  const base = (config.baseUrl ?? 'https://api.deepgram.com').replace(
    /\/+$/,
    '',
  );
  const auth = () => ({ authorization: `Token ${context.secret(config.key)}` });
  const failed = async (response: Response) => {
    if (!response.ok)
      throw AI_ERROR.upstream(
        'Deepgram',
        response.status,
        await response.text(),
      );
    return response;
  };
  return {
    async run(model, task, inputs, options) {
      const name = model
        .replace(/^@cf\/deepgram\//, '')
        .replace(/^deepgram\//, '');
      if (task === 'Automatic Speech Recognition') {
        const url = new URL(`${base}/v1/listen`);
        url.searchParams.set('model', name);
        if (options.websocket === true) {
          for (const [key, value] of Object.entries(inputs))
            url.searchParams.set(key, String(value));
          return await context.fetch(url, {
            headers: { ...auth(), upgrade: 'websocket' },
          });
        }
        const audio = inputs.audio as
          { body?: BodyInit; contentType?: string } | undefined;
        if (audio?.body === undefined)
          throw AI_ERROR.invalidInput('missing field `audio`');
        for (const [key, value] of Object.entries(inputs))
          if (key !== 'audio') url.searchParams.set(key, String(value));
        return await failed(
          await context.fetch(url, {
            method: 'POST',
            headers: {
              ...auth(),
              'content-type': audio.contentType ?? 'application/octet-stream',
            },
            body: audio.body,
            ...(audio.body instanceof ReadableStream ? { duplex: 'half' } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          } as RequestInit),
        );
      }
      if (task === 'Text-to-Speech') {
        if (typeof inputs.text !== 'string')
          throw AI_ERROR.invalidInput('missing field `text`');
        const speaker =
          typeof inputs.speaker === 'string' ? inputs.speaker : 'luna';
        const [family, language] = name.startsWith('aura-2-')
          ? ['aura-2', name.slice('aura-2-'.length)]
          : [name, 'en'];
        const url = new URL(`${base}/v1/speak`);
        url.searchParams.set('model', `${family}-${speaker}-${language}`);
        if (typeof inputs.encoding === 'string')
          url.searchParams.set('encoding', inputs.encoding);
        if (typeof inputs.sample_rate === 'number')
          url.searchParams.set('sample_rate', String(inputs.sample_rate));
        const response = await failed(
          await context.fetch(url, {
            method: 'POST',
            headers: { ...auth(), 'content-type': 'application/json' },
            body: JSON.stringify({ text: inputs.text }),
            ...(options.signal ? { signal: options.signal } : {}),
          }),
        );
        return new Response(response.body, {
          headers: {
            'content-type':
              response.headers.get('content-type') ?? 'audio/mpeg',
          },
        });
      }
      throw new InferenceUpstreamError(`5007: No such model ${model} or task`);
    },
  };
}
