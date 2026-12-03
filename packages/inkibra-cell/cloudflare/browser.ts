// Browser Run (Cloudflare's Browser Rendering) on Cell (docs/environments.md,
// "Browser"): `{ $binding: 'browser' }` is the binding Cloudflare gives a
// Worker, and `@cloudflare/puppeteer` and `@cloudflare/playwright` use it
// unchanged.
//
// - The binding answers Cloudflare's wire (`https://<any host>/v1/...`):
//   `POST /v1/devtools/browser` acquires a session; a WebSocket upgrade to
//   `/v1/devtools/browser/<id>` (or `/page/<target>`) is a raw CDP client of
//   it; an upgrade to `/v1/devtools/browser` launches one and connects;
//   `GET /v1/sessions`, `/v1/history` and `/v1/limits` list them. Its RPC
//   form (`acquire`, `launch`, `connectSession`, `listSessions`, `history`,
//   `limits`, `getSession`, `closeSession`, `devtools.*`) is the same
//   service.
// - One registry cell per environment (`browser-run:registry`) counts what
//   Cloudflare counts per account: concurrent sessions and new sessions
//   (a token bucket, 10 at once and 3 a second), and keeps the history.
// - One session cell per browser (`browser-session:<id>`) owns Chrome as its
//   container (browser/Dockerfile) and each client's CDP WebSocket to it.
//   Any client's command keeps it alive for its `keep_alive`; its alarm
//   closes it after that much silence (BrowserIdle). `Browser.close` from
//   any client ends it for every client (NormalClosure); Chrome exiting, or
//   being gone when the cell next runs (its node was lost), ends it as
//   ChromiumCrashed.
// - A client's socket is the caller's (a Worker's app process, or a Durable
//   Object's cell): its frames are calls to the session cell (`send`), and
//   what Chrome sends comes back by long poll (`pull`).
//
// What Cloudflare measured is in docs/environments.md; what differs, and
// why, is there too.

import { CapabilityError, type CellOptions } from '../cell/cell';
import { durableObjectCell, type DurableObjectStateLike } from './workers';

export const BROWSER_RUN_CELL = 'browser-run';
export const BROWSER_SESSION_CELL = 'browser-session';
const REGISTRY_KEY = 'registry';
/** Chrome's DevTools endpoint in the session's container (browser/entrypoint.sh). */
const DEVTOOLS_PORT = 9222;
/**
 * How long a running container may refuse Chrome's port before its start
 * fails (Chrome opens it in about 0.5 s; the image's entrypoint ends a
 * Chrome that has not in 30 s).
 */
const CHROME_READY_MS = 30_000;
/** The node's answer for a running container's port that nothing accepts on. */
const NOT_LISTENING = /is not listening on port/;
const KEEP_ALIVE_DEFAULT = 60_000;
const KEEP_ALIVE_MIN = 10_000;
const KEEP_ALIVE_MAX = 1_200_000;
/** How long a pool browser's container waits unclaimed through its cell's rests (Cell's longest, 6 h). */
const POOL_INACTIVITY_MS = 6 * 60 * 60 * 1000;
/** The longest one pull waits for frames. */
const PULL_WAIT_MS = 20_000;
/** A client whose caller has not pulled for this long has gone away. */
const CLIENT_LEASE_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** History close reasons, as Cloudflare numbers them (1, 2 and 4 measured). */
export const CLOSE_REASONS = {
  NormalClosure: 1,
  BrowserIdle: 2,
  ChromiumCrashed: 4,
} as const;
type CloseReason = keyof typeof CLOSE_REASONS;

export type BrowserLimits = {
  /** Sessions open at once (Cloudflare Workers Paid: 200 an account). */
  maxConcurrentSessions: number;
  /** New sessions at once, and per second after (Cloudflare: 10, then 3/s). */
  acquisitionBurst: number;
  acquisitionsPerSecond: number;
  /** How long a session's Chrome may take to start (a node that first loads the image takes longest). */
  startTimeoutMs: number;
  /** Ended sessions kept in the history. */
  historyLength: number;
  /**
   * Browsers kept started for the next acquisitions (a warm pool): an
   * acquisition takes one and its caller starts a replacement. Worth it
   * where a browser's start should not be waited for (3-5 s on a node).
   */
  warmPool: number;
};

export const BROWSER_LIMITS: BrowserLimits = {
  maxConcurrentSessions: 200,
  acquisitionBurst: 10,
  acquisitionsPerSecond: 3,
  startTimeoutMs: 120_000,
  historyLength: 1000,
  warmPool: 0,
};

/** What a Worker with a `browser` binding hosts: `WorkerOptions.browser`. */
export type BrowserOptions = {
  /** The browser's image: browser/Dockerfile's path (built at deploy), or an image reference. */
  image: string;
  /** Cloudflare's instance type for each browser (default `standard-1`). */
  instanceType?: string;
  /** Browsers one node runs at once. */
  maxInstances?: number;
  limits?: Partial<BrowserLimits>;
  /** The two cell types' options (their namespace). */
  cell?: Omit<CellOptions, 'id' | 'container'>;
};

/** One frame of a client's socket: text, or bytes (base64). */
type Frame = { t: string } | { b: string };
type Closed = { code: number; reason: string };
type Refusal = { status: number; body: string; retryAfter?: number };
type Call = (
  target: { cell: string; key: string },
  method: string,
  args: unknown[],
  options?: { deadlineMs?: number },
) => Promise<unknown>;

/** What the registry and `getSession` say of a session (Cloudflare's `BrowserRunSession`). */
export type SessionInfo = {
  sessionId: string;
  startTime: number;
  endTime?: number;
  closeReason?: number;
  closeReasonText?: string;
  connectionId?: string;
  connectionStartTime?: number;
};

type AcquireOptions = {
  keepAlive?: number;
  recording?: boolean;
  location?: string;
  lab?: boolean;
  guardrails?: unknown;
  outboundByHost?: unknown;
  targets?: boolean;
};

// ---- the registry ---------------------------------------------------------------

/** A session for an acquisition: a warm one to claim, or a new one to start; and pool browsers to start. */
type Acquired = {
  sessionId: string;
  warm: boolean;
  startTimeoutMs: number;
  refill: string[];
};

type RegistryMethods = {
  acquire(): Promise<Acquired | Refusal>;
  started(sessionId: string): Promise<void>;
  ended(sessionId: string, reason: CloseReason, at: number): Promise<void>;
  connected(
    sessionId: string,
    connection: { id: string; at: number } | null,
  ): Promise<void>;
  sessions(): Promise<SessionInfo[]>;
  history(limit?: number, offset?: number): Promise<SessionInfo[]>;
  limits(): Promise<Record<string, unknown>>;
  getSession(sessionId: string): Promise<SessionInfo | null>;
};

type SessionRow = {
  id: string;
  start_time: number;
  end_time: number | null;
  close_reason: number | null;
  close_reason_text: string | null;
  connection_id: string | null;
  connection_start: number | null;
  warm: number;
};

/** A query's rows, as the table's shape. */
const rows = <T>(
  sql: DurableObjectStateLike['storage']['sql'],
  query: string,
  ...bindings: unknown[]
): T[] => sql.exec(query, ...bindings).toArray() as unknown as T[];

