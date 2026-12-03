// TypeSafe's System One API (`POST https://api.typesafe.ai/v1/systemone`)
// for its decision model Jev, on a fleet's own TypeSafe key: Workers AI's
// `typesafe/jev` input (`state`, `questions`, `images`), answered as
// Workers AI answers it, `{ state: 'Completed', result: { model, answers,
// usage } }` (drills/fixtures/ai/cloudflare.json, `jevBare`).
//
// TypeSafe's own envelope is taken as `{ model, answers, usage }`, the
// System One result Workers AI wraps; it is unverified against TypeSafe
// itself until the fleet has a key (docs/environments.md, "AI").

import { AI_ERROR } from '../errors';
import type { AiProvider, ProviderConfig, ProviderContext } from '../types';

type Config = Extract<ProviderConfig, { kind: 'typesafe' }>;

export function typesafeProvider(
  config: Config,
  context: ProviderContext,
): AiProvider {
  const base = (config.baseUrl ?? 'https://api.typesafe.ai').replace(
    /\/+$/,
    '',
  );
  return {
    async run(model, _task, inputs, options) {
      if (inputs.state === undefined || inputs.questions === undefined)
        throw AI_ERROR.schema(
          "required properties at '/' are 'state,questions'",
        );
      const response = await context.fetch(`${base}/v1/systemone`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${context.secret(config.key)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          ...inputs,
          model: model
            .replace(/^typesafe\//, '')
            .replace(/^jev$/, 'jev-latest'),
        }),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!response.ok)
        throw AI_ERROR.upstream(
          'TypeSafe',
          response.status,
          await response.text(),
        );
      const answer = (await response.json()) as Record<string, unknown>;
      // (Already Workers AI's envelope: passed as it is.)
      if (answer.state !== undefined && answer.result !== undefined)
        return Response.json(answer);
      return Response.json({ state: 'Completed', result: answer });
    },
  };
}
