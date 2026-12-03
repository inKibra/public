// Records how Cloudflare's `send_email` binding refuses messages (nothing
// here is delivered: every case fails before a message leaves), so Cell's
// binding can refuse the same way (drills/mail-record.ts deploys it as
// `cell-conf-mail` and deletes it after).

import { EmailMessage } from 'cloudflare:email';
import { type Env, mailCases } from './cases';

const cases = mailCases(EmailMessage);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const run = cases[new URL(request.url).pathname.slice('/run/'.length)];
    if (run === undefined) return new Response('no such case', { status: 404 });
    try {
      return Response.json({ value: await run(env) });
    } catch (error) {
      return Response.json(
        error instanceof Error
          ? {
              threw: error.constructor.name,
              name: error.name,
              message: error.message,
              code: (error as { code?: unknown }).code ?? null,
            }
          : { threw: typeof error, value: String(error) },
      );
    }
  },
};