const asInfo = (row: SessionRow): SessionInfo => ({
  sessionId: row.id,
  startTime: row.start_time,
  ...(row.end_time === null
    ? {}
    : {
        endTime: row.end_time,
        closeReason: row.close_reason ?? 0,
        closeReasonText: row.close_reason_text ?? '',
      }),
  ...(row.end_time === null && row.connection_id !== null
    ? {
        connectionId: row.connection_id,
        connectionStartTime: row.connection_start ?? row.start_time,
      }
    : {}),
});

class BrowserRegistry {
  readonly #state: DurableObjectStateLike;
  readonly #limits: BrowserLimits;

  constructor(state: DurableObjectStateLike, limits: BrowserLimits) {
    this.#state = state;
    this.#limits = limits;
    const sql = state.storage.sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS browser_sessions (
        id TEXT PRIMARY KEY,
        start_time INTEGER NOT NULL,
        end_time INTEGER,
        close_reason INTEGER,
        close_reason_text TEXT,
        connection_id TEXT,
        connection_start INTEGER,
        started INTEGER NOT NULL DEFAULT 0,
        warm INTEGER NOT NULL DEFAULT 0)`,
    );
    sql.exec(
      'CREATE INDEX IF NOT EXISTS browser_sessions_start ON browser_sessions (start_time)',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS browser_bucket (id INTEGER PRIMARY KEY CHECK (id = 0), tokens REAL NOT NULL, at INTEGER NOT NULL)',
    );
  }

  fetch(): Promise<Response> {
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }

  /** Reservations whose session never started (their caller went away) end. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const cutoff = now - this.#limits.startTimeoutMs - 30_000;
    for (const row of rows<{ id: string }>(
      this.#state.storage.sql,
      'SELECT id FROM browser_sessions WHERE end_time IS NULL AND started = 0 AND start_time <= ?',
      cutoff,
    ))
      this.#end(row.id, 'ChromiumCrashed', now);
    const next = rows<{ at: number }>(
      this.#state.storage.sql,
      'SELECT MIN(start_time) AS at FROM browser_sessions WHERE end_time IS NULL AND started = 0',
    )[0]?.at;
    if (next !== null && next !== undefined)
      await this.#state.storage.setAlarm(
        next + this.#limits.startTimeoutMs + 30_000,
      );
  }

  /** The acquisition bucket now: its tokens, refilled since it was last written. */
  #bucket(now: number): number {
    const row = rows<{ tokens: number; at: number }>(
      this.#state.storage.sql,
      'SELECT tokens, at FROM browser_bucket WHERE id = 0',
    )[0];
    const { acquisitionBurst: burst, acquisitionsPerSecond: rate } =
      this.#limits;
    if (row === undefined) return burst;
    return Math.min(burst, row.tokens + ((now - row.at) / 1000) * rate);
  }

  #active(): SessionRow[] {
    return rows<SessionRow>(
      this.#state.storage.sql,
      'SELECT * FROM browser_sessions WHERE end_time IS NULL AND warm = 0 ORDER BY start_time',
    );
  }

  /** Pool browsers to start now, recorded as reservations (the alarm sweeps any never started). */
  #refill(now: number): string[] {
    const pooled =
      rows<{ n: number }>(
        this.#state.storage.sql,
        'SELECT COUNT(*) AS n FROM browser_sessions WHERE end_time IS NULL AND warm = 1',
      )[0]?.n ?? 0;
    const refill: string[] = [];
    for (let n = pooled; n < this.#limits.warmPool; n++) {
      const id = crypto.randomUUID();
      this.#state.storage.sql.exec(
        'INSERT INTO browser_sessions (id, start_time, warm) VALUES (?, ?, 1)',
        id,
        now,
      );
      refill.push(id);
    }
    return refill;
  }

  methods(): RegistryMethods {
    const sql = this.#state.storage.sql;
    return {
      acquire: async () => {
        const now = Date.now();
        // Counted and taken in one go: two acquisitions never see the same room.
        if (this.#active().length >= this.#limits.maxConcurrentSessions)
          return {
            status: 429,
            body: `Too many concurrent browser sessions: the limit is ${this.#limits.maxConcurrentSessions}`,
            retryAfter: 1,
          };
        const tokens = this.#bucket(now);
        if (tokens < 1)
          return {
            status: 429,
            body: 'Rate limit exceeded',
            retryAfter: Math.max(
              1,
              Math.ceil((1 - tokens) / this.#limits.acquisitionsPerSecond),
            ),
          };
        sql.exec(
          'INSERT INTO browser_bucket (id, tokens, at) VALUES (0, ?, ?) ON CONFLICT (id) DO UPDATE SET tokens = excluded.tokens, at = excluded.at',
          tokens - 1,
          now,
        );
        // A warm browser if the pool has one ready; else a new one.
        const pooled = rows<{ id: string }>(
          sql,
          'SELECT id FROM browser_sessions WHERE end_time IS NULL AND warm = 1 AND started = 1 ORDER BY start_time LIMIT 1',
        )[0];
        const sessionId = pooled?.id ?? crypto.randomUUID();
        if (pooled !== undefined)
          sql.exec(
            'UPDATE browser_sessions SET warm = 0, start_time = ? WHERE id = ?',
            now,
            sessionId,
          );
        else
          sql.exec(
            'INSERT INTO browser_sessions (id, start_time) VALUES (?, ?)',
            sessionId,
            now,
          );
        const refill = this.#refill(now);
        this.#trim();
        // The caller starts the session's browser (a call from here to the
        // session would come back here: the session reports to the registry).
        // A reservation its session never confirms is swept by the alarm.
        await this.#state.storage.setAlarm(
          now + this.#limits.startTimeoutMs + 30_000,
        );
        return {
          sessionId,
          warm: pooled !== undefined,
          startTimeoutMs: this.#limits.startTimeoutMs,
          refill,
        };
      },
      started: async (sessionId) => {
        sql.exec(
          'UPDATE browser_sessions SET started = 1 WHERE id = ?',
          sessionId,
        );
      },
      ended: async (sessionId, reason, at) => {
        this.#end(sessionId, reason, at);
      },
      connected: async (sessionId, connection) => {
        sql.exec(
          'UPDATE browser_sessions SET connection_id = ?, connection_start = ? WHERE id = ? AND end_time IS NULL',
          connection?.id ?? null,
          connection?.at ?? null,
          sessionId,
        );
      },
      sessions: async () => this.#active().map(asInfo),
      history: async (limit, offset) =>
        rows<SessionRow>(
          sql,
          'SELECT * FROM browser_sessions WHERE warm = 0 ORDER BY start_time DESC, id LIMIT ? OFFSET ?',
          Math.max(0, Math.min(limit ?? this.#limits.historyLength, 10_000)),
          Math.max(0, offset ?? 0),
        ).map(asInfo),
      limits: async () => {
        const now = Date.now();
        const tokens = this.#bucket(now);
        const active = this.#active();
        const room = this.#limits.maxConcurrentSessions - active.length;
        return {
          activeSessions: active.map((row) => ({ id: row.id })),
          maxConcurrentSessions: this.#limits.maxConcurrentSessions,
          allowedBrowserAcquisitions: Math.max(
            0,
            Math.min(Math.floor(tokens), room),
          ),
          timeUntilNextAllowedBrowserAcquisition:
            room <= 0
              ? 0
              : tokens >= 1
                ? 0
                : Math.ceil(
                    ((1 - tokens) / this.#limits.acquisitionsPerSecond) * 1000,
                  ),
        };
      },
      getSession: async (sessionId) => {
        const row = rows<SessionRow>(
          sql,
          'SELECT * FROM browser_sessions WHERE id = ?',
          sessionId,
        )[0];
        return row === undefined || row.end_time !== null || row.warm === 1
          ? null
          : asInfo(row);
      },
    };
  }

  #end(sessionId: string, reason: CloseReason, at: number): void {
    this.#state.storage.sql.exec(
      'UPDATE browser_sessions SET end_time = ?, close_reason = ?, close_reason_text = ?, connection_id = NULL, connection_start = NULL WHERE id = ? AND end_time IS NULL',
      at,
      CLOSE_REASONS[reason],
      reason,
      sessionId,
    );
  }

  /** Ended sessions past the history's length are dropped. */
  #trim(): void {
    this.#state.storage.sql.exec(
      `DELETE FROM browser_sessions WHERE end_time IS NOT NULL AND id NOT IN (
        SELECT id FROM browser_sessions WHERE end_time IS NOT NULL ORDER BY start_time DESC LIMIT ?)`,
      this.#limits.historyLength,
    );
  }
}

