// A stand-in for a chat model provider (OpenAI's chat completions, streamed),
// so GitSpace's agent runs a real turn where the drill has no model key. It
// plays a script: the turn's first call asks for GitSpace's tools (web_search,
// web_fetch, and codemode calling decide and generate_image); the call that
// carries their results answers with them. Every request is kept, so the
// drill reads what GitSpace's tools gave the model.

import type { Server } from 'bun';

export type ModelCall = {
  tools: string[];
  /** The tool results the request carried, by tool call id. */
  results: Record<string, string>;
  /** What the user's side said last: GitSpace may follow a prompt with messages of its own. */
  prompt: string;
};

type ChatMessage = {
  role: string;
  content?: string | { type: string; text?: string }[] | null;
  tool_call_id?: string;
};

const text = (content: ChatMessage['content']): string =>
  typeof content === 'string'
    ? content
    : (content ?? []).map((part) => part.text ?? '').join('');

export function serveModel(options: {
  port: number;
  key: string;
  /** The tool calls of a turn's first answer: name and arguments. */
  script: { id: string; name: string; arguments: unknown }[];
}): { server: Server<undefined>; calls: ModelCall[] } {
  const calls: ModelCall[] = [];
  const server = Bun.serve({
    port: options.port,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url);
      if (request.headers.get('authorization') !== `Bearer ${options.key}`)
        return Response.json(
          {
            error: {
              message: 'Incorrect API key',
              type: 'invalid_request_error',
            },
          },
          { status: 401 },
        );
      if (url.pathname.endsWith('/models'))
        return Response.json({
          object: 'list',
          data: [{ id: 'drill-chat', object: 'model' }],
        });
      if (!url.pathname.endsWith('/chat/completions'))
        return new Response('not found', { status: 404 });
      const body = (await request.json()) as {
        messages: ChatMessage[];
        tools?: { function: { name: string } }[];
        stream?: boolean;
      };
      const lastUser = body.messages.findLastIndex(
        (message) => message.role === 'user',
      );
      const results: Record<string, string> = {};
      for (const message of body.messages.slice(lastUser + 1))
        if (message.role === 'tool' && message.tool_call_id !== undefined)
          results[message.tool_call_id] = text(message.content);
      // Every user message since the model last spoke.
      const spoke = body.messages
        .slice(0, lastUser)
        .findLastIndex((message) => message.role === 'assistant');
      const said = body.messages
        .slice(spoke + 1, lastUser + 1)
        .filter((message) => message.role === 'user');
      const call: ModelCall = {
        tools: (body.tools ?? []).map((tool) => tool.function.name),
        results,
        prompt: said.map((message) => text(message.content)).join('\n'),
      };
      calls.push(call);
      const offered = options.script.filter((step) =>
        call.tools.includes(step.name),
      );
      const asking = Object.keys(results).length === 0 && offered.length > 0;
      const chunks: unknown[] = [];
      const chunk = (delta: unknown, finish: string | null = null) =>
        chunks.push({
          id: 'chatcmpl-drill',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'drill-chat',
          choices: [{ index: 0, delta, finish_reason: finish }],
        });
      if (asking) {
        chunk({ role: 'assistant', content: null });
        offered.forEach((step, index) =>
          chunk({
            tool_calls: [
              {
                index,
                id: step.id,
                type: 'function',
                function: {
                  name: step.name,
                  arguments: JSON.stringify(step.arguments),
                },
              },
            ],
          }),
        );
        chunk({}, 'tool_calls');
      } else {
        const answer =
          Object.keys(results).length > 0
            ? `The tools answered (${Object.keys(results).join(', ')}).`
            : 'Hello from the drill model.';
        chunk({ role: 'assistant', content: answer });
        chunk({}, 'stop');
      }
      chunks.push({
        id: 'chatcmpl-drill',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'drill-chat',
        choices: [],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      });
      const sse = `${chunks.map((value) => `data: ${JSON.stringify(value)}\n\n`).join('')}data: [DONE]\n\n`;
      return new Response(sse, {
        headers: {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        },
      });
    },
  });
  return { server, calls };
}
