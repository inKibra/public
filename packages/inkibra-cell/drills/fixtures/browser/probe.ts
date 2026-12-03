// The Browser Run conformance probe: one Worker, deployed unchanged to
// Cloudflare (`cell-conf-browser`) and to a Cell fleet, whose routes each
// exercise one thing a browser binding does. The driver
// (drills/browser-conformance.ts) calls the same routes on both and
// compares what they answer. Everything goes through `env.BROWSER`, by
// Cloudflare's own libraries (`@cloudflare/puppeteer`,
// `@cloudflare/playwright`) or by the raw wire GitSpace uses.

import puppeteer from '@cloudflare/puppeteer';
import {
  launch as pwLaunch,
  connect as pwConnect,
} from '@cloudflare/playwright';

type Fetcher = {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};
type Env = { BROWSER: Fetcher };
type Socket = {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: never) => void): void;
};

const HOST = 'https://browser.internal';
const PAGE = 'data:text/html,<title>cell-conf</title><p>hello</p>';
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** What a raw answer was: its status, the headers that matter and its body. */
async function described(response: Response) {
  const body = await response.text();
  let parsed: unknown = body;
  try {
    parsed = JSON.parse(body);
  } catch {}
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    contentType: response.headers.get('content-type'),
    body: parsed,
  };
}

/** A raw CDP client over one upgraded socket, as GitSpace's browser-cdp.ts is. */
async function rawClient(env: Env, path: string, headers: HeadersInit = {}) {
  const response = await env.BROWSER.fetch(`${HOST}${path}`, {
    headers: { Upgrade: 'websocket', ...headers },
  });
  const ws = (response as Response & { webSocket?: Socket | null }).webSocket;
  if (!ws)
    return {
      refused: {
        status: response.status,
        body: await response.text(),
      },
    } as const;
  ws.accept();
  let next = 1;
  const waiting = new Map<number, (value: unknown) => void>();
  const events: { method: string }[] = [];
  let closed:
    { code: number; reason: string; wasClean: boolean; at: number } | undefined;
  const closing: ((value: unknown) => void)[] = [];
  ws.addEventListener('message', (event: { data: unknown }) => {
    const data =
      typeof event.data === 'string'
        ? event.data
        : new TextDecoder().decode(event.data as ArrayBuffer);
    const frame = JSON.parse(data) as {
      id?: number;
      method?: string;
    };
    if (frame.id !== undefined) waiting.get(frame.id)?.(frame);
    else if (frame.method !== undefined) events.push({ method: frame.method });
  });
  ws.addEventListener(
    'close',
    (event: { code: number; reason: string; wasClean: boolean }) => {
      closed = {
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
        at: Date.now(),
      };
      for (const done of closing.splice(0)) done(closed);
    },
  );
  return {
    ws,
    events,
    get closed() {
      return closed;
    },
    /** Resolves with the close, or `undefined` after `ms`. */
    whenClosed(ms: number) {
      if (closed !== undefined) return Promise.resolve(closed);
      return Promise.race([
        new Promise((done) => closing.push(done)),
        new Promise((done) => setTimeout(() => done(undefined), ms)),
      ]);
    },
    send(method: string, params: unknown = {}, ms = 15_000) {
      const id = next++;
      ws.send(JSON.stringify({ id, method, params }));
      return Promise.race([
        new Promise((done) => waiting.set(id, done)),
        new Promise((done) => setTimeout(() => done({ timeout: method }), ms)),
      ]) as Promise<Record<string, unknown>>;
    },
  };
}

async function acquireRaw(env: Env, query: string) {
  const response = await env.BROWSER.fetch(
    `${HOST}/v1/devtools/browser${query}`,
    { method: 'POST' },
  );
  return described(response);
}

const routes: Record<
  string,
  (env: Env, q: URLSearchParams) => Promise<unknown>