// ---- a session -----------------------------------------------------------------

type Upstream = {
  accept(): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
};

type Client = {
  upstream: Upstream;
  queue: Frame[];
  closed: Closed | undefined;
  /** The caller's relay this client's frames go back through. */
  mux: string;
  at: number;
};

/**
 * One caller process's relay to this session: every client it holds is
 * pulled by one long poll, so a caller with many clients keeps two calls in
 * flight to the session, not two per client.
 */
type Mux = { wake: (() => void) | undefined; lastPull: number };

/** What one pull answers: each client with what Chrome sent it, and its close. */
type Pulled = [clientId: string, frames: Frame[], closed: Closed | null][];

type SessionMethods = {
  /** Starts the browser; `keepAlive` null: a pool browser, idle until claimed. */
  start(
    sessionId: string,
    keepAlive: number | null,
    timeoutMs: number,
  ): Promise<void>;
  /** A pool browser taken by an acquisition: its `keep_alive` starts now. False if it is gone. */
  claim(keepAlive: number): Promise<boolean>;
  open(
    sessionId: string,
    clientId: string,
    target: string | null,
    mux: string,
  ): Promise<{ ok: true } | { refused: Refusal }>;
  /** Each client's frames, in order; answers the clients already closed. */
  send(
    batches: [clientId: string, frames: Frame[]][],
  ): Promise<[clientId: string, closed: Closed][]>;
  pull(mux: string, waitMs: number): Promise<Pulled>;
  close(clientId: string, code: number, reason: string): Promise<void>;
  closeSession(reason?: CloseReason): Promise<{ status: 'closed' } | null>;
  devtools(
    path: string,
    method: string,
  ): Promise<{ status: number; body: string } | null>;
};

type SessionState = {
  id: string;
  keep_alive: number;
  start_time: number;
  ended: number;
  browser_path: string | null;
};

const toBase64 = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString('base64');
const fromBase64 = (text: string): Uint8Array =>
  new Uint8Array(Buffer.from(text, 'base64'));

