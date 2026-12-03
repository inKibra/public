// A Worker that produces to a queue and consumes it, written as for
// Cloudflare: what the consumer finishes it records in KV.

type Queue = {
  send(body: unknown, options?: { delaySeconds?: number }): Promise<unknown>;
  sendBatch(messages: { body: unknown }[]): Promise<unknown>;
};
type KV = {
  get(key: string, type: 'json'): Promise<unknown>;
  put(key: string, value: string): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
};
type Env = { JOBS: Queue; DONE?: KV };
type Job = { id: string; poison?: boolean; failOnce?: boolean };
type Message = {
  id: string;
  body: Job;
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/send') {
        await env.JOBS.send(await request.json());
        return Response.json({ sent: 1 });
      }
      if (url.pathname === '/batch') {
        const jobs = (await request.json()) as Job[];
        await env.JOBS.sendBatch(jobs.map((body) => ({ body })));
        return Response.json({ sent: jobs.length });
      }
      if (url.pathname === '/done' && env.DONE !== undefined) {
        const done: Record<string, unknown> = {};
        let cursor: string | undefined;
        do {
          const page = await env.DONE.list({
            prefix: 'done/',
            ...(cursor === undefined ? {} : { cursor }),
          });
          for (const { name } of page.keys)
            done[name.slice(5)] = await env.DONE.get(name, 'json');
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor !== undefined);
        return Response.json({ done });
      }
      return new Response('Not found', { status: 404 });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 400 },
      );
    }
  },

  async queue(
    batch: { queue: string; messages: Message[] },
    env: Env,
  ): Promise<void> {
    for (const message of batch.messages) {
      const job = message.body;
      // A job nobody can do, and one that fails the first time.
      if (
        job.poison === true ||
        (job.failOnce === true && message.attempts === 1)
      ) {
        message.retry();
        continue;
      }
      await env.DONE?.put(
        `done/${job.id}`,
        JSON.stringify({
          attempts: message.attempts,
          batch: batch.messages.length,
        }),
      );
      message.ack();
    }
  },
};
