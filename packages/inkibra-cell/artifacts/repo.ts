// A repository is a cell (docs/artifacts.md). Its SQLite is the authority:
//
// - the repository's metadata, and its state while it is created, imported
//   or forked;
// - its refs, changed only by compare-and-swap against the values a push
//   was made against;
// - the pack log: one row per pack committed (its object-storage key, size
//   and SHA-256), rows a fork took from its parent, and `superseded_by` for
//   packs a compaction replaced;
// - its tokens (hashes, scope, expiry): git requests are authorised here,
//   and the container never sees a token;
// - the compaction lease and the push events.
//
// The cell's container runs real git (agent/agent.ts) on a bare repository
// that is only a cache of this state. A push lands there in a quarantine;
// its pack goes to object storage; then one transaction here swaps the refs,
// appends the pack row and the push event. Only once that is durable does
// the container hear the verdict (it is an output of the cell, held at the
// output gate) and git report success. A push is never half visible, and
// one acknowledged is never lost.

import { ArtifactsError, internalError, type Outcome, outcome } from './errors';
import { type Frame, frameJson, readFrames } from './frames';
import { contentType } from './mime';
import { packKey, type PackStore } from './packs';
import {
  MAX_FOLDER_ENTRIES,
  MAX_OBJECT_BYTES,
  maxPushBytes,
  PUSH_BYTES_HEADER,
  incompleteShallow,
  objectTooLarge,
  repositoryTooLarge,
  tooLargePush,
  tooManyEntries,
} from './receive';
import {
  mintToken,
  presentedToken,
  randomId,
  revocationTarget,
  tokenHash,
} from './tokens';
import {
  isHash,
  logOptions,
  normalizePath,
  repoOptions,
  validateHash,
  validateImport,
  validateRepoName,
  validateTtl,
} from './validate';

const ZERO = '0'.repeat(40);
/** How long a URL the cell signs for its container stays valid. */
const PRESIGN_S = 3600;
/** A repository confirms its registration this often, on use. */
const REGISTER_EVERY_MS = 24 * 60 * 60 * 1000;
/** The longest wait between retries of a registration. */
const REGISTER_RETRY_MAX_MS = 60 * 60 * 1000;
/** A body larger than this reaches the agent in parts of this size. */
const STAGE_PART = 8 * 1024 * 1024;

export type Row = Record<string, unknown>;
export type SqlStorage = {
  exec(query: string, ...bindings: unknown[]): { toArray(): Row[] };
};
export type RepoStorage = {
  readonly sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
};

/** The repository's container: requests to its agent, and its end. */
export type Agent = {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  destroy(): Promise<void>;
};

export type RepoPeers = {
  /** Another repository's cell (a fork's target). */
  repo(
    namespace: string,
    name: string,
  ): { adoptFork(args: AdoptFork): Promise<Outcome<CreateRepoResult>> };
  /** The namespace's index (list, the sweep). */
  index(namespace: string): {
    register(entry: IndexEntry): Promise<Outcome<null>>;
    unregister(name: string, id: string): Promise<unknown>;
  };
};

export type RepoHost = {
  storage: RepoStorage;
  agent: Agent;
  packs: PackStore;
  /** Object keys start with this (`artifacts/`). */
  packPrefix: string;
  /** The repository's git remote. */
  remote(namespace: string, name: string): string;
  peers: RepoPeers;
  /** Work that outlives the request that started it (a compaction). */
  waitUntil?(promise: Promise<unknown>): void;
  /** Packs through the node's cache instead of URLs the cell signs (attach-packs). */
  attached?: AttachedPacks;
  /**
   * Limits: the per-folder entries (Cloudflare's documented 100,000 unless
   * set, smaller for a test), and the operator's bound on a repository's
   * size (none unless set).
   */
  limits?: {
    folderEntries?: number;
    repositoryBytes?: number;
    /** The per-push limit (`ArtifactsSettings.maxPushBytes`); unset, `maxPushBytes()`. */
    pushBytes?: number;
  };
  /** Live packs past this many start a compaction (default 16). */
  compactAfter?: number;
  /** The cell's alarm: `alarm()` runs at `at` (a registration retried). */
  setAlarm?(at: number): Promise<void> | void;
};

export type CreateRepoResult = {
  id: string;
  name: string;
  description: string | null;
  defaultBranch: string;
  remote: string;
  token: string;
};

export type RepoInfo = {
  id: string;
  name: string;
  description: string | null;
  defaultBranch: string;
  createdAt: string;
  updatedAt: string;
  lastPushAt: string | null;
  source: string | null;
  readOnly: boolean;
  remote: string;
};

export type IndexEntry = { name: string; id: string; createdAt: string };

export type PackRow = {
  name: string;
  sha256: string;
  size: number;
  key: string;
  origin: string;
  /** The index's SHA-256 (rows from before the node attached packs have none). */
  idx_sha256: string | null;
};

/**
 * The node's pack cache (the containers track's attach-packs): packs and
 * their indexes linked read-only into the container's `mount`, fetched from
 * the repository's object store by key when the node lacks them; a
 * transaction's packs taken from the container's `outbox` and uploaded by
 * the node.
 */
export type AttachedPacks = {
  /** The paths inside the container. */
  mount: string;
  outbox: string;
  attach(
    files: readonly { sha256: string; name: string; key: string }[],
  ): Promise<{ cached: number; downloaded: number }>;
  adopt(
    name: string,
    options: { sha256: string; key: string },
  ): Promise<{ sha256: string; size: number }>;
};

export type AdoptFork = {
  namespace: string;
  name: string;
  options: ReturnType<typeof repoOptions>;
  source: string;
  refs: Record<string, string>;
  shallow: string[];
  packs: PackRow[];
};

/** Bytes across a cell call. */
export type WireBytes = { $bytes: string; type: string };

type Proposal = {
  updates: { ref: string; old: string; new: string }[];
  packs: { name: string; sha256: string; size: number; idxSha256?: string }[];
  largestObject?: number;
  /** Entries of the push's largest folder, when it has 1,000 or more (the agent counts those only). */
  largestFolder?: number;
  shallow?: string[];
  /** Shallow boundaries sent without their whole tree (the agent checks): the push is refused. */
  incompleteShallow?: string[];
  atomic?: boolean;
  branch?: string;
};