class BrowserSession {
  readonly #state: DurableObjectStateLike;
  readonly #call: Call;
  readonly #clients = new Map<string, Client>();
  readonly #muxes = new Map<string, Mux>();
  /** When a client last sent a command (in memory; the alarm writes it down). */
  #lastActive = 0;
  #ending = false;
  #sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(state: DurableObjectStateLike, call: Call) {
    this.#state = state;
    this.#call = call;
    state.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS browser_session (
        id TEXT NOT NULL,
        keep_alive INTEGER NOT NULL,
        start_time INTEGER NOT NULL,
        last_active INTEGER NOT NULL,
        ended INTEGER NOT NULL DEFAULT 0,
        browser_path TEXT)`,
    );
    const row = this.#row();
    if (row !== undefined && row.ended === 0) {
      this.#lastActive = this.#storedLastActive();
      // The cell runs again (it rested, or its node was lost): its Chrome is
      // still running here, or it is gone with the node.
      void state.blockConcurrencyWhile(async () => {
        if (this.#container().running) this.#watch();
        else await this.#end('ChromiumCrashed');
      });
    }
  }

  fetch(): Promise<Response> {
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }

  #container() {
    const container = this.#state.container;
    if (container === undefined)
      throw new CapabilityError('the browser session cell has no container');
    return container;
  }

  #row(): SessionState | undefined {
    return rows<SessionState>(
      this.#state.storage.sql,
      'SELECT id, keep_alive, start_time, ended, browser_path FROM browser_session',
    )[0];
  }

  #storedLastActive(): number {
    return (
      rows<{ last_active: number }>(
        this.#state.storage.sql,
        'SELECT last_active FROM browser_session',
      )[0]?.last_active ?? 0
    );
  }

  /** Chrome's end, unless the session ended it. */
  #watch(): void {
    this.#state.waitUntil(
      this.#container()
        .monitor()
        .then(
          () => 'exited 0',
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        )
        .then(async (how) => {
          if (this.#ending) return;
          console.error(
            `browser session ${this.#row()?.id ?? '?'}: Chrome ended (${how})`,
          );
          await this.#end('ChromiumCrashed');
        }),
    );
  }

  /** Chrome's DevTools HTTP endpoint (`/json/...`). */
  #devtoolsFetch(path: string, method = 'GET'): Promise<Response> {
    return this.#container()
      .getTcpPort(DEVTOOLS_PORT)
      .fetch(`http://localhost${path}`, { method });
  }

  async #end(reason: CloseReason, closer?: string): Promise<void> {
    const row = this.#row();
    if (this.#ending || row === undefined || row.ended !== 0) return;
    this.#ending = true;
    const at = Date.now();
    this.#state.storage.sql.exec('UPDATE browser_session SET ended = ?', at);
    await this.#state.storage.deleteAlarm();
    // The client that closed the browser sees its socket closed normally;
    // every other client sees it end without a status, as on Cloudflare.
    for (const [id, client] of this.#clients) {
      this.#closeClient(
        client,
        { code: id === closer ? 1000 : 1005, reason: '' },
        false,
      );
    }
    if (this.#sweeper !== undefined) clearInterval(this.#sweeper);
    this.#sweeper = undefined;
    // Chrome first, one output at a time: its sockets to the clients end
    // with it, and are let go after.
    await this.#container()
      .destroy()
      .catch((error: unknown) =>
        console.error(
          `browser session ${row.id}: its container was not destroyed:`,
          error,
        ),
      );
    for (const client of this.#clients.values())
      try {
        client.upstream.close();
      } catch {}
    await this.#call({ cell: BROWSER_RUN_CELL, key: REGISTRY_KEY }, 'ended', [
      row.id,
      reason,
      at,
    ]).catch((error) =>
      console.error(
        `browser session ${row.id}: the registry missed its end:`,
        error,
      ),
    );
  }

  #closeClient(client: Client, closed: Closed, upstream = true): void {
    if (client.closed !== undefined) return;
    client.closed = closed;
    if (upstream)
      try {
        client.upstream.close();
      } catch {}
    this.#muxes.get(client.mux)?.wake?.();
  }

  #activity(): void {
    this.#lastActive = Date.now();
  }

  /** Whether a frame is `Browser.close`, and its id. */
  #browserClose(frame: Frame): { id: unknown } | undefined {
    if (!('t' in frame) || !frame.t.includes('Browser.close')) return;
    try {
      const command = JSON.parse(frame.t) as {
        id?: unknown;
        method?: unknown;
        sessionId?: unknown;
      };
      if (command.method === 'Browser.close' && command.sessionId === undefined)
        return { id: command.id };
    } catch {}
    return;
  }

  async #reportConnection(): Promise<void> {
    const row = this.#row();
    if (row === undefined || row.ended !== 0) return;
    // The newest client still connected, as Cloudflare lists one.
    let newest: { id: string; at: number } | null = null;
    for (const [id, client] of this.#clients)
      if (
        client.closed === undefined &&
        (newest === null || client.at >= newest.at)
      )
        newest = { id, at: client.at };
    await this.#call(
      { cell: BROWSER_RUN_CELL, key: REGISTRY_KEY },
      'connected',
      [row.id, newest],
    ).catch(() => {});
  }

  /** Clients whose callers stopped pulling (their process ended) are closed. */
  #sweep(): void {
    const now = Date.now();
    for (const [muxId, mux] of this.#muxes) {
      if (mux.wake !== undefined || now - mux.lastPull <= CLIENT_LEASE_MS)
        continue;
      this.#muxes.delete(muxId);
      for (const [id, client] of this.#clients)
        if (client.mux === muxId) {
          this.#closeClient(client, { code: 1006, reason: '' });
          this.#clients.delete(id);
        }
      void this.#reportConnection();
    }
    if (this.#clients.size === 0 && this.#sweeper !== undefined) {
      clearInterval(this.#sweeper);
      this.#sweeper = undefined;
    }
  }

  async alarm(): Promise<void> {
    const row = this.#row();
    // (A pool browser has no keep_alive until it is claimed.)
    if (row === undefined || row.ended !== 0 || row.keep_alive === 0) return;
    const last = Math.max(this.#lastActive, this.#storedLastActive());
    const due = last + row.keep_alive;
    if (Date.now() >= due) {
      await this.#end('BrowserIdle');
      return;
    }
    this.#state.storage.sql.exec(
      'UPDATE browser_session SET last_active = ?',
      last,
    );
    await this.#state.storage.setAlarm(due);
  }

  methods(): SessionMethods {
    return {
      start: async (sessionId, keepAlive, timeoutMs) => {
        if (this.#row() !== undefined) return;
        const now = Date.now();
        this.#state.storage.sql.exec(
          'INSERT INTO browser_session (id, keep_alive, start_time, last_active) VALUES (?, ?, ?, ?)',
          sessionId,
          keepAlive ?? 0,
          now,
          now,
        );
        this.#lastActive = now;
        const container = this.#container();
        if (!container.running) container.start({ enableInternet: true });
        this.#watch();
        // The browser outlives the cell's rests for as long as the session
        // may stay idle (a pool browser: the longest a container may wait).
        await container
          .setInactivityTimeout(
            keepAlive === null ? POOL_INACTIVITY_MS : keepAlive + 60_000,
          )
          .catch(() => {});
        // Chrome is ready when its endpoint answers with the browser's socket.
        // The start timeout covers fetching the image; once the node says the
        // container runs but refuses the port, Chrome (about 0.5 s) has
        // CHROME_READY_MS more, not the rest of the timeout.
        const deadline = Date.now() + timeoutMs;
        let refusedSince: number | undefined;
        let path: string | undefined;
        let last: unknown;
        while (path === undefined) {
          if (this.#ending) throw new Error('Chromium exited as it started');
          if (Date.now() > deadline)
            throw new Error(
              `Chrome did not start in ${timeoutMs} ms${last === undefined ? '' : `: ${String(last)}`}`,
            );
          if (
            refusedSince !== undefined &&
            Date.now() - refusedSince > CHROME_READY_MS
          )
            throw new Error(
              `Chrome did not answer on its DevTools port in ${CHROME_READY_MS} ms: ${String(last)}`,
            );
          try {
            // (One attempt at a time, none for long: a port that has just
            // opened may not answer the first.)
            const answer = await Promise.race([
              this.#devtoolsFetch('/json/version'),
              new Promise<never>((_, fail) =>
                setTimeout(() => fail(new Error('no answer in 5 s')), 5000),
              ),
            ]);
            if (answer.ok) {
              const version = (await answer.json()) as {
                webSocketDebuggerUrl?: string;
              };
              if (version.webSocketDebuggerUrl !== undefined)
                path = new URL(version.webSocketDebuggerUrl).pathname;
            } else last = `${answer.status}`;
          } catch (error) {
            last = error instanceof Error ? error.message : error;
            // (The node's answer for a running container's closed port.)
            if (NOT_LISTENING.test(String(last))) refusedSince ??= Date.now();
          }
          if (path === undefined)
            await new Promise((done) => setTimeout(done, 100));
        }
        this.#state.storage.sql.exec(
          'UPDATE browser_session SET browser_path = ?',
          path,
        );
        if (keepAlive !== null)
          await this.#state.storage.setAlarm(Date.now() + keepAlive);
        await this.#call(
          { cell: BROWSER_RUN_CELL, key: REGISTRY_KEY },
          'started',
          [sessionId],
        );
      },

      claim: async (keepAlive) => {
        const row = this.#row();
        if (
          row === undefined ||
          row.ended !== 0 ||
          this.#ending ||
          row.browser_path === null ||
          row.keep_alive !== 0
        )
          return false;
        const now = Date.now();
        this.#state.storage.sql.exec(
          'UPDATE browser_session SET keep_alive = ?, start_time = ?, last_active = ?',
          keepAlive,
          now,
          now,
        );
        this.#lastActive = now;
        await this.#container()
          .setInactivityTimeout(keepAlive + 60_000)
          .catch(() => {});
        await this.#state.storage.setAlarm(now + keepAlive);
        return true;
      },

      open: async (sessionId, clientId, target, muxId) => {
        const row = this.#row();
        if (row === undefined)
          return {
            refused: {
              status: 404,
              body: `Browser session not found for session id ${sessionId}`,
            },
          };
        if (row.ended !== 0 || this.#ending || row.browser_path === null)
          return {
            refused: { status: 410, body: 'Browser session is already closed' },
          };
        const path =
          target === null ? row.browser_path : `/devtools/page/${target}`;
        const answer = await this.#container()
          .getTcpPort(DEVTOOLS_PORT)
          .fetch(`http://localhost${path}`, {
            headers: { Upgrade: 'websocket' },
          });
        const upstream = (answer as Response & { webSocket?: Upstream | null })
          .webSocket;
        if (upstream === null || upstream === undefined)
          return {
            refused: {
              status: target === null ? 502 : 404,
              body:
                target === null
                  ? `Unable to reach the browser: ${answer.status}`
                  : `Target not found: ${target}`,
            },
          };
        const now = Date.now();
        const client: Client = {
          upstream,
          queue: [],
          closed: undefined,
          mux: muxId,
          at: now,
        };
        if (!this.#muxes.has(muxId))
          this.#muxes.set(muxId, { wake: undefined, lastPull: now });
        upstream.addEventListener('message', (event) => {
          const data = (event as MessageEvent).data as unknown;
          client.queue.push(
            typeof data === 'string'
              ? { t: data }
              : {
                  b: toBase64(
                    data instanceof ArrayBuffer
                      ? new Uint8Array(data)
                      : new Uint8Array(
                          (data as ArrayBufferView).buffer,
                          (data as ArrayBufferView).byteOffset,
                          (data as ArrayBufferView).byteLength,
                        ),
                  ),
                },
          );
          this.#muxes.get(client.mux)?.wake?.();
        });
        upstream.addEventListener('close', (event) => {
          // Chrome closed this client's socket (its target went away).
          // A socket Chrome drops without a close (it crashed) ends as
          // Cloudflare's clients see a session end: without a status.
          const { code, reason } = event as CloseEvent;
          this.#closeClient(client, {
            code: code === 1006 || !code ? 1005 : code,
            reason: reason ?? '',
          });
        });
        upstream.addEventListener('error', () => {
          this.#closeClient(client, { code: 1005, reason: '' });
        });
        upstream.accept();
        this.#clients.set(clientId, client);
        this.#activity();
        this.#sweeper ??= setInterval(() => this.#sweep(), 10_000);
        await this.#reportConnection();
        return { ok: true };
      },

      send: async (batches) => {
        const closed: [string, Closed][] = [];
        for (const [clientId, frames] of batches) {
          const client = this.#clients.get(clientId);
          if (client === undefined) {
            closed.push([clientId, { code: 1006, reason: '' }]);
            continue;
          }
          if (client.closed !== undefined) {
            closed.push([clientId, client.closed]);
            continue;
          }
          for (const frame of frames) {
            this.#activity();
            const closing = this.#browserClose(frame);
            if (closing !== undefined) {
              // The browser closes for every client: its answer goes to the
              // one that asked, then every socket ends.
              client.queue.push({
                t: JSON.stringify({ id: closing.id, result: {} }),
              });
              await this.#end('NormalClosure', clientId);
              return closed;
            }
            client.upstream.send('t' in frame ? frame.t : fromBase64(frame.b));
          }
        }
        return closed;
      },

      pull: async (muxId, waitMs) => {
        let mux = this.#muxes.get(muxId);
        if (mux === undefined) {
          mux = { wake: undefined, lastPull: Date.now() };
          this.#muxes.set(muxId, mux);
        }
        const mine = () =>
          [...this.#clients].filter(([, client]) => client.mux === muxId);
        const ready = () =>
          mine().some(
            ([, client]) =>
              client.queue.length > 0 || client.closed !== undefined,
          );
        mux.lastPull = Date.now();
        if (!ready()) {
          const waiting = mux;
          await new Promise<void>((done) => {
            const timer = setTimeout(
              done,
              Math.min(Math.max(waitMs, 0), PULL_WAIT_MS),
            );
            waiting.wake = () => {
              clearTimeout(timer);
              done();
            };
          });
          waiting.wake = undefined;
        }
        mux.lastPull = Date.now();
        const pulled: Pulled = [];
        for (const [id, client] of mine()) {
          if (client.queue.length === 0 && client.closed === undefined)
            continue;
          const frames = client.queue.splice(0);
          if (client.closed !== undefined) this.#clients.delete(id);
          pulled.push([id, frames, client.closed ?? null]);
        }
        return pulled;
      },

      close: async (clientId) => {
        const client = this.#clients.get(clientId);
        if (client === undefined) return;
        this.#clients.delete(clientId);
        this.#closeClient(client, { code: 1000, reason: '' });
        await this.#reportConnection();
      },

      closeSession: async (reason = 'NormalClosure') => {
        const row = this.#row();
        if (row === undefined) return null;
        await this.#end(reason);
        return { status: 'closed' };
      },

      devtools: async (path, method) => {
        const row = this.#row();
        if (row === undefined || row.ended !== 0 || this.#ending) return null;
        const answer = await this.#devtoolsFetch(path, method);
        return { status: answer.status, body: await answer.text() };
      },
    };
  }
}

