// GitSpace's code mode, its own code: `createCloudCodemode` from
// packages/account-worker/src/runtime-codemode.ts (GitSpace's checkout,
// unchanged), in a Durable Object as GitSpace's workspace runtime holds it,
// with its loader (`CODEMODE_LOADER`, a Worker Loader binding) and an
// `ImageReader` entrypoint of the probe's own as its `images`. Uploaded
// through the org service by drills/gitspace.ts, which asks `/codemode`
// for a script: the script runs in the loaded sandbox, calls a tool, a
// model and `images.read` back through its capability, and displays.
//
// Built with GitSpace's checkout on the path (`gitspace-codemode`).

import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
// @ts-expect-error: GitSpace's module, resolved at build from its checkout.
import { createCloudCodemode } from 'gitspace-codemode';

type Env = {
  CODEMODE_LOADER: unknown;
  CODEMODE: {
    getByName(name: string): { run(code: string): Promise<unknown> };
  };
};

/** The workspace's stored images, as GitSpace's ImageReader answers them: bytes for an image id. */
export class ImageReader extends WorkerEntrypoint {
  async read(data: string): Promise<ReadableStream> {
    return new Response(new TextEncoder().encode(`image ${data}`))
      .body as ReadableStream;
  }
}

export class CodemodeProbe extends DurableObject<Env> {
  async run(code: string): Promise<unknown> {
    const ctx = this.ctx as unknown as {
      storage: unknown;
      exports: Record<string, (options: { props: unknown }) => unknown>;
    };
    const codemode = createCloudCodemode({
      loader: this.env.CODEMODE_LOADER,
      storage: ctx.storage,
      // The model helper GitSpace passes: here it answers what it was asked.
      model: async ({
        operation,
        args,
      }: {
        operation: string;
        args: unknown;
      }) => ({
        operation,
        args,
      }),
      images: ctx.exports.ImageReader?.({ props: { workspaceId: 'w' } }),
    });
    const calls: unknown[] = [];
    const id = crypto.randomUUID();
    const result = await codemode.execute({
      tool: 'codemode',
      args: { code, timeoutMs: 30_000 },
      conversationId: 'conversation',
      taskId: 'task',
      requestId: `request-${id}`,
      attemptId: `attempt-${id}`,
      // The durable tool authority: each child call, answered.
      codemodeTools: async (call: {
        tool: string;
        args: unknown;
        callId: string;
      }) => {
        calls.push({ tool: call.tool, args: call.args });
        return {
          status: 'completed',
          value: { tool: call.tool, args: call.args },
        };
      },
      codemodeDescribe: async (tool: string | null) => ({
        declaration: `${tool}`,
      }),
    });
    return { result, calls };
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/codemode') return new Response('codemode probe');
    try {
      const answer = await env.CODEMODE.getByName('probe').run(
        (await request.text()) || 'return 1',
      );
      return Response.json(answer);
    } catch (error) {
      return Response.json(
        {
          error:
            error instanceof Error
              ? `${error.name}: ${error.message}`
              : String(error),
        },
        { status: 500 },
      );
    }
  },
};
