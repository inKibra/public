// Browser Run conformance: the same scenarios against the probe Worker
// (fixtures/browser/probe.ts) on real Cloudflare and on a Cell fleet. Each
// expectation is what Cloudflare was measured to do (docs/environments.md,
// "Browser"); a scenario that fails on either side is a difference.
//
// usage: bun drills/browser-conformance.ts --base https://cell-conf-browser.inkibra.workers.dev
//        (drills/browser.ts runs it against its fleet)

import { parseArgs } from 'node:util';

export type Probe = (
  route: string,
  query?: Record<string, string>,
) => Promise<{
  status: number;
  body: Record<string, unknown>;
}>;

export type Check = { scenario: string; ok: boolean; detail?: unknown };

/** A probe over HTTP: `base` is the Worker's URL; `host` the Host header (a Cell node's app port). */
export function httpProbe(base: string, host?: string): Probe {
  return async (route, query = {}) => {
    const url = new URL(`${base}/${route}`);
    for (const [name, value] of Object.entries(query))
      url.searchParams.set(name, value);
    const response = await fetch(url, {
      headers: host === undefined ? {} : { host },
      signal: AbortSignal.timeout(180_000),
    });
    const text = await response.text();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = { text };
    }
    return { status: response.status, body };
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
type History = {
  sessionId: string;
  endTime?: number;
  closeReason?: number;
  closeReasonText?: string;
}[];

/** Runs every scenario; `log` hears each check as it is made. */
export async function conformance(
  probe: Probe,
  log: (check: Check) => void = () => {},
  options: { holder?: boolean } = {},
): Promise<Check[]> {
  const checks: Check[] = [];
  const check = (scenario: string, ok: boolean, detail?: unknown) => {
    const made = { scenario, ok, ...(ok ? {} : { detail }) };
    checks.push(made);
    log(made);
  };
  const body = async (route: string, query?: Record<string, string>) =>
    (await probe(route, query)).body as Record<string, unknown> & {
      body?: unknown;
      status?: number;
    };
  const history = async (): Promise<History> =>
    ((await body('history')).body as { history: History }).history;
  const ended = async (sessionId: string, ms = 30_000) => {
    const started = Date.now();
    while (Date.now() - started < ms) {
      const entry = (await history()).find(
        (each) => each.sessionId === sessionId,
      );
      if (entry?.endTime !== undefined) return entry;
      await sleep(1000);
    }
    return undefined;
  };
  const acquire = async (keepAlive: number) => {
    const answer = await body('acquire', { q: `keep_alive=${keepAlive}` });
    return (answer.body as { sessionId: string }).sessionId;
  };
  const rpc = (method: string, args: unknown[]) =>
    body('rpc', { method, args: JSON.stringify(args) });

  // ---- limits and validation ---------------------------------------------------
  const limits = await body('limits');
  const limitsBody = limits.body as Record<string, unknown>;
  check(
    'limits: 200 with activeSessions, maxConcurrentSessions 200, allowedBrowserAcquisitions, timeUntilNextAllowedBrowserAcquisition',
    limits.status === 200 &&
      Array.isArray(limitsBody.activeSessions) &&
      limitsBody.maxConcurrentSessions === 200 &&
      typeof limitsBody.allowedBrowserAcquisitions === 'number' &&
      typeof limitsBody.timeUntilNextAllowedBrowserAcquisition === 'number',
    limits,
  );
  for (const [value, message] of [
    ['5000', 'Too small: expected number to be >=10000'],
    ['1200001', 'Too big: expected number to be <=1200000'],
    ['abc', 'Invalid input: expected number, received NaN'],
  ] as const) {
    const answer = await body('acquire', { q: `keep_alive=${value}` });
    const errors = (
      answer.body as {
        errors?: { message: string; path: string[]; code: number }[];
      }
    )?.errors;
    check(
      `acquire keep_alive=${value}: 400 "${message}"`,
      answer.status === 400 &&
        errors?.[0]?.message === message &&
        errors[0].code === 7001 &&
        JSON.stringify(errors[0].path) === '["query","keep_alive"]',
      answer,
    );
  }

  // ---- GitSpace's raw path -------------------------------------------------------
  const gitspace = await body('gitspace');
  const gitspaceId = gitspace.sessionId as string;
  check(
    'raw CDP as GitSpace uses it: acquire keep_alive=600000, upgrade, Browser.getVersion, a page evaluates 6*7',
    UUID.test(gitspaceId ?? '') &&
      gitspace.product === 'Chrome/152.0.7977.64' &&
      gitspace.protocolVersion === '1.3' &&
      ((gitspace.evaluation as { result?: { result?: { value?: number } } })
        ?.result?.result?.value ?? 0) === 42,
    gitspace,
  );
  const sessions = (await body('sessions')).body as {
    sessions: { sessionId: string; startTime: number }[];
  };
  check(
    'sessions lists the session with its startTime',
    sessions.sessions.some(
      (each) =>
        each.sessionId === gitspaceId && typeof each.startTime === 'number',
    ),
    sessions,
  );
  const unknown = '00000000-0000-0000-0000-000000000000';
  const notFound = await body('upgrade', {
    path: `/v1/devtools/browser/${unknown}`,
  });
  check(
    'upgrade to an unknown session: 404 "Browser session not found for session id <id>"',
    JSON.stringify(notFound.refused) ===
      JSON.stringify({
        status: 404,
        body: `Browser session not found for session id ${unknown}`,
      }),
    notFound,
  );
  const bogus = await body('upgrade', { path: '/v1/devtools/browser/bogus' });
  const bogusBody = JSON.parse(
    ((bogus.refused as { body?: string })?.body as string | undefined) ?? '{}',
  ) as { errors?: { message: string; path: string[] }[] };
  check(
    'upgrade to a session id that is no UUID: 400 Invalid UUID [params, session_id]',
    (bogus.refused as { status?: number })?.status === 400 &&
      bogusBody.errors?.[0]?.message === 'Invalid UUID' &&
      JSON.stringify(bogusBody.errors[0].path) === '["params","session_id"]',
    bogus,
  );
  const reconnect = await body('upgrade', {
    path: `/v1/devtools/browser/${gitspaceId}`,
  });
  check(
    'a second client connects to the same session after the first left',
    reconnect.accepted === true,
    reconnect,
  );

  // ---- concurrent clients, then Browser.close -----------------------------------
  const held = await body('hold', { id: gitspaceId, n: '20', ms: '1000' });
  const answers = (held.answers as { ok?: boolean }[] | undefined) ?? [];
  check(
    '20 clients on one session at once all answer',
    answers.length === 20 && answers.every((each) => each.ok === true),
    held,
  );
  const closing = await body('browserClose', { id: gitspaceId });
  check(
    'Browser.close: answered {id, result: {}}, its socket closes 1000, the other client 1005',
    JSON.stringify(closing.answer) === JSON.stringify({ id: 1, result: {} }) &&
      (closing.aClosed as { code?: number })?.code === 1000 &&
      (closing.bClosed as { code?: number })?.code === 1005,
    closing,
  );
  const closed = await ended(gitspaceId, 10_000);
  check(
    'history: NormalClosure (1)',
    closed?.closeReason === 1 && closed.closeReasonText === 'NormalClosure',
    closed,
  );
  const gone = await body('upgrade', {
    path: `/v1/devtools/browser/${gitspaceId}`,
  });
  check(
    'upgrade to a closed session: 410 "Browser session is already closed"',
    JSON.stringify(gone.refused) ===
      JSON.stringify({
        status: 410,
        body: 'Browser session is already closed',
      }),
    gone,
  );

  // ---- Cloudflare's libraries ----------------------------------------------------
  const launched = await body('pptrLaunch');
  check(
    '@cloudflare/puppeteer launch → page → screenshot → close',
    launched.title === 'cell-conf' &&
      launched.version === 'Chrome/152.0.7977.64' &&
      typeof launched.screenshotBytes === 'number' &&
      (launched.screenshotBytes as number) > 1000,
    launched,
  );
  const launchedEnd = await ended(launched.sessionId as string, 10_000);
  check(
    'puppeteer close(): NormalClosure',
    launchedEnd?.closeReason === 1,
    launchedEnd,
  );
  const pw = await body('pwLaunch');
  check(
    '@cloudflare/playwright launch → page → locator → close',
    pw.title === 'cell-conf' &&
      pw.text === 'hello' &&
      pw.version === '152.0.7977.64',
    pw,
  );
  const pwEnd = await ended(pw.sessionId as string, 10_000);
  check(
    'playwright close() after launch: NormalClosure',
    pwEnd?.closeReason === 1,
    pwEnd,
  );

  // A session kept for reuse: puppeteer and playwright connect to it, and leave it open.
  const shared = await acquire(60_000);
  const pptrConnected = await body('pptrConnect', { id: shared });
  const pwConnected = await body('pwConnect', { id: shared });
  const stillThere = (
    (await body('sessions')).body as {
      sessions: { sessionId: string }[];
    }
  ).sessions.some((each) => each.sessionId === shared);
  check(
    'puppeteer.connect and playwright.connect reuse a session; disconnect / close() leave it open',
    pptrConnected.title === 'cell-conf' &&
      pptrConnected.sessionId === shared &&
      pwConnected.title === 'cell-conf' &&
      stillThere,
    { pptrConnected, pwConnected, stillThere },
  );

  // ---- the RPC form ---------------------------------------------------------------
  const got = await rpc('getSession', [shared]);
  const version = await rpc('devtools.getVersion', [shared]);
  const targets = await rpc('devtools.listTargets', [shared]);
  check(
    'RPC getSession, devtools.getVersion, devtools.listTargets',
    (got.answer as { sessionId?: string })?.sessionId === shared &&
      (version.answer as { Browser?: string })?.Browser ===
        'Chrome/152.0.7977.64' &&
      Array.isArray(targets.answer) &&
      (targets.answer as { type: string }[]).some(
        (each) => each.type === 'page',
      ),
    { got, version, targets },
  );
  const connected = await rpc('connectSession', [shared]);
  check(
    'RPC connectSession: a session-pinned Fetcher that upgrades',
    connected.upgrade === 101 &&
      ((connected.version as { result?: { product?: string } })?.result
        ?.product ?? '') === 'Chrome/152.0.7977.64',
    connected,
  );
  const closedRpc = await rpc('closeSession', [shared]);
  const after = await rpc('getSession', [shared]);
  check(
    'RPC closeSession: {status: "closed"}; getSession after: Session not found (status=404)',
    JSON.stringify(closedRpc.answer) === JSON.stringify({ status: 'closed' }) &&
      after.error === 'BrowserBindingError: Session not found (status=404)',
    { closedRpc, after },
  );
  const rpcLaunched = await rpc('launch', [{ keepAlive: 10_000 }]);
  check(
    'RPC launch: {sessionId, webSocket} that upgrades',
    rpcLaunched.upgrade === 101,
    rpcLaunched,
  );
  if (
    typeof (rpcLaunched.answer as { sessionId?: string })?.sessionId ===
    'string'
  )
    await rpc('closeSession', [
      (rpcLaunched.answer as { sessionId: string }).sessionId,
    ]);

  // Cloudflare's "Reuse sessions" example, run twice: the second reuses the
  // first's browser. (Only when no other session is listed: on Cloudflare
  // the list is the whole account's.)
  const others = ((await body('sessions')).body as { sessions: unknown[] })
    .sessions.length;
  if (others === 0) {
    const first = await body('exampleReuse');
    const second = await body('exampleReuse');
    check(
      "Cloudflare's reuse-sessions example: launches once, then reuses that browser",
      first.launched === true &&
        second.launched === false &&
        second.sessionId === first.sessionId &&
        first.title === 'Example Domain' &&
        second.title === 'Example Domain',
      { first, second },
    );
    if (typeof first.sessionId === 'string')
      await rpc('closeSession', [first.sessionId]);
  } else
    check(
      "Cloudflare's reuse-sessions example (skipped: other sessions are open)",
      true,
    );

  // ---- keep_alive -------------------------------------------------------------------
  const kept = await acquire(10_000);
  const pinged = await body('ping', { id: kept, ms: '25000', every: '3000' });
  check(
    'commands every 3 s keep a keep_alive=10000 session alive for 25 s',
    (pinged.answered as number) >= 6 && pinged.closed === undefined,
    pinged,
  );
  const idle = await body('idle', { id: kept, ms: '40000' });
  const idleEnd = await ended(kept, 15_000);
  check(
    'then silence: the connected client sees 1005 between keep_alive and keep_alive + 10 s (Cloudflare checks every few seconds), history BrowserIdle (2)',
    (idle.closed as { code?: number })?.code === 1005 &&
      (idle.afterMs as number) >= 9_000 &&
      (idle.afterMs as number) <= 20_000 &&
      idleEnd?.closeReason === 2 &&
      idleEnd.closeReasonText === 'BrowserIdle',
    { idle, idleEnd },
  );

  // ---- Chrome crashes ---------------------------------------------------------------
  const crashing = await acquire(60_000);
  const crash = await body('command', {
    id: crashing,
    method: 'Browser.crash',
  });
  const crashEnd = await ended(crashing, 20_000);
  check(
    'Browser.crash: the client sees 1005, history ChromiumCrashed (4)',
    (crash.closed as { code?: number })?.code === 1005 &&
      crashEnd?.closeReason === 4 &&
      crashEnd.closeReasonText === 'ChromiumCrashed',
    { crash, crashEnd },
  );

  // ---- a Durable Object drives the browser (GitSpace's BrowserSessionDO) -----------
  if (options.holder === true) {
    const fromObject = await body('do/gitspace');
    check(
      "from a Durable Object's cell: GitSpace's raw path",
      fromObject.product === 'Chrome/152.0.7977.64' &&
        ((fromObject.evaluation as { result?: { result?: { value?: number } } })
          ?.result?.result?.value ?? 0) === 42,
      fromObject,
    );
    if (typeof fromObject.sessionId === 'string')
      await rpc('closeSession', [fromObject.sessionId]);
  }

  // ---- new sessions per second ---------------------------------------------------------
  await sleep(4000); // the bucket refills
  const burst = await Promise.all(
    Array.from({ length: 14 }, () =>
      body('acquire', { q: 'keep_alive=10000' }),
    ),
  );
  const granted = burst.filter((each) => each.status === 200);
  const refused = burst.filter((each) => each.status === 429);
  check(
    '14 acquisitions at once: about 10 granted, the rest 429 "Rate limit exceeded" with Retry-After',
    granted.length >= 9 &&
      granted.length <= 12 &&
      refused.length === 14 - granted.length &&
      refused.every(
        (each) =>
          each.body === 'Rate limit exceeded' && each.retryAfter !== null,
      ),
    burst.map((each) => ({ status: each.status, retryAfter: each.retryAfter })),
  );
  for (const each of granted)
    await rpc('closeSession', [(each.body as { sessionId: string }).sessionId]);
  return checks;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      base: {
        type: 'string',
        default: 'https://cell-conf-browser.inkibra.workers.dev',
      },
      host: { type: 'string' },
    },
  });
  const checks = await conformance(
    httpProbe(values.base as string, values.host),
    (each) =>
      console.log(
        `${each.ok ? 'ok  ' : 'FAIL'} ${each.scenario}${each.ok ? '' : ` ${JSON.stringify(each.detail).slice(0, 1500)}`}`,
      ),
  );
  const failed = checks.filter((each) => !each.ok).length;
  console.log(`${checks.length - failed} of ${checks.length} pass`);
  process.exit(failed === 0 ? 0 : 1);
}