/**
 * The binding's two cell types, for a Worker whose bindings include a
 * `browser` (worker.ts registers them).
 */
export function browserCells(options: BrowserOptions, call: Call): void {
  const limits = { ...BROWSER_LIMITS, ...options.limits };
  durableObjectCell(
    BROWSER_RUN_CELL,
    (state) => new BrowserRegistry(state, limits),
    (registry) => registry.methods(),
    options.cell,
  );
  durableObjectCell(
    BROWSER_SESSION_CELL,
    (state) => new BrowserSession(state, call),
    (session) => session.methods(),
    {
      ...options.cell,
      container: {
        image: options.image,
        instanceType: options.instanceType ?? 'standard-1',
        ...(options.maxInstances === undefined
          ? {}
          : { maxInstances: options.maxInstances }),
      },
    },
  );
}

// ---- the binding ----------------------------------------------------------------

const textResponse = (
  status: number,
  body: string,
  headers: HeadersInit = {},
) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/plain;charset=UTF-8', ...headers },
  });

const jsonResponse = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** A request Cloudflare's API refuses as invalid (its validator's shape). */
const invalid = (message: string, path: string[]) =>
  new Response(
    JSON.stringify({
      success: false,
      errors: [{ code: 7001, message, path }],
      result: {},
    }),
    {
      status: 400,
      headers: { 'content-type': 'application/json;charset=UTF-8' },
    },
  );

/** `keep_alive`, as Cloudflare validates it: a number from 10 s to 20 min. */
function keepAliveOf(
  value: string | number | null | undefined,
  path: string[],
): number | Response {
  if (value === null || value === undefined) return KEEP_ALIVE_DEFAULT;
  const number = Number(value);
  if (Number.isNaN(number))
    return invalid('Invalid input: expected number, received NaN', path);
  if (number < KEEP_ALIVE_MIN)
    return invalid(
      `Too small: expected number to be >=${KEEP_ALIVE_MIN}`,
      path,
    );
  if (number > KEEP_ALIVE_MAX)
    return invalid(`Too big: expected number to be <=${KEEP_ALIVE_MAX}`, path);
  return number;
}

/** What Cell does not run of the options a session may be acquired with: refused, never ignored. */
function unsupported(options: {
  recording?: unknown;
  guardrails?: unknown;
  outboundByHost?: unknown;
}): string | undefined {
  if (options.recording === true || options.recording === 'true')
    return 'recording is not available on Cell';
  if (options.guardrails !== undefined && options.guardrails !== null)
    return 'guardrails are not available on Cell';
  if (options.outboundByHost !== undefined)
    return 'outboundByHost is not available on Cell';
  return;
}