> = {
  async limits(env) {
    return described(await env.BROWSER.fetch(`${HOST}/v1/limits`));
  },
  async sessions(env) {
    return described(await env.BROWSER.fetch(`${HOST}/v1/sessions`));
  },
  async history(env) {
    return described(await env.BROWSER.fetch(`${HOST}/v1/history`));
  },
  /** POST /v1/devtools/browser with the query as given. */
  async acquire(env, q) {
    return acquireRaw(env, q.has('q') ? `?${q.get('q')}` : '');
  },
  /** GitSpace's account-worker/browser-cdp.ts, exactly: acquire keep_alive=600000, upgrade, raw CDP. */
  async gitspace(env) {
    const started = Date.now();
    const acquired = await env.BROWSER.fetch(
      `${HOST}/v1/devtools/browser?keep_alive=600000`,
      { method: 'POST' },
    );
    if (!acquired.ok)
      return { step: 'acquire', ...(await described(acquired)) };
    const { sessionId } = (await acquired.json()) as { sessionId: string };
    const client = await rawClient(env, `/v1/devtools/browser/${sessionId}`);
    if ('refused' in client) return { step: 'upgrade', sessionId, ...client };
    const version = await client.send('Browser.getVersion');
    const contexts = await client.send('Target.getBrowserContexts');
    const target = await client.send('Target.createTarget', {
      url: 'about:blank',
    });
    const attached = await client.send('Target.attachToTarget', {
      targetId: (target.result as { targetId: string }).targetId,
      flatten: true,
    });
    const cdpSession = (attached.result as { sessionId: string }).sessionId;
    // A command to the page through the flat session, as a CDP client does.
    const id = 99;
    const evaluated = new Promise<unknown>((done) =>
      client.ws.addEventListener('message', (event: { data: string }) => {
        const frame = JSON.parse(event.data) as { id?: number };
        if (frame.id === id) done(frame);
      }),
    );
    client.ws.send(
      JSON.stringify({
        id,
        sessionId: cdpSession,
        method: 'Runtime.evaluate',
        params: { expression: '6 * 7', returnByValue: true },
      }),
    );
    const evaluation = await evaluated;
    client.ws.close(1000, 'done');
    return {
      sessionId,
      ms: Date.now() - started,
      product: (version.result as { product?: string } | undefined)?.product,
      protocolVersion: (version.result as { protocolVersion?: string })
        ?.protocolVersion,
      contexts: contexts.result,
      evaluation,
    };
  },
  /** One raw upgrade: refused (status, text) or accepted (what Browser.getVersion answers). */
  async upgrade(env, q) {
    const client = await rawClient(
      env,
      q.get('path') ?? '/v1/devtools/browser',
    );
    if ('refused' in client) return client;
    const version = await client.send('Browser.getVersion');
    const contexts = await client.send('Target.getBrowserContexts');
    client.ws.close(1000, 'done');
    return { accepted: true, version, contexts };
  },
  /** `n` raw clients on one session at once, held `ms`: how many it takes. */
  async hold(env, q) {
    const id = q.get('id') as string;
    const n = Number(q.get('n') ?? '2');
    const ms = Number(q.get('ms') ?? '2000');
    const clients = await Promise.all(
      Array.from({ length: n }, () =>
        rawClient(env, `/v1/devtools/browser/${id}`).catch((error) => ({
          thrown: message(error),
        })),
      ),
    );
    const answers = await Promise.all(
      clients.map(async (client) => {
        if ('thrown' in client) return client;
        if ('refused' in client) return client;
        const version = await client.send('Browser.getVersion');
        return { ok: 'result' in version, closed: client.closed };
      }),
    );
    await new Promise((done) => setTimeout(done, ms));
    for (const client of clients)
      if (!('thrown' in client) && !('refused' in client)) client.ws.close();
    return { answers };
  },
  /** A raw client sends Browser.close: its answer, how its socket ends, and a second client's. */
  async browserClose(env, q) {
    const id = q.get('id') as string;
    const a = await rawClient(env, `/v1/devtools/browser/${id}`);
    const b = await rawClient(env, `/v1/devtools/browser/${id}`);
    if ('refused' in a || 'refused' in b) return { a, b };
    const before = Date.now();
    const answer = await a.send('Browser.close', {}, 10_000);
    const [aClosed, bClosed] = await Promise.all([
      a.whenClosed(10_000),
      b.whenClosed(10_000),
    ]);
    return {
      answer,
      aClosed,
      bClosed,
      aAfterMs: a.closed ? a.closed.at - before : null,
      bAfterMs: b.closed ? b.closed.at - before : null,
    };
  },
  /** The binding's RPC form: `method` with JSON `args` (a Fetcher in the answer is described, and used for one upgrade). */
  async rpc(env, q) {
    const binding = env.BROWSER as unknown as Record<string, unknown>;
    const path = (q.get('method') as string).split('.');
    let target: unknown = binding;
    for (const part of path.slice(0, -1))
      target = (target as Record<string, unknown>)[part];
    const name = path[path.length - 1] as string;
    const args = JSON.parse(q.get('args') ?? '[]') as unknown[];
    try {
      // (Called on its receiver: an RPC stub's methods have no `apply`.)
      const answer = (await (
        target as Record<string, (...a: unknown[]) => Promise<unknown>>
      )[name]?.(...args)) as Record<string, unknown> | null;
      const webSocket = answer?.webSocket as Fetcher | undefined;
      if (webSocket === undefined) return { answer };
      const response = await webSocket.fetch(
        `${HOST}/v1/devtools/browser/${answer?.sessionId as string}`,
        { headers: { Upgrade: 'websocket' } },
      );
      const ws = (response as Response & { webSocket?: Socket | null })
        .webSocket;
      let version: unknown;
      if (ws) {
        ws.accept();
        version = await new Promise((done) => {
          ws.addEventListener('message', (event: { data: string }) =>
            done(JSON.parse(event.data)),
          );
          ws.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
        });
        ws.close();
      }
      return {
        answer: { ...answer, webSocket: typeof webSocket },
        upgrade: response.status,
        version,
      };
    } catch (error) {
      return { error: message(error) };
    }
  },
  /** A raw client sends one browser-level command (`Browser.crash`): its answer and how its socket ends. */
  async command(env, q) {
    const id = q.get('id') as string;
    const client = await rawClient(env, `/v1/devtools/browser/${id}`);
    if ('refused' in client) return client;
    const before = Date.now();
    const answer = await client.send(q.get('method') as string, {}, 5_000);
    const closed = await client.whenClosed(Number(q.get('ms') ?? '15000'));
    if (closed === undefined) client.ws.close();
    return {
      answer,
      closed,
      afterMs: client.closed ? client.closed.at - before : null,
    };
  },
  /** A raw client that sends nothing: when and how its socket ends (keep_alive expiry). */
  async idle(env, q) {
    const id = q.get('id') as string;
    const ms = Number(q.get('ms') ?? '30000');
    const started = Date.now();
    const client = await rawClient(env, `/v1/devtools/browser/${id}`);
    if ('refused' in client) return client;
    const closed = await client.whenClosed(ms);
    if (closed === undefined) client.ws.close();
    return {
      closed,
      afterMs: client.closed ? client.closed.at - started : null,
    };
  },
  /** A raw client that sends one command every `every` ms for `ms`: alive throughout? */
  async ping(env, q) {
    const id = q.get('id') as string;
    const ms = Number(q.get('ms') ?? '30000');
    const every = Number(q.get('every') ?? '5000');
    const client = await rawClient(env, `/v1/devtools/browser/${id}`);
    if ('refused' in client) return client;
    const started = Date.now();
    let answered = 0;
    // `page`: the command goes to a page, through a flat session.
    let cdpSession: string | undefined;
    if (q.get('to') === 'page') {
      const target = await client.send('Target.createTarget', {
        url: 'about:blank',
      });
      const attached = await client.send('Target.attachToTarget', {
        targetId: (target.result as { targetId: string }).targetId,
        flatten: true,
      });
      cdpSession = (attached.result as { sessionId: string }).sessionId;
    }
    let n = 1000;
    while (Date.now() - started < ms && client.closed === undefined) {
      let answer: Record<string, unknown>;
      if (cdpSession === undefined)
        answer = await client.send(q.get('method') ?? 'Browser.getVersion');
      else {
        const id = n++;
        answer = await new Promise((done) => {
          client.ws.addEventListener('message', (event: { data: string }) => {
            const frame = JSON.parse(event.data) as { id?: number };
            if (frame.id === id) done(frame as Record<string, unknown>);
          });
          client.ws.send(
            JSON.stringify({
              id,
              sessionId: cdpSession,
              method: 'Runtime.evaluate',
              params: { expression: '1' },
            }),
          );
        });
      }
      if ('result' in answer) answered++;
      await new Promise((done) => setTimeout(done, every));
    }
    const closed = client.closed;
    client.ws.close();
    return { answered, closed };
  },
  /** HTTP to a session's devtools endpoints through the binding (the REST form's paths). */
  async rest(env, q) {
    const id = q.get('id') as string;
    const path = q.get('path') ?? 'json/version';
    const method = q.get('method') ?? 'GET';
    return described(
      await env.BROWSER.fetch(`${HOST}/v1/devtools/browser/${id}/${path}`, {
        method,
      }),
    );
  },
  /** puppeteer.launch → a page → close (Cloudflare's own example). */
  async pptrLaunch(env, q) {
    const started = Date.now();
    const browser = await puppeteer.launch(env.BROWSER as never, {
      ...(q.has('keep_alive')
        ? { keep_alive: Number(q.get('keep_alive')) }
        : {}),
    });
    const sessionId = browser.sessionId();
    const launchedMs = Date.now() - started;
    const page = await browser.newPage();
    await page.goto(q.get('url') ?? PAGE);
    const title = await page.title();
    const version = await browser.version();
    const userAgent = await browser.userAgent();
    const shot = await page.screenshot();
    if (q.get('close') === 'no') {
      await browser.disconnect();
      return { sessionId, title, version, launchedMs, disconnected: true };
    }
    await browser.close();
    return {
      sessionId,
      title,
      version,
      userAgent,
      screenshotBytes: shot.length,
      launchedMs,
      ms: Date.now() - started,
    };
  },
  /** puppeteer.connect to an existing session → a page in its own context → disconnect. */
  async pptrConnect(env, q) {
    const id = q.get('id') as string;
    try {
      const browser = await puppeteer.connect(env.BROWSER as never, id);
      const context = await browser.createBrowserContext();
      const page = await context.newPage();
      await page.goto(PAGE);
      const title = await page.title();
      await context.close();
      if (q.get('close') === 'yes') await browser.close();
      else await browser.disconnect();
      return { sessionId: browser.sessionId(), title };
    } catch (error) {
      return { error: message(error) };
    }
  },
  async pptrSessions(env) {
    return {
      sessions: await puppeteer.sessions(env.BROWSER as never),
    };
  },
  async pptrHistory(env) {
    return { history: await puppeteer.history(env.BROWSER as never) };
  },
  async pptrLimits(env) {
    return puppeteer.limits(env.BROWSER as never);
  },
  /** puppeteer.launch, expecting it to fail: its error's message. */
  async pptrLaunchError(env, q) {
    try {
      const browser = await puppeteer.launch(env.BROWSER as never, {
        keep_alive: Number(q.get('keep_alive') ?? '60000'),
      });
      const sessionId = browser.sessionId();
      await browser.close();
      return { launched: sessionId };
    } catch (error) {
      return { error: message(error) };
    }
  },
  /**
   * Cloudflare's "Reuse sessions" example (developers.cloudflare.com/browser-run/features/reuse-sessions),
   * as written there: connect to a listed session with capacity, else launch;
   * a browser context per request; disconnect, leaving the browser open.
   */
  async exampleReuse(env, q) {
    const MAX_CONCURRENT_CONTEXTS = 4;
    const reqUrl = new URL(q.get('url') ?? 'https://example.com').toString();
    const listed = await puppeteer.sessions(env.BROWSER as never);
    const sessionIds = listed.map((session) => session.sessionId);
    let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
    let launched = false;
    for (const sessionId of sessionIds) {
      try {
        const candidate = await puppeteer.connect(
          env.BROWSER as never,
          sessionId,
        );
        try {
          const client = await candidate.target().createCDPSession();
          try {
            const { browserContextIds } = await client.send(
              'Target.getBrowserContexts',
            );
            if (browserContextIds.length < MAX_CONCURRENT_CONTEXTS)
              browser = candidate;
          } finally {
            await client.detach();
          }
        } finally {
          if (candidate !== browser) await candidate.disconnect();
        }
        if (browser !== undefined) break;
      } catch {}
    }
    if (browser === undefined) {
      browser = await puppeteer.launch(env.BROWSER as never);
      launched = true;
    }
    const sessionId = browser.sessionId();
    const context = await browser.createBrowserContext();
    try {
      const page = await context.newPage();
      const response = await page.goto(reqUrl);
      const html = (await response?.text()) ?? '';
      return {
        launched,
        sessionId,
        bytes: html.length,
        title: await page.title(),
      };
    } finally {
      await context.close();
      await browser.disconnect();
    }
  },
  /** @cloudflare/playwright launch → a page → close (Cloudflare's own example). */
  async pwLaunch(env, q) {
    const started = Date.now();
    const browser = await pwLaunch(env.BROWSER as never, {
      ...(q.has('keep_alive')
        ? { keep_alive: Number(q.get('keep_alive')) }
        : {}),
    });
    const sessionId = browser.sessionId();
    const page = await browser.newPage();
    await page.goto(q.get('url') ?? PAGE);
    const title = await page.title();
    const text = await page.locator('p').textContent();
    const version = browser.version();
    if (q.get('close') === 'no')
      return { sessionId, title, text, version, leftOpen: true };
    await browser.close();
    return { sessionId, title, text, version, ms: Date.now() - started };
  },
  /** @cloudflare/playwright connect (persistent) → a page → close (which only disconnects). */
  async pwConnect(env, q) {
    const id = q.get('id') as string;
    try {
      const browser = await pwConnect(env.BROWSER as never, id);
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(PAGE);
      const title = await page.title();
      await context.close();
      await browser.close();
      return { sessionId: browser.sessionId(), title };
    } catch (error) {
      return { error: message(error) };
    }
  },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const route = routes[url.pathname.slice(1)];
    if (route === undefined) return json({ routes: Object.keys(routes) }, 404);
    try {
      return json(await route(env, url.searchParams));
    } catch (error) {
      return json(
        {
          thrown: message(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
        500,
      );
    }
  },
};