const now = () => new Date().toISOString();
/** A state generation: random, so no two states share one. */
const newGeneration = () => Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS repo (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    id TEXT NOT NULL, namespace TEXT NOT NULL, name TEXT NOT NULL,
    description TEXT, default_branch TEXT NOT NULL, read_only INTEGER NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_push_at TEXT,
    source TEXT, status TEXT NOT NULL, generation INTEGER NOT NULL)`,
  'CREATE TABLE IF NOT EXISTS refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS shallow (oid TEXT PRIMARY KEY)',
  `CREATE TABLE IF NOT EXISTS packs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, sha256 TEXT NOT NULL,
    size INTEGER NOT NULL, key TEXT NOT NULL UNIQUE, origin TEXT NOT NULL,
    added_at TEXT NOT NULL, superseded_by INTEGER)`,
  // Packs of an earlier incarnation (a deleted repository): still named, so restoring it finds them.
  `CREATE TABLE IF NOT EXISTS retired_packs (
    key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, retired_at TEXT NOT NULL, superseded INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL)`,
  'CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at INTEGER NOT NULL)',
];

type RepoRow = {
  id: string;
  namespace: string;
  name: string;
  description: string | null;
  default_branch: string;
  read_only: number;
  created_at: string;
  updated_at: string;
  last_push_at: string | null;
  source: string | null;
  status: 'importing' | 'ready';
  generation: number;
  /** When the namespace's index last confirmed this repository; null until it has. */
  registered_at: string | null;
};

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

export class RepoCell {
  readonly #host: RepoHost;
  readonly #sql: SqlStorage;
  /** An exclusive create or import this process is running. */
  #running: 'creating' | 'importing' | null = null;
  /** Registrations retried in a row (the alarm's backoff). */
  #registerAttempts = 0;

  constructor(host: RepoHost) {
    this.#host = host;
    this.#sql = host.storage.sql;
    for (const statement of SCHEMA) this.#sql.exec(statement);
    // Added for attach-packs: an index is attached by its own hash.
    if (
      !this.#sql
        .exec('PRAGMA table_info(packs)')
        .toArray()
        .some((column) => column.name === 'idx_sha256')
    )
      this.#sql.exec('ALTER TABLE packs ADD COLUMN idx_sha256 TEXT');
    // Added with registration before creation: a repository from before it
    // has none confirmed, and confirms on its alarm.
    if (
      !this.#sql
        .exec('PRAGMA table_info(repo)')
        .toArray()
        .some((column) => column.name === 'registered_at')
    )
      this.#sql.exec('ALTER TABLE repo ADD COLUMN registered_at TEXT');
    const repo = this.#repo();
    if (repo !== null && repo.registered_at === null)
      void this.#host.setAlarm?.(Date.now());
  }

  // ---- state -------------------------------------------------------------------

  #repo(): RepoRow | null {
    const row = this.#sql
      .exec('SELECT * FROM repo WHERE one = 1')
      .toArray()[0] as RepoRow | undefined;
    if (row === undefined) return null;
    // An import whose process ended never completes: the repository was never there.
    if (row.status === 'importing' && this.#running !== 'importing') {
      this.#wipe();
      return null;
    }
    return row;
  }

  /** The repository, or NOT_FOUND (also for a handle of an earlier repository of the name). */
  #require(name: string, expectedId?: string): RepoRow {
    const repo = this.#repo();
    if (repo === null || (expectedId !== undefined && repo.id !== expectedId))
      throw new ArtifactsError('NOT_FOUND', `Repository not found: ${name}.`);
    return repo;
  }

  #refs(): Record<string, string> {
    return Object.fromEntries(
      this.#sql
        .exec('SELECT name, oid FROM refs ORDER BY name')
        .toArray()
        .map((row) => [row.name, row.oid]),
    ) as Record<string, string>;
  }

  #livePacks(): PackRow[] {
    return this.#sql
      .exec(
        'SELECT name, sha256, size, key, origin, idx_sha256 FROM packs WHERE superseded_by IS NULL ORDER BY seq',
      )
      .toArray() as PackRow[];
  }

  #shallow(): string[] {
    return this.#sql
      .exec('SELECT oid FROM shallow ORDER BY oid')
      .toArray()
      .map((row) => row.oid as string);
  }

  #event(kind: string, detail: unknown): void {
    this.#sql.exec(
      'INSERT INTO events (at, kind, detail) VALUES (?, ?, ?)',
      now(),
      kind,
      JSON.stringify(detail),
    );
  }

  #bump(): void {
    // A random one, not a count: a restore to an earlier version must never
    // meet a container that holds another history under the same number.
    this.#sql.exec(
      'UPDATE repo SET generation = ? WHERE one = 1',
      newGeneration(),
    );
  }

  #insertPack(
    pack: { name: string; sha256: string; size: number; idxSha256?: string },
    key: string,
    origin: string,
  ): void {
    this.#sql.exec(
      'INSERT INTO packs (name, sha256, size, key, origin, added_at, idx_sha256) VALUES (?, ?, ?, ?, ?, ?, ?)',
      pack.name,
      pack.sha256,
      pack.size,
      key,
      origin,
      now(),
      pack.idxSha256 ?? null,
    );
  }

  /** The repository's state leaves: its packs are retired (still named), everything else goes. */
  #wipe(): void {
    this.#host.storage.transactionSync(() => {
      const at = now();
      this.#sql.exec(
        `INSERT OR IGNORE INTO retired_packs (key, sha256, retired_at, superseded)
         SELECT key, sha256, ?, superseded_by IS NOT NULL FROM packs`,
        at,
      );
      for (const table of [
        'repo',
        'refs',
        'shallow',
        'packs',
        'tokens',
        'leases',
      ])
        this.#sql.exec(`DELETE FROM ${table}`);
    });
  }

  #token(scope: string, ttl: number) {
    const created = new Date();
    const expires = new Date(created.getTime() + ttl * 1000);
    const plaintext = mintToken(expires.getTime());
    const id = randomId();
    // Cloudflare keeps any scope but read as write.
    this.#sql.exec(
      'INSERT INTO tokens (id, hash, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      id,
      tokenHash(plaintext),
      scope === 'read' ? 'read' : 'write',
      created.toISOString(),
      expires.toISOString(),
    );
    return { id, plaintext, scope, expiresAt: expires.toISOString() };
  }

  #insertRepo(args: {
    namespace: string;
    name: string;
    options: ReturnType<typeof repoOptions>;
    source: string | null;
    status: RepoRow['status'];
    /** The identity it was registered under (`#registerFirst`). */
    registered: IndexEntry;
  }): RepoRow {
    const at = args.registered.createdAt;
    this.#sql.exec(
      `INSERT INTO repo (one, id, namespace, name, description, default_branch, read_only,
        created_at, updated_at, last_push_at, source, status, generation, registered_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      args.registered.id,
      args.namespace,
      args.name,
      args.options.description,
      args.options.defaultBranch,
      args.options.readOnly ? 1 : 0,
      at,
      at,
      args.source,
      args.status,
      newGeneration(),
      now(),
    );
    return this.#repo() as RepoRow;
  }

  #result(repo: RepoRow, token: string): CreateRepoResult {
    return {
      id: repo.id,
      name: repo.name,
      description: repo.description,
      defaultBranch: repo.default_branch,
      remote: this.#host.remote(repo.namespace, repo.name),
      token,
    };
  }

  #info(repo: RepoRow): RepoInfo {
    return {
      id: repo.id,
      name: repo.name,
      description: repo.description,
      defaultBranch: repo.default_branch,
      createdAt: repo.created_at,
      updatedAt: repo.updated_at,
      lastPushAt: repo.last_push_at,
      source: repo.source,
      readOnly: repo.read_only === 1,
      remote: this.#host.remote(repo.namespace, repo.name),
    };
  }

  /**
   * Registers a repository about to be made in its namespace's index, before
   * anything of it exists (a row, a pack upload): the sweep finds every
   * repository there. A registration that fails fails the call, which leaves
   * nothing behind.
   */
  async #registerFirst(namespace: string, name: string): Promise<IndexEntry> {
    const entry: IndexEntry = { name, id: randomId(), createdAt: now() };
    let answer: Outcome<null>;
    try {
      answer = await this.#host.peers.index(namespace).register(entry);
    } catch (error) {
      console.error('artifacts: registering', name, error);
      throw internalError();
    }
    if (!('ok' in answer)) {
      console.error('artifacts: registering', name, answer);
      throw internalError();
    }
    return entry;
  }

  /** Taken back: a registration whose repository was not made after all. */
  #unregisterQuietly(namespace: string, entry: IndexEntry): void {
    const undone = this.#host.peers
      .index(namespace)
      .unregister(entry.name, entry.id)
      .catch(() => undefined);
    this.#host.waitUntil?.(undone);
  }

  /**
   * Registers this repository again (idempotent): the backstop for an index
   * that lost it. A failure is retried on the alarm, backing off.
   */
  async #confirm(): Promise<boolean> {
    const repo = this.#repo();
    if (repo === null) return false;
    let confirmed = false;
    try {
      const answer = await this.#host.peers.index(repo.namespace).register({
        name: repo.name,
        id: repo.id,
        createdAt: repo.created_at,
      });
      confirmed = 'ok' in answer;
    } catch {}
    if (confirmed) {
      this.#registerAttempts = 0;
      this.#sql.exec(
        'UPDATE repo SET registered_at = ? WHERE one = 1 AND id = ?',
        now(),
        repo.id,
      );
      return true;
    }
    // Not confirmed: the alarm tries again until it is.
    this.#sql.exec('UPDATE repo SET registered_at = NULL WHERE one = 1');
    this.#registerAttempts++;
    const backoff = Math.min(
      REGISTER_RETRY_MAX_MS,
      1_000 * 2 ** Math.min(this.#registerAttempts, 20),
    );
    await this.#host.setAlarm?.(Date.now() + backoff);
    return false;
  }

  /** The cell's alarm: a registration not yet confirmed is tried again. */
  async alarm(): Promise<void> {
    const repo = this.#repo();
    if (repo !== null && repo.registered_at === null) await this.#confirm();
  }

  /** The sweep's call, for a repository it found naming packs the index does not list: register again. */
  confirmRegistration(): Promise<Outcome<boolean>> {
    return outcome(() => this.#confirm());
  }

  /** On a repository's use: confirmed again once a day, beside the request. */
  #reconfirmIfStale(): void {
    const repo = this.#repo();
    if (repo === null || repo.status !== 'ready') return;
    if (
      repo.registered_at !== null &&
      Date.parse(repo.registered_at) > Date.now() - REGISTER_EVERY_MS
    )
      return;
    const confirming = this.#confirm().catch(() => false);
    this.#host.waitUntil?.(confirming);
  }

  // ---- the namespace's calls ----------------------------------------------------

  create(
    namespace: string,
    name: string,
    options: unknown,
  ): Promise<Outcome<CreateRepoResult>> {
    return outcome(async () => {
      validateRepoName(name);
      const resolved = repoOptions(options);
      if (this.#running !== null || this.#repo() !== null)
        throw new ArtifactsError(
          'ALREADY_EXISTS',
          `repo already exists: ${name}`,
        );
      this.#running = 'creating';
      try {
        const registered = await this.#registerFirst(namespace, name);
        const result = this.#host.storage.transactionSync(() => {
          const repo = this.#insertRepo({
            namespace,
            name,
            options: resolved,
            source: null,
            status: 'ready',
            registered,
          });
          const token = this.#token('write', 86_400);
          this.#event('created', { id: repo.id });
          return { repo, token };
        });
        return this.#result(result.repo, result.token.plaintext);
      } finally {
        this.#running = null;
      }
    });
  }

  /** `get()`: the repository's id, for the handle; refused while it is imported or forked. */
  open(name: string): Promise<Outcome<{ id: string }>> {
    return outcome(() => {
      validateRepoName(name);
      const repo = this.#require(name);
      if (repo.status === 'importing')
        throw new ArtifactsError(
          'IMPORT_IN_PROGRESS',
          `Repository ${name} is still being imported.`,
        );
      return { id: repo.id };
    });
  }

  /** `delete()`: true when there was a repository. Its packs stay named (retired) for restores and the sweep. */
  remove(name: string): Promise<Outcome<boolean>> {
    return outcome(async () => {
      validateRepoName(name);
      const repo = this.#repo();
      if (repo === null) return false;
      this.#wipe();
      this.#host.storage.transactionSync(() =>
        this.#event('deleted', { id: repo.id }),
      );
      await this.#host.peers
        .index(repo.namespace)
        .unregister(repo.name, repo.id);
      await this.#host.agent.destroy().catch(() => undefined);
      return true;
    });
  }

  /** `list()`'s row for this repository. */
  listing(
    id: string,
  ): Promise<
    Outcome<(RepoInfo & { status: string; jurisdiction: string }) | null>
  > {
    return outcome(() => {
      const repo = this.#repo();
      if (repo === null || repo.id !== id) return null;
      return {
        ...this.#info(repo),
        status: repo.status === 'importing' ? 'importing' : 'ready',
        jurisdiction: 'unrestricted',
      };
    });
  }

  /** Every object key this repository names: live and superseded packs, and retired ones (the sweep keeps them all). */
  namedPacks(): Promise<Outcome<string[]>> {
    return outcome(() =>
      this.#sql
        .exec('SELECT key FROM packs UNION SELECT key FROM retired_packs')
        .toArray()
        .map((row) => row.key as string),
    );
  }

  // ---- compaction ---------------------------------------------------------------------

  #maybeCompact(): void {
    const live = Number(
      this.#sql
        .exec('SELECT count(*) AS n FROM packs WHERE superseded_by IS NULL')
        .toArray()[0]?.n ?? 0,
    );
    if (live <= (this.#host.compactAfter ?? 16)) return;
    const running = this.compact().then((answer) => {
      if (!('ok' in answer)) console.error('artifacts compaction:', answer);
    });
    this.#host.waitUntil?.(running);
  }

  /**
   * Packs a repository into one: the lease holder has the container write
   * a pack of every object the live packs hold, uploads it, and commits it
   * with the rows it replaces marked `superseded_by`. A push that commits
   * meanwhile keeps its own row live. Superseded packs stay named (and in
   * object storage) while retained history may name them.
   */
  compact(holder: string = crypto.randomUUID(), leaseMs = 10 * 60_000) {
    return outcome(async () => {
      const repo = this.#repo();
      if (repo === null)
        throw new ArtifactsError('NOT_FOUND', 'Repository not found.');
      const taken = this.#host.storage.transactionSync(() => {
        const lease = this.#sql
          .exec(
            "SELECT holder, expires_at FROM leases WHERE name = 'compaction'",
          )
          .toArray()[0];
        if (
          lease !== undefined &&
          Number(lease.expires_at) > Date.now() &&
          lease.holder !== holder
        )
          return null;
        this.#sql.exec(
          `INSERT INTO leases (name, holder, expires_at) VALUES ('compaction', ?, ?)
           ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at`,
          holder,
          Date.now() + leaseMs,
        );
        const live = this.#sql
          .exec(
            'SELECT max(seq) AS last, count(*) AS n FROM packs WHERE superseded_by IS NULL',
          )
          .toArray()[0];
        return { last: Number(live?.last ?? 0), count: Number(live?.n ?? 0) };
      });
      if (taken === null) return { compacted: false, reason: 'leased' };
      try {
        if (taken.count < 2)
          return { compacted: false, reason: 'nothing to compact' };
        const txn = crypto.randomUUID();
        const response = await this.#agentCall(`/repack?txn=${txn}`, {
          method: 'POST',
        });
        let superseded = 0;
        await this.#transaction(response, {
          txn,
          onProposal: (proposal, keys) =>
            this.#host.storage.transactionSync(() => {
              const lease = this.#sql
                .exec("SELECT holder FROM leases WHERE name = 'compaction'")
                .toArray()[0];
              // A holder whose lease passed to another commits nothing.
              if (lease?.holder !== holder) return { $repack: 'lease lost' };
              const pack = proposal.packs[0];
              if (pack === undefined) return { $repack: 'no pack' };
              this.#insertPack(pack, keys[pack.name] as string, repo.id);
              const seq = Number(
                this.#sql.exec('SELECT last_insert_rowid() AS seq').toArray()[0]
                  ?.seq,
              );
              this.#sql.exec(
                'UPDATE packs SET superseded_by = ? WHERE superseded_by IS NULL AND seq <= ? AND seq <> ?',
                seq,
                taken.last,
                seq,
              );
              superseded = taken.count;
              this.#bump();
              this.#event('compacted', {
                pack: keys[pack.name],
                superseded: taken.count,
              });
              return { $repack: null };
            }),
        });
        return { compacted: superseded > 0, superseded };
      } finally {
        this.#host.storage.transactionSync(() =>
          this.#sql.exec(
            "DELETE FROM leases WHERE name = 'compaction' AND holder = ?",
            holder,
          ),
        );
      }
    });
  }

  // ---- import -------------------------------------------------------------------------

  importRepo(
    namespace: string,
    params: unknown,
  ): Promise<Outcome<CreateRepoResult>> {
    return outcome(async () => {
      const { url, branch, depth, name, options } = validateImport(params);
      const publicUrl = new URL(url.href);
      publicUrl.username = '';
      publicUrl.password = '';
      publicUrl.search = '';
      publicUrl.hash = '';
      if (this.#running !== null || this.#repo() !== null)
        throw new ArtifactsError(
          'ALREADY_EXISTS',
          `repo already exists: ${name}`,
        );
      this.#running = 'importing';
      // Registered before anything is uploaded; taken back if the import fails.
      const registered = await this.#registerFirst(namespace, name).catch(
        (error: unknown) => {
          this.#running = null;
          throw error;
        },
      );
      try {
        this.#host.storage.transactionSync(() =>
          this.#insertRepo({
            namespace,
            name,
            options,
            source: `git:${publicUrl.href}`,
            status: 'importing',
            registered,
          }),
        );
        const txn = crypto.randomUUID();
        const response = await this.#agentCall(`/import?txn=${txn}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: url.href, branch, depth }),
        });
        let token: string | undefined;
        await this.#transaction(response, {
          txn,
          onProposal: (proposal, keys) => {
            const accepted = this.#host.storage.transactionSync(() => {
              const ref = proposal.updates[0];
              if (ref === undefined)
                throw new Error('an import with no branch');
              this.#sql.exec(
                'INSERT INTO refs (name, oid) VALUES (?, ?)',
                ref.ref,
                ref.new,
              );
              for (const oid of proposal.shallow ?? [])
                this.#sql.exec(
                  'INSERT OR IGNORE INTO shallow (oid) VALUES (?)',
                  oid,
                );
              const id = (this.#repo() as RepoRow).id;
              for (const pack of proposal.packs)
                this.#insertPack(pack, keys[pack.name] as string, id);
              this.#bump();
              this.#sql.exec(
                "UPDATE repo SET status = 'ready', default_branch = ?, updated_at = ? WHERE one = 1",
                proposal.branch ?? options.defaultBranch,
                now(),
              );
              token = this.#token('write', 86_400).plaintext;
              this.#event('imported', {
                url: publicUrl.href,
                branch: proposal.branch,
                ref: ref.new,
              });
              return { [ref.ref]: null };
            });
            return accepted;
          },
          failure: (failure) => {
            throw new ArtifactsError(failure.code as never, failure.message);
          },
        });
        const repo = this.#repo();
        if (repo === null || token === undefined)
          throw new Error('the import ended without its branch');
        this.#running = null;
        return this.#result(repo, token);
      } catch (error) {
        this.#running = null;
        this.#wipe();
        this.#unregisterQuietly(namespace, registered);
        throw error;
      } finally {
        this.#running = null;
      }
    });
  }

  // ---- fork ---------------------------------------------------------------------------

  fork(
    name: string,
    expectedId: string,
    target: string,
    options: unknown,
  ): Promise<Outcome<CreateRepoResult>> {
    return outcome(async () => {
      const repo = this.#require(name, expectedId);
      validateRepoName(target);
      const resolved = repoOptions(options);
      // (Read here and handed over: any number of forks may run at once, and
      // a pack they name stays named by this repository, deleted or not.)
      const head = `refs/heads/${repo.default_branch}`;
      const refs = this.#refs();
      const taken = resolved.defaultBranchOnly
        ? Object.fromEntries(
            Object.entries(refs).filter(([ref]) => ref === head),
          )
        : refs;
      const answer = await this.#host.peers
        .repo(repo.namespace, target)
        .adoptFork({
          namespace: repo.namespace,
          name: target,
          options: { ...resolved, defaultBranch: repo.default_branch },
          source: `artifacts:${repo.namespace}/${repo.name}`,
          refs: taken,
          shallow: this.#shallow(),
          packs: this.#livePacks(),
        });
      if ('ok' in answer) return answer.value;
      const failure = answer.$artifactsError;
      throw new ArtifactsError(failure.code, failure.message);
    });
  }

  /** A fork's target: the parent's refs and pack rows, no pack copied. */
  adoptFork(args: AdoptFork): Promise<Outcome<CreateRepoResult>> {
    return outcome(async () => {
      validateRepoName(args.name);
      if (this.#running !== null || this.#repo() !== null)
        throw new ArtifactsError(
          'ALREADY_EXISTS',
          `repo already exists: ${args.name}`,
        );
      this.#running = 'creating';
      let registered: IndexEntry;
      try {
        registered = await this.#registerFirst(args.namespace, args.name);
      } finally {
        this.#running = null;
      }
      const result = this.#host.storage.transactionSync(() => {
        if (this.#repo() !== null)
          throw new ArtifactsError(
            'ALREADY_EXISTS',
            `repo already exists: ${args.name}`,
          );
        const repo = this.#insertRepo({
          namespace: args.namespace,
          name: args.name,
          options: args.options,
          source: args.source,
          status: 'ready',
          registered,
        });
        for (const [ref, oid] of Object.entries(args.refs))
          this.#sql.exec(
            'INSERT INTO refs (name, oid) VALUES (?, ?)',
            ref,
            oid,
          );
        for (const oid of args.shallow)
          this.#sql.exec('INSERT OR IGNORE INTO shallow (oid) VALUES (?)', oid);
        for (const pack of args.packs)
          this.#sql.exec(
            'INSERT OR IGNORE INTO packs (name, sha256, size, key, origin, added_at, idx_sha256) VALUES (?, ?, ?, ?, ?, ?, ?)',
            pack.name,
            pack.sha256,
            pack.size,
            pack.key,
            pack.origin,
            now(),
            pack.idx_sha256 ?? null,
          );
        const token = this.#token('write', 86_400);
        this.#event('forked', { source: args.source });
        return { repo, token };
      });
      return this.#result(result.repo, result.token.plaintext);
    });
  }

  // ---- a handle's calls ---------------------------------------------------------------

  info(name: string, id: string): Promise<Outcome<RepoInfo>> {
    return outcome(() => this.#info(this.#require(name, id)));
  }

  createToken(name: string, id: string, scope: unknown, ttl: unknown) {
    return outcome(() => {
      this.#require(name, id);
      const seconds = validateTtl(ttl);
      const named =
        scope === undefined || scope === null ? 'write' : String(scope);
      return this.#host.storage.transactionSync(() =>
        this.#token(named, seconds),
      );
    });
  }

  listTokens(name: string, id: string) {
    return outcome(() => {
      this.#require(name, id);
      const tokens = this.#sql
        .exec(
          `SELECT id, scope, created_at, expires_at FROM tokens
           WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, rowid DESC`,
          now(),
        )
        .toArray()
        .map((row) => ({
          id: row.id as string,
          scope: row.scope as 'read' | 'write',
          state: 'active' as const,
          createdAt: row.created_at as string,
          expiresAt: row.expires_at as string,
        }));
      return { tokens, total: tokens.length };
    });
  }

  revokeToken(name: string, id: string, tokenOrId: unknown) {
    return outcome(() => {
      this.#require(name, id);
      const target = revocationTarget(tokenOrId);
      const row = (
        'id' in target
          ? this.#sql.exec(
              'SELECT id, revoked_at FROM tokens WHERE id = ?',
              target.id,
            )
          : this.#sql.exec(
              'SELECT id, revoked_at FROM tokens WHERE hash = ?',
              target.hash,
            )
      ).toArray()[0];
      if (row === undefined) return false;
      if (row.revoked_at === null)
        this.#sql.exec(
          'UPDATE tokens SET revoked_at = ? WHERE id = ?',
          now(),
          row.id,
        );
      return true;
    });
  }

  readBlob(name: string, id: string, hash: unknown) {
    return outcome(async () => {
      this.#require(name, id);
      validateHash(hash);
      return this.#readBytes({ op: 'blob', oid: hash }, () => '');
    });
  }

  readTree(name: string, id: string, hash: unknown) {
    return outcome(async () => {
      this.#require(name, id);
      validateHash(hash);
      return this.#readJson({ op: 'tree', oid: hash });
    });
  }

  readCommit(name: string, id: string, hash: unknown) {
    return outcome(async () => {
      this.#require(name, id);
      validateHash(hash);
      return this.#readJson({ op: 'commit', oid: hash });
    });
  }

  readFile(name: string, id: string, args: unknown) {
    return outcome(async () => {
      const repo = this.#require(name, id);
      const { ref, path } = (args ?? {}) as { ref?: unknown; path?: unknown };
      if (typeof ref !== 'string' || ref === '')
        throw new ArtifactsError('INVALID_INPUT', 'Invalid ref: ref required.');
      if (typeof path !== 'string' || path === '')
        throw new ArtifactsError(
          'INVALID_INPUT',
          'Invalid path: path required.',
        );
      const normalized = normalizePath(path);
      const oid = this.#resolve(repo, ref);
      if (normalized === null || oid === null) return null;
      return this.#readBytes({ op: 'file', oid, path: normalized }, (bytes) =>
        contentType(normalized, bytes),
      );
    });
  }

  log(name: string, id: string, options: unknown) {
    return outcome(async () => {
      const repo = this.#require(name, id);
      const { ref, limit, offset } = logOptions(options);
      const oid = this.#resolve(repo, ref);
      if (oid === null || limit === 0) return [];
      return this.#readJson({ op: 'log', oid, limit, offset });
    });
  }

  /**
   * A ref as Cloudflare resolves one: none is the default branch, a full
   * commit id is itself, a name is a branch or else a tag. `HEAD`, full ref
   * names and abbreviated ids resolve to nothing.
   */
  #resolve(repo: RepoRow, ref: string | null): string | null {
    const refs = this.#refs();
    if (ref === null) return refs[`refs/heads/${repo.default_branch}`] ?? null;
    if (isHash(ref)) return ref;
    return refs[`refs/heads/${ref}`] ?? refs[`refs/tags/${ref}`] ?? null;
  }

  async #read(body: Record<string, unknown>): Promise<Response> {
    const response = await this.#agentCall('/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status === 413)
      throw new ArtifactsError(
        'MEMORY_LIMIT',
        'The object is too large to read through the binding.',
      );
    if (!response.ok)
      throw new Error(
        `agent read: ${response.status} ${await response.text()}`,
      );
    return response;
  }

  async #readJson(body: Record<string, unknown>): Promise<unknown> {
    return (await this.#read(body)).json();
  }

  async #readBytes(
    body: Record<string, unknown>,
    type: (bytes: Uint8Array) => string,
  ): Promise<WireBytes | null> {
    const response = await this.#read(body);
    if (response.headers.get('content-type')?.startsWith('application/json'))
      return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { $bytes: toBase64(bytes), type: type(bytes) };
  }

  // ---- the container ----------------------------------------------------------------

  #syncedGeneration = -1;

  /**
   * The state the agent syncs to. With the node's pack cache, every live
   * pack with a known index hash is attached first (linked into the mount,
   * fetched by the node when it lacks it); the rest go by signed URL.
   */
  async #state(repo: RepoRow) {
    const attached = this.#host.attached;
    const live = this.#livePacks();
    const linked =
      attached === undefined
        ? []
        : live.filter((pack) => pack.idx_sha256 !== null);
    if (attached !== undefined && linked.length > 0) {
      const report = await attached.attach(
        linked.flatMap((pack) => [
          {
            sha256: pack.sha256,
            name: `pack/pack-${pack.name}.pack`,
            key: `${pack.key}.pack`,
          },
          {
            sha256: pack.idx_sha256 as string,
            name: `pack/pack-${pack.name}.idx`,
            key: `${pack.key}.idx`,
          },
        ]),
      );
      if (report.downloaded > 0)
        this.#host.storage.transactionSync(() =>
          this.#event('attached', {
            cached: report.cached,
            downloaded: report.downloaded,
          }),
        );
      this.#attachReport = report;
    }
    return {
      generation: repo.generation,
      head: `refs/heads/${repo.default_branch}`,
      refs: this.#refs(),
      shallow: this.#shallow(),
      ...(attached === undefined ? {} : { alternates: attached.mount }),
      packs: await Promise.all(
        live.map(async (pack) =>
          attached !== undefined && pack.idx_sha256 !== null
            ? { name: pack.name, sha256: pack.sha256, attached: true }
            : {
                name: pack.name,
                sha256: pack.sha256,
                get: await this.#host.packs.presign(
                  'GET',
                  `${pack.key}.pack`,
                  PRESIGN_S,
                ),
                idx: await this.#host.packs.presign(
                  'GET',
                  `${pack.key}.idx`,
                  PRESIGN_S,
                ),
              },
        ),
      ),
    };
  }

  /** What the last attach found in the node's cache (for tests and events). */
  #attachReport: { cached: number; downloaded: number } | null = null;
  lastAttach() {
    return this.#attachReport;
  }

  async #sync(): Promise<void> {
    const repo = this.#repo();
    if (repo === null)
      throw new ArtifactsError('NOT_FOUND', 'Repository not found.');
    const state = await this.#state(repo);
    const response = await this.#host.agent.fetch('/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(state),
    });
    if (!response.ok)
      throw new Error(
        `agent sync: ${response.status} ${await response.text()}`,
      );
    await response.arrayBuffer();
    this.#syncedGeneration = state.generation;
  }

  /** A request to the agent at this repository's state: synced first when the agent holds another. */
  async #agentCall(
    path: string,
    init: RequestInit,
    stage?: { headers: Headers; body: Uint8Array<ArrayBuffer> },
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const repo = this.#repo();
      if (repo === null)
        throw new ArtifactsError('NOT_FOUND', 'Repository not found.');
      if (this.#syncedGeneration !== repo.generation) await this.#sync();
      const prepared =
        stage === undefined
          ? { headers: new Headers(init.headers), body: init.body }
          : await this.#staged(stage.headers, stage.body);
      const headers = new Headers(prepared.headers);
      headers.set('x-artifacts-generation', String(repo.generation));
      const response = await this.#host.agent.fetch(path, {
        ...init,
        headers,
        body: prepared.body,
      });
      if (response.status !== 409 || attempt > 1) return response;
      await response.arrayBuffer();
      this.#syncedGeneration = -1;
    }
  }

  /**
   * A transaction the agent proposes (a push, an import, a compaction):
   * its packs uploaded, then `decide` commits here, then the verdicts go
   * back (after the commit is durable: an output of the cell). Git's own
   * output frames go to `output`.
   */
  async #transaction(
    response: Response,
    handlers: {
      onProposal: (
        proposal: Proposal,
        keys: Record<string, string>,
      ) => Record<string, string | null>;
      precheck?: (proposal: Proposal) => Record<string, string | null> | null;
      output?: (bytes: Uint8Array) => void;
      failure?: (failure: { code: string; message: string }) => never;
      txn?: string;
    },
  ): Promise<void> {
    if (!response.ok || response.body === null)
      throw new Error(`agent: ${response.status} ${await response.text()}`);
    const txn = handlers.txn ?? response.headers.get('x-artifacts-txn');
    for await (const frame of readFrames(
      response.body,
    ) as AsyncGenerator<Frame>) {
      if (frame.type === 'G') handlers.output?.(frame.payload);
      else if (frame.type === 'P') {
        const proposal = frameJson<Proposal>(frame);
        const decide = async (body: unknown) => {
          const answer = await this.#host.agent.fetch(`/decide/${txn}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          if (!answer.ok)
            throw new Error(
              `agent decide: ${answer.status} ${await answer.text()}`,
            );
          await answer.arrayBuffer();
        };
        const early = handlers.precheck?.(proposal) ?? null;
        if (early !== null) {
          await decide({ results: early });
          continue;
        }
        const repo = this.#repo();
        if (repo === null)
          throw new ArtifactsError('NOT_FOUND', 'Repository not found.');
        // Each upload has a key of its own: a sweep of an unnamed copy never races it.
        const keys: Record<string, string> = {};
        const upload: Record<string, { pack: string; idx: string }> = {};
        for (const pack of proposal.packs) {
          const key = packKey(
            this.#host.packPrefix,
            repo.namespace,
            pack.sha256,
            repo.name,
            crypto.randomUUID(),
          );
          keys[pack.name] = key;
          // URLs the container uploads to itself: only when the node does
          // not take the packs (attached).
          if (this.#host.attached === undefined)
            upload[pack.name] = {
              pack: await this.#host.packs.presign(
                'PUT',
                `${key}.pack`,
                PRESIGN_S,
              ),
              idx: await this.#host.packs.presign(
                'PUT',
                `${key}.idx`,
                PRESIGN_S,
              ),
            };
        }
        const attached = this.#host.attached;
        if (proposal.packs.length > 0 && attached !== undefined) {
          // The node takes the packs from the container's outbox, into its
          // cache and the repository's object store, durable before the commit.
          const answer = await this.#host.agent.fetch(`/decide/${txn}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              outbox: { dir: attached.outbox, prefix: txn },
            }),
          });
          if (!answer.ok)
            throw new Error(
              `agent outbox: ${answer.status} ${await answer.text()}`,
            );
          const { files } = (await answer.json()) as {
            files: Record<string, { pack: string; idx: string }>;
          };
          try {
            for (const pack of proposal.packs) {
              const file = files[pack.name];
              if (file === undefined || pack.idxSha256 === undefined)
                throw new Error(
                  `the agent did not hand over pack ${pack.name}`,
                );
              await attached.adopt(file.pack, {
                sha256: pack.sha256,
                key: `${keys[pack.name]}.pack`,
              });
              await attached.adopt(file.idx, {
                sha256: pack.idxSha256,
                key: `${keys[pack.name]}.idx`,
              });
            }
          } catch (error) {
            // Not taken: the push is refused (the hook let go), and the
            // container replaced. An engine that stops answering for one
            // container fails every adoption from it (Docker Desktop
            // wedged a container's execs for good), and the next push
            // should not meet it again; a new container attaches the
            // repository's packs from the node's cache.
            await decide({
              results: Object.fromEntries(
                proposal.updates.map((u) => [u.ref, 'failed']),
              ),
            }).catch(() => undefined);
            await this.#host.agent.destroy().catch(() => undefined);
            throw error;
          }
        } else if (proposal.packs.length > 0) await decide({ upload });
        let results: Record<string, string | null>;
        try {
          results = handlers.onProposal(proposal, keys);
        } catch (error) {
          // Refused after all: the agent drops the quarantine.
          await decide({
            results: Object.fromEntries(
              proposal.updates.map((u) => [u.ref, 'failed']),
            ),
          }).catch(() => undefined);
          throw error;
        }
        // Leaves the cell only once the commit is durable.
        await decide({ results });
        // Each committed pack is marked in object storage, which a restore
        // of this cell to an earlier version does not roll back: the sweep
        // keeps a marked pack while retained history may name it.
        const offered = Object.values(keys);
        if (offered.length > 0) {
          const committed = this.#sql
            .exec(
              `SELECT key FROM packs WHERE key IN (${offered.map(() => '?').join(', ')})`,
              ...offered,
            )
            .toArray()
            .map((row) => row.key as string);
          // Beside the push, never in its way: the report git waits for
          // does not wait for object storage (a marker that took its time,
          // or failed, used to hold back the report-status of a committed
          // push, until the client or the call gave up).
          this.#markLater(committed);
        }
      } else if (frame.type === 'X') {
        const end = frameJson<{
          code?: number;
          error?: string;
          failure?: { code: string; message: string };
        }>(frame);
        if (end.failure !== undefined && handlers.failure !== undefined)
          handlers.failure(end.failure);
        if (end.error !== undefined) throw new Error(`agent: ${end.error}`);
      }
    }
  }

  /** Writes the `.committed` markers of `keys`, retried, outside the push that committed them. */
  #markLater(keys: string[]): void {
    const marking = Promise.all(
      keys.map(async (key) => {
        for (let attempt = 1; ; attempt++) {
          try {
            await this.#host.packs.mark(key);
            return;
          } catch (error) {
            if (attempt >= 5) {
              console.error(`artifacts: marking ${key}:`, error);
              return;
            }
            await new Promise((resolve) =>
              setTimeout(resolve, 500 * 2 ** attempt),
            );
          }
        }
      }),
    );
    if (this.#host.waitUntil !== undefined) this.#host.waitUntil(marking);
    else void marking;
  }

  // ---- git over HTTP -----------------------------------------------------------------

  /** A git request, its path after `<repo>.git` (`/info/refs`, `/git-upload-pack`, `/git-receive-pack`). */
  async fetch(request: Request): Promise<Response> {
    try {
      return await this.#git(request);
    } catch (error) {
      console.error('artifacts git:', error);
      return new Response('Internal Server Error', { status: 500 });
    }
  }

  /**
   * A body for the agent: with the request, or (larger than a part) staged
   * in parts first, as the node carries a body to a container whole and up
   * to a size.
   */
  async #staged(
    headers: Headers,
    body: Uint8Array<ArrayBuffer>,
  ): Promise<{ headers: Headers; body?: Uint8Array<ArrayBuffer> }> {
    if (body.length <= STAGE_PART) return { headers, body };
    const id = crypto.randomUUID();
    for (let at = 0; at < body.length; at += STAGE_PART) {
      const answer = await this.#host.agent.fetch(`/stage/${id}`, {
        method: 'POST',
        body: body.slice(at, at + STAGE_PART),
      });
      if (!answer.ok)
        throw new Error(`agent stage: ${answer.status} ${await answer.text()}`);
      await answer.arrayBuffer();
    }
    const staged = new Headers(headers);
    staged.set('x-artifacts-staged', id);
    return { headers: staged };
  }

  async #git(request: Request): Promise<Response> {
    this.#reconfirmIfStale();
    const url = new URL(request.url);
    const path = url.pathname.replace(/^.*?\.git(?=\/|$)/, '');
    const service = url.searchParams.get('service');
    const discovery = request.method === 'GET' && path === '/info/refs';
    const pack =
      request.method === 'POST' &&
      (path === '/git-upload-pack' || path === '/git-receive-pack');
    if (!discovery && !pack) return new Response('Not found', { status: 404 });
    if (
      discovery &&
      service !== 'git-upload-pack' &&
      service !== 'git-receive-pack'
    )
      return new Response('Forbidden', { status: 403 });
    const token = presentedToken(request.headers.get('authorization'));
    if (token === null)
      return new Response('Authentication required', {
        status: 401,
        headers: {
          'www-authenticate': 'Basic realm="artifacts"',
          'cache-control': 'no-store',
        },
      });
    const repo = this.#repo();
    const held =
      repo === null || repo.status !== 'ready'
        ? undefined
        : (this.#sql
            .exec(
              'SELECT scope FROM tokens WHERE hash = ? AND revoked_at IS NULL AND expires_at > ?',
              tokenHash(token),
              now(),
            )
            .toArray()[0] as { scope: string } | undefined);
    if (repo === null || held === undefined)
      return new Response('Invalid or expired token', {
        status: 403,
        headers: { 'cache-control': 'no-store' },
      });
    const write =
      path === '/git-receive-pack' || service === 'git-receive-pack';
    if (write && held.scope !== 'write')
      return new Response('Insufficient permissions', {
        status: 403,
        headers: { 'cache-control': 'no-store' },
      });
    if (write && repo.read_only === 1)
      return new Response('Artifacts repository is read-only', {
        status: 403,
        headers: { 'cache-control': 'no-store' },
      });
    const forwarded = new Headers();
    for (const name of ['git-protocol', 'content-type', 'content-encoding'])
      if (request.headers.get(name) !== null)
        forwarded.set(name, request.headers.get(name) as string);
    if (discovery) {
      const answer = await this.#agentCall(`/info-refs?service=${service}`, {
        headers: forwarded,
      });
      if (!answer.ok)
        throw new Error(
          `agent info-refs: ${answer.status} ${await answer.text()}`,
        );
      return new Response(answer.body, {
        status: answer.status,
        headers: answer.headers,
      });
    }
    const body = new Uint8Array(await request.arrayBuffer());
    if (path === '/git-upload-pack') {
      const answer = await this.#agentCall(
        '/upload-pack',
        { method: 'POST' },
        { headers: forwarded, body },
      );
      return new Response(answer.body, {
        status: answer.status,
        headers: answer.headers,
      });
    }
    // Cloudflare's per-push limit: refused before git, in git's protocol.
    // The front door reads a push first (git-http.ts): one over the limit
    // arrives as its commands alone, with the bytes it sent.
    const declared = Number(request.headers.get(PUSH_BYTES_HEADER));
    const sent =
      Number.isSafeInteger(declared) && declared > body.length
        ? declared
        : body.length;
    const limit = this.#host.limits?.pushBytes ?? maxPushBytes();
    if (sent > limit)
      return new Response(tooLargePush(body, sent, limit), {
        headers: {
          'content-type': 'application/x-git-receive-pack-result',
          'cache-control': 'no-cache',
        },
      });
    return this.#receive(body, forwarded);
  }

  /** A push: receive-pack in the container, the commit point here. */
  async #receive(
    body: Uint8Array<ArrayBuffer>,
    headers: Headers,
  ): Promise<Response> {
    const txn = crypto.randomUUID();
    const answer = await this.#agentCall(
      `/receive-pack?txn=${txn}`,
      { method: 'POST' },
      { headers, body },
    );
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    // The client may go away mid-push: what it no longer reads is dropped,
    // and the transaction (its commit, the verdict the container waits for)
    // still runs to its end.
    let open = true;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel() {
        open = false;
      },
    });
    const send = (bytes: Uint8Array) => {
      if (!open) return;
      try {
        controller.enqueue(bytes);
      } catch {
        open = false;
      }
    };
    const stale = (proposal: Proposal): Record<string, string | null> => {
      const refs = this.#refs();
      const results: Record<string, string | null> = {};
      for (const update of proposal.updates)
        // A ref already where the push takes it is a push retried after it
        // committed (its answer lost): acknowledged again, not refused.
        results[update.ref] =
          (refs[update.ref] ?? ZERO) === update.old ||
          (refs[update.ref] ?? ZERO) === update.new
            ? null
            : 'stale ref';
      if (
        proposal.atomic &&
        Object.values(results).some((result) => result !== null)
      )
        for (const update of proposal.updates)
          results[update.ref] ??= 'atomic transaction failed';
      return results;
    };
    void this.#transaction(answer, {
      txn,
      output: send,
      precheck: (proposal) => {
        // Cloudflare's limits on a push: the pack is refused, nothing uploaded.
        const stored = Number(
          this.#sql
            .exec(
              'SELECT coalesce(sum(size), 0) AS bytes FROM packs WHERE superseded_by IS NULL',
            )
            .toArray()[0]?.bytes ?? 0,
        );
        const incoming = proposal.packs.reduce((n, pack) => n + pack.size, 0);
        // The operator's bound, when set (none by default: row 10).
        const repositoryBytes = this.#host.limits?.repositoryBytes;
        const refused =
          (proposal.incompleteShallow?.length ?? 0) > 0
            ? incompleteShallow(proposal.incompleteShallow ?? [])
            : (proposal.largestObject ?? 0) > MAX_OBJECT_BYTES
              ? objectTooLarge(proposal.largestObject ?? 0)
              : (proposal.largestFolder ?? 0) >
                  (this.#host.limits?.folderEntries ?? MAX_FOLDER_ENTRIES)
                ? tooManyEntries(
                    proposal.largestFolder ?? 0,
                    this.#host.limits?.folderEntries,
                  )
                : repositoryBytes !== undefined &&
                    incoming > 0 &&
                    stored + incoming > repositoryBytes
                  ? repositoryTooLarge(stored + incoming, repositoryBytes)
                  : null;
        if (refused !== null) {
          return {
            ...Object.fromEntries(
              proposal.updates.map((update) => [update.ref, refused.unpack]),
            ),
            $unpack: refused.unpack,
            $errors: refused.errors.join('\n'),
          };
        }
        const results = stale(proposal);
        return Object.values(results).some((result) => result === null)
          ? null
          : results;
      },
      onProposal: (proposal, keys) =>
        this.#host.storage.transactionSync(() => {
          // Again, inside the transaction: another push may have landed during the upload.
          const results = stale(proposal);
          const accepted = proposal.updates.filter(
            (update) => results[update.ref] === null,
          );
          if (accepted.length === 0) return results;
          for (const update of accepted) {
            if (update.new === ZERO)
              this.#sql.exec('DELETE FROM refs WHERE name = ?', update.ref);
            else
              this.#sql.exec(
                'INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid',
                update.ref,
                update.new,
              );
          }
          for (const pack of proposal.packs)
            this.#insertPack(
              pack,
              keys[pack.name] as string,
              (this.#repo() as RepoRow).id,
            );
          // The history the push cut off below its commits (a shallow clone's,
          // or a tip sent alone): reads and clones stop there.
          for (const oid of proposal.shallow ?? [])
            this.#sql.exec(
              'INSERT OR IGNORE INTO shallow (oid) VALUES (?)',
              oid,
            );
          const at = now();
          this.#sql.exec(
            'UPDATE repo SET updated_at = ?, last_push_at = ? WHERE one = 1',
            at,
            at,
          );
          this.#bump();
          this.#event('pushed', {
            updates: accepted,
            packs: proposal.packs.map((pack) => keys[pack.name]),
          });
          return results;
        }),
    })
      .catch((error) => {
        console.error('artifacts push:', error);
        if (open)
          try {
            controller.error(error);
          } catch {}
        open = false;
      })
      .then(() => {
        try {
          controller.close();
        } catch {}
        this.#maybeCompact();
      });
    return new Response(stream, {
      headers: {
        'content-type': 'application/x-git-receive-pack-result',
        'cache-control': 'no-cache',
      },
    });
  }
}