/** The binding's error, as Cloudflare's RPC form throws it. */
const bindingError = (message: string, status: number) =>
  new Error(`BrowserBindingError: ${message} (status=${status})`);

type SessionCall = (
  method: string,
  args: unknown[],
  options?: { deadlineMs?: number },
) => Promise<unknown>;

/** Whether a call failed because the cell was busy, and may be tried again. */
const overloaded = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === 'OVERLOADED';

/** A call, tried again while the cell says it is busy (for at most `ms`). */
async function patiently<T>(
  attempt: () => Promise<T>,
  ms = 30_000,
): Promise<T> {
  const started = Date.now();
  for (let wait = 20; ; wait = Math.min(wait * 2, 500)) {
    try {
      return await attempt();
    } catch (error) {
      if (!overloaded(error) || Date.now() - started > ms) throw error;
      await new Promise((done) => setTimeout(done, wait));
    }
  }
}

/**
 * This process's relay to one session: every socket it holds there is
 * pulled by one long poll, and what they send in one turn travels in one
 * call, in order.
 */
class SessionRelay {
  readonly id = crypto.randomUUID();
  readonly #call: SessionCall;
  readonly #sockets = new Map<string, BrowserSocket>();
  readonly #forget: () => void;
  #pumping = false;
  #outbox = new Map<string, Frame[]>();
  #flushQueued = false;
  #flushing: Promise<void> = Promise.resolve();

  constructor(call: SessionCall, forget: () => void) {
    this.#call = call;
    this.#forget = forget;
  }

  open(sessionId: string, clientId: string, target: string | null) {
    return patiently(
      () =>
        this.#call('open', [sessionId, clientId, target, this.id]) as Promise<
          { ok: true } | { refused: Refusal }
        >,
    );
  }

  attach(clientId: string, socket: BrowserSocket): void {
    this.#sockets.set(clientId, socket);
    if (!this.#pumping) void this.#pump();
  }

  async #pump(): Promise<void> {
    this.#pumping = true;
    try {
      while (this.#sockets.size > 0) {
        let pulled: Pulled;
        try {
          pulled = (await patiently(() =>
            this.#call('pull', [this.id, PULL_WAIT_MS], {
              deadlineMs: PULL_WAIT_MS + 15_000,
            }),
          )) as Pulled;
        } catch (error) {
          for (const socket of [...this.#sockets.values()])
            socket.ended({ code: 1006, reason: '' }, error);
          this.#sockets.clear();
          break;
        }
        for (const [clientId, frames, closed] of pulled) {
          const socket = this.#sockets.get(clientId);
          if (socket === undefined) continue;
          for (const frame of frames) socket.deliver(frame);
          if (closed !== null) {
            this.#sockets.delete(clientId);
            socket.ended(closed);
          }
        }
      }
    } finally {
      this.#pumping = false;
      if (this.#sockets.size === 0) this.#forget();
    }
  }

  send(clientId: string, frame: Frame): void {
    const queue = this.#outbox.get(clientId);
    if (queue === undefined) this.#outbox.set(clientId, [frame]);
    else queue.push(frame);
    if (this.#flushQueued) return;
    this.#flushQueued = true;
    queueMicrotask(() => {
      this.#flushQueued = false;
      const batches = [...this.#outbox];
      this.#outbox = new Map();
      this.#flushing = this.#flushing.then(async () => {
        try {
          const closed = (await patiently(() =>
            this.#call('send', [batches]),
          )) as [string, Closed][];
          for (const [clientId, how] of closed) {
            const socket = this.#sockets.get(clientId);
            this.#sockets.delete(clientId);
            socket?.ended(how);
          }
        } catch (error) {
          for (const [clientId] of batches) {
            const socket = this.#sockets.get(clientId);
            this.#sockets.delete(clientId);
            socket?.ended({ code: 1006, reason: '' }, error);
          }
        }
      });
    });
  }

  /** After what was sent before it. */
  close(clientId: string, code: number, reason: string): void {
    this.#flushing = this.#flushing.then(async () => {
      await patiently(() =>
        this.#call('close', [clientId, code, reason]),
      ).catch(() => {});
      const socket = this.#sockets.get(clientId);
      this.#sockets.delete(clientId);
      socket?.ended({ code, reason });
    });
  }
}

/**
 * A client's CDP socket, as `response.webSocket` (Cloudflare's WebSocket):
 * `accept()`, then `send`, `close` and its events. Its frames travel
 * through its session's relay.
 */
class BrowserSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 1;
  readonly url = null;
  readonly protocol = '';
  readonly extensions = '';
  binaryType: 'arraybuffer' | 'blob' = 'arraybuffer';
  #accepted = false;
  #held: Event[] = [];
  readonly #relay: SessionRelay;
  readonly #clientId: string;

  constructor(relay: SessionRelay, clientId: string) {
    super();
    this.#relay = relay;
    this.#clientId = clientId;
    // What Chrome sends before `accept()` waits for it.
    relay.attach(clientId, this);
  }

  // Events wait for `accept()`, as an upgraded fetch's socket's do.
  override dispatchEvent(event: Event): boolean {
    if (!this.#accepted) {
      this.#held.push(event);
      return true;
    }
    const handler = (this as unknown as Record<string, unknown>)[
      `on${event.type}`
    ];
    if (typeof handler === 'function') handler.call(this, event);
    return super.dispatchEvent(event);
  }

  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onopen: ((event: Event) => void) | null = null;

  accept(): void {
    if (this.#accepted) return;
    this.#accepted = true;
    for (const event of this.#held.splice(0)) this.dispatchEvent(event);
  }

  /** A frame from Chrome (the relay's). */
  deliver(frame: Frame): void {
    if (this.readyState === BrowserSocket.CLOSED) return;
    this.dispatchEvent(
      new MessageEvent('message', {
        data: 't' in frame ? frame.t : fromBase64(frame.b).buffer,
      }),
    );
  }

  /** The socket's end (the relay's). */
  ended(closed: Closed, error?: unknown): void {
    if (this.readyState === BrowserSocket.CLOSED) return;
    // (A socket closing hears its own close.)
    if (error !== undefined)
      console.error(
        `browser client ${this.#clientId}: the session is unreachable:`,
        error,
      );
    this.readyState = BrowserSocket.CLOSED;
    if (error !== undefined)
      this.dispatchEvent(
        Object.assign(new Event('error'), {
          message: error instanceof Error ? error.message : String(error),
          error,
        }),
      );
    this.dispatchEvent(
      new CloseEvent('close', {
        code: closed.code,
        reason: closed.reason,
        wasClean: closed.code !== 1006,
      }),
    );
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== BrowserSocket.OPEN)
      throw new TypeError('the WebSocket is closed');
    this.#relay.send(
      this.#clientId,
      typeof data === 'string'
        ? { t: data }
        : {
            b: toBase64(
              data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
            ),
          },
    );
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState !== BrowserSocket.OPEN) return;
    this.readyState = BrowserSocket.CLOSING;
    this.#relay.close(this.#clientId, code, reason);
  }
}

/** A 101 response carrying the client's socket, as Workers' `fetch` answers an upgrade. */
function upgraded(socket: BrowserSocket): Response {
  const init: unknown = { status: 101, webSocket: socket };
  let response: Response;
  try {
    response = new Response(null, init as ResponseInit);
  } catch {
    // Bun's own Response refuses 101: one that says so, with the socket.
    response = new Response(null, { status: 200 });
    Object.defineProperty(response, 'status', { value: 101 });
  }
  if ((response as { webSocket?: unknown }).webSocket !== socket)
    Object.defineProperty(response, 'webSocket', {
      value: socket,
      enumerable: true,
    });
  return response;
}

export type BrowserBinding = ReturnType<typeof browserBinding>;

/** `env.BROWSER`: Cloudflare's browser binding over the registry and session cells. */
export function browserBinding(call: Call) {
  const registry = <K extends keyof RegistryMethods>(
    method: K,
    args: Parameters<RegistryMethods[K]>,
    options?: { deadlineMs?: number },
  ) =>
    call(
      { cell: BROWSER_RUN_CELL, key: REGISTRY_KEY },
      method,
      args,
      options,
    ) as ReturnType<RegistryMethods[K]>;
  const session =
    (sessionId: string) =>
    (method: string, args: unknown[], options?: { deadlineMs?: number }) =>
      call(
        { cell: BROWSER_SESSION_CELL, key: sessionId },
        method,
        args,
        options,
      );
  /**
   * A new session: the registry reserves it (limits counted there), then
   * its cell starts the browser. One that does not start ends at once.
   */
  async function reserveAndStart(
    keepAlive: number,
  ): Promise<{ sessionId: string } | Refusal> {
    // (Twice at most: a pool browser may have gone since the registry listed it.)
    for (let attempt = 0; ; attempt++) {
      const reserved = await registry('acquire', []);
      if (!('sessionId' in reserved)) return reserved;
      const { sessionId, warm, startTimeoutMs, refill } = reserved;
      // The pool's replacements start beside this acquisition.
      for (const id of refill)
        void session(id)('start', [id, null, startTimeoutMs], {
          deadlineMs: startTimeoutMs + 15_000,
        }).catch(async () => {
          await session(id)('closeSession', ['ChromiumCrashed']).catch(
            () => {},
          );
          await registry('ended', [id, 'ChromiumCrashed', Date.now()]).catch(
            () => {},
          );
        });
      if (warm) {
        const claimed = (await session(sessionId)('claim', [keepAlive]).catch(
          () => false,
        )) as boolean;
        if (claimed) return { sessionId };
        await registry('ended', [sessionId, 'ChromiumCrashed', Date.now()]);
        if (attempt === 0) continue;
        return {
          status: 500,
          body: 'Unable to start the browser: the warm browser it was given ended',
        };
      }
      try {
        await session(sessionId)(
          'start',
          [sessionId, keepAlive, startTimeoutMs],
          { deadlineMs: startTimeoutMs + 15_000 },
        );
      } catch (error) {
        await session(sessionId)('closeSession', ['ChromiumCrashed']).catch(
          () => {},
        );
        await registry('ended', [
          sessionId,
          'ChromiumCrashed',
          Date.now(),
        ]).catch(() => {});
        return {
          status: 500,
          body: `Unable to start the browser: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      return { sessionId };
    }
  }

  /** A new session, or Cloudflare's refusal as a response. */
  async function acquire(keepAlive: number): Promise<string | Response> {
    const answer = await reserveAndStart(keepAlive);
    if ('sessionId' in answer) return answer.sessionId;
    return textResponse(
      answer.status,
      answer.body,
      answer.retryAfter === undefined
        ? {}
        : { 'retry-after': String(answer.retryAfter) },
    );
  }

  // This process's relay to each session it holds sockets on.
  const relays = new Map<string, SessionRelay>();
  const relayTo = (sessionId: string) => {
    let relay = relays.get(sessionId);
    if (relay === undefined) {
      const made: SessionRelay = new SessionRelay(session(sessionId), () => {
        if (relays.get(sessionId) === made) relays.delete(sessionId);
      });
      relay = made;
      relays.set(sessionId, relay);
    }
    return relay;
  };

  /** A client of the session: the 101 with its socket, or the refusal. */
  async function connect(
    sessionId: string,
    target: string | null,
  ): Promise<Response> {
    const clientId = crypto.randomUUID();
    const relay = relayTo(sessionId);
    const opened = await relay.open(sessionId, clientId, target);
    if ('refused' in opened)
      return textResponse(opened.refused.status, opened.refused.body);
    return upgraded(new BrowserSocket(relay, clientId));
  }

  const debuggerUrl = (sessionId: string) =>
    `wss://browser.internal/v1/devtools/browser/${sessionId}`;

  async function fetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const wantsSocket =
      request.headers.get('upgrade')?.toLowerCase() === 'websocket';
    const query = url.searchParams;

    if (request.method === 'GET' && !wantsSocket) {
      if (path === '/v1/sessions')
        return jsonResponse({ sessions: await registry('sessions', []) });
      if (path === '/v1/history')
        return jsonResponse({ history: await registry('history', []) });
      if (path === '/v1/limits')
        return jsonResponse(await registry('limits', []));
    }

    if (path === '/v1/devtools/browser') {
      const browser = query.get('browser');
      if (browser !== null)
        return browser === 'kitesurf'
          ? textResponse(501, 'The kitesurf browser is not available on Cell')
          : invalid('Invalid input: expected "kitesurf"', ['query', 'browser']);
      const keepAlive = keepAliveOf(query.get('keep_alive'), [
        'query',
        'keep_alive',
      ]);
      if (keepAlive instanceof Response) return keepAlive;
      let body: { guardrails?: unknown } = {};
      if (request.method === 'POST' && request.body !== null) {
        const text = await request.text();
        if (text !== '')
          try {
            body = JSON.parse(text) as typeof body;
          } catch {
            return invalid('Invalid JSON', ['body']);
          }
      }
      const refusal = unsupported({
        recording: query.get('recording') ?? undefined,
        guardrails: body.guardrails,
      });
      if (refusal !== undefined) return textResponse(400, refusal);
      if (wantsSocket) {
        // Launch and connect in one: the session outlives this client.
        const sessionId = await acquire(keepAlive);
        if (sessionId instanceof Response) return sessionId;
        return connect(sessionId, null);
      }
      if (request.method !== 'POST') return textResponse(404, 'Not found');
      const sessionId = await acquire(keepAlive);
      if (sessionId instanceof Response) return sessionId;
      return jsonResponse({
        sessionId,
        webSocketDebuggerUrl: debuggerUrl(sessionId),
      });
    }

    const matched = /^\/v1\/devtools\/browser\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (matched !== null) {
      const sessionId = decodeURIComponent(matched[1] as string);
      const rest = matched[2];
      if (!UUID.test(sessionId))
        return invalid('Invalid UUID', ['params', 'session_id']);
      if (wantsSocket) {
        if (rest === undefined) return connect(sessionId, null);
        const page = /^page\/([^/]+)$/.exec(rest);
        if (page !== null)
          return connect(sessionId, decodeURIComponent(page[1] as string));
        return textResponse(404, 'Not found');
      }
      // The DevTools JSON endpoints, as the binding answers them on Cloudflare.
      const failures: Record<string, string> = {
        'json/version': 'Failed to get browser version: 404',
        'json/list': 'Failed to list targets: 404',
        json: 'Failed to list targets: 404',
        'json/protocol': 'Failed to get protocol: 404',
        'json/new': 'Failed to create new tab: 404',
      };
      const failure = rest === undefined ? undefined : failures[rest];
      if (failure !== undefined) return jsonResponse({ error: failure }, 404);
      return new Response(null, { status: 404 });
    }
    return textResponse(404, 'Not found');
  }

  /** The RPC form's options, checked as the fetch form checks its query. */
  function rpcKeepAlive(options: AcquireOptions | undefined): number {
    const refusal = unsupported(options ?? {});
    if (refusal !== undefined) throw bindingError(refusal, 400);
    const keepAlive = keepAliveOf(options?.keepAlive, ['keepAlive']);
    if (typeof keepAlive !== 'number')
      throw bindingError(
        'invalid keepAlive: a number from 10000 to 1200000',
        400,
      );
    return keepAlive;
  }

  async function rpcAcquire(options?: AcquireOptions) {
    const answer = await reserveAndStart(rpcKeepAlive(options));
    if ('sessionId' in answer)
      return {
        sessionId: answer.sessionId,
        webSocketDebuggerUrl: debuggerUrl(answer.sessionId),
      };
    throw bindingError(answer.body, answer.status);
  }

  /** A session-pinned Fetcher: its upgrades connect to that session. */
  const pinned = (sessionId: string) => ({
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const request = new Request(input, init);
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
        return fetch(request);
      const page = /\/page\/([^/]+)$/.exec(new URL(request.url).pathname);
      return connect(
        sessionId,
        page === null ? null : decodeURIComponent(page[1] as string),
      );
    },
  });

  async function devtoolsJson(sessionId: string, path: string, method = 'GET') {
    if (!UUID.test(sessionId)) throw bindingError('Invalid UUID', 400);
    const answer = (await session(sessionId)('devtools', [path, method])) as {
      status: number;
      body: string;
    } | null;
    if (answer === null || answer.status !== 200) return null;
    return JSON.parse(answer.body) as unknown;
  }
  type Target = {
    id: string;
    webSocketDebuggerUrl?: string;
    devtoolsFrontendUrl?: string;
  };
  const withUrls = (sessionId: string, target: Target) => {
    const { devtoolsFrontendUrl: _frontend, ...rest } = target;
    return {
      ...rest,
      webSocketDebuggerUrl: `${debuggerUrl(sessionId)}/page/${target.id}`,
    };
  };

  const devtools = {
    async getVersion(sessionId: string) {
      const version = (await devtoolsJson(
        sessionId,
        '/json/version',
      )) as Record<string, unknown> | null;
      if (version === null)
        throw bindingError('Failed to get browser version: 404', 404);
      return { ...version, webSocketDebuggerUrl: debuggerUrl(sessionId) };
    },
    async getProtocol(sessionId: string) {
      const protocol = await devtoolsJson(sessionId, '/json/protocol');
      if (protocol === null)
        throw bindingError('Failed to get protocol: 404', 404);
      return protocol;
    },
    async listTargets(sessionId: string) {
      const targets = (await devtoolsJson(sessionId, '/json/list')) as
        Target[] | null;
      if (targets === null)
        throw bindingError('Failed to list targets: 404', 404);
      return targets.map((target) => withUrls(sessionId, target));
    },
    async getTarget(sessionId: string, targetId: string) {
      const targets = (await devtoolsJson(sessionId, '/json/list')) as
        Target[] | null;
      const target = targets?.find((each) => each.id === targetId);
      if (target === undefined) throw bindingError('Target not found', 404);
      return withUrls(sessionId, target);
    },
    async newTarget(sessionId: string, url = 'about:blank') {
      const target = (await devtoolsJson(
        sessionId,
        `/json/new?${encodeURIComponent(url)}`,
        'PUT',
      )) as Target | null;
      if (target === null)
        throw bindingError('Failed to create new tab: 404', 404);
      return withUrls(sessionId, target);
    },
    async activateTarget(sessionId: string, targetId: string) {
      const answer = (await session(sessionId)('devtools', [
        `/json/activate/${encodeURIComponent(targetId)}`,
        'GET',
      ])) as { status: number; body: string } | null;
      if (answer === null || answer.status !== 200)
        throw bindingError('Failed to activate target: 404', 404);
      return { message: answer.body };
    },
    async closeTarget(sessionId: string, targetId: string) {
      const answer = (await session(sessionId)('devtools', [
        `/json/close/${encodeURIComponent(targetId)}`,
        'GET',
      ])) as { status: number; body: string } | null;
      if (answer === null || answer.status !== 200)
        throw bindingError('Failed to close target: 404', 404);
      return { message: answer.body };
    },
  };

  const notOnCell = (what: string) => () =>
    Promise.reject(bindingError(`${what} is not available on Cell`, 501));

  return {
    fetch,
    acquire: rpcAcquire,
    async launch(options?: AcquireOptions) {
      const { sessionId } = await rpcAcquire(options);
      return { sessionId, webSocket: pinned(sessionId) };
    },
    async connectSession(sessionId: string, options?: { targetId?: string }) {
      if (!UUID.test(sessionId)) throw bindingError('Invalid UUID', 400);
      const known = await registry('getSession', [sessionId]);
      if (known === null) throw bindingError('Session not found', 404);
      const fetcher = pinned(sessionId);
      if (options?.targetId === undefined)
        return { sessionId, webSocket: fetcher };
      const target = options.targetId;
      return {
        sessionId,
        webSocket: {
          fetch: (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            return request.headers.get('upgrade')?.toLowerCase() === 'websocket'
              ? connect(sessionId, target)
              : fetcher.fetch(request);
          },
        },
      };
    },
    async listSessions(options?: { limit?: number; offset?: number }) {
      const sessions = await registry('sessions', []);
      const offset = options?.offset ?? 0;
      return sessions.slice(
        offset,
        options?.limit === undefined ? undefined : offset + options.limit,
      );
    },
    history: (options?: { limit?: number; offset?: number }) =>
      registry('history', [options?.limit, options?.offset]),
    limits: () => registry('limits', []),
    async getSession(sessionId: string) {
      if (!UUID.test(sessionId)) throw bindingError('Invalid UUID', 400);
      const info = await registry('getSession', [sessionId]);
      if (info === null) throw bindingError('Session not found', 404);
      return { ...info, webSocketDebuggerUrl: debuggerUrl(sessionId) };
    },
    async closeSession(sessionId: string) {
      if (!UUID.test(sessionId)) throw bindingError('Invalid UUID', 400);
      const answer = await session(sessionId)('closeSession', []);
      if (answer === null) throw bindingError('Session not found', 404);
      return answer as { status: 'closed' };
    },
    get devtools() {
      return devtools;
    },
    quickAction: notOnCell('quickAction()'),
    script: notOnCell('script()'),
    getLiveView: notOnCell('getLiveView()'),
  };
}
