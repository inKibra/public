// A namespace's index (docs/artifacts.md): which repositories it has, for
// `list()`, and every repository that ever named a pack, for the sweep. It
// is not the authority on a repository: each repository's own cell is. A
// repository registers itself after it commits its creation (and again
// whenever it is not sure it did), and unregisters when deleted; a deleted
// one stays as a tombstone, because its cell still names its packs.
//
// The sweep deletes from object storage only what no repository names and
// that is older than the grace period (a push's pack is uploaded before the
// push commits; an upload that never commits is unnamed, and goes). It does
// not take the index's word for which repositories exist: before an upload
// goes, the repository that wrote it (its key says which) is asked too, so
// a registration lost for any reason never costs a repository its packs. An
// upload whose writer cannot be known or asked is kept.

import { ArtifactsError, type Outcome, outcome } from './errors';
import { type PackStore, packsPrefix, packWriter } from './packs';
import type { IndexEntry, SqlStorage } from './repo';
import { listLimit } from './validate';

export type IndexHost = {
  storage: { sql: SqlStorage; transactionSync<T>(closure: () => T): T };
  packs: PackStore;
  packPrefix: string;
  repo(
    namespace: string,
    name: string,
  ): {
    namedPacks(): Promise<Outcome<string[]>>;
    confirmRegistration(): Promise<Outcome<boolean>>;
  };
};

type Cursor = { v: number; i: string; s: 'created_at' };

const encodeCursor = (cursor: Cursor) =>
  Buffer.from(JSON.stringify(cursor)).toString('base64url');
function decodeCursor(cursor: unknown): Cursor | null {
  if (cursor === undefined || cursor === null || cursor === '') return null;
  try {
    const value = JSON.parse(
      Buffer.from(String(cursor), 'base64url').toString(),
    ) as Cursor;
    if (typeof value.v === 'number' && typeof value.i === 'string')
      return value;
  } catch {}
  // Cloudflare starts over for a cursor it cannot read.
  return null;
}

/** The sweep's grace: a pack this young may belong to a push still committing. */
export const SWEEP_GRACE_MS = 24 * 60 * 60 * 1000;

export class IndexCell {
  readonly #host: IndexHost;
  readonly #sql: SqlStorage;

  constructor(host: IndexHost) {
    this.#host = host;
    this.#sql = host.storage.sql;
    this.#sql.exec(`CREATE TABLE IF NOT EXISTS repos (
      lname TEXT PRIMARY KEY, name TEXT NOT NULL, id TEXT NOT NULL,
      created_at TEXT NOT NULL, created_ms INTEGER NOT NULL, deleted_at TEXT)`);
    this.#sql.exec(
      'CREATE INDEX IF NOT EXISTS repos_order ON repos (deleted_at, created_ms DESC, id DESC)',
    );
  }

  register(entry: IndexEntry): Promise<Outcome<null>> {
    return outcome(() => {
      this.#sql.exec(
        `INSERT INTO repos (lname, name, id, created_at, created_ms, deleted_at) VALUES (?, ?, ?, ?, ?, NULL)
         ON CONFLICT (lname) DO UPDATE SET name = excluded.name, id = excluded.id,
           created_at = excluded.created_at, created_ms = excluded.created_ms, deleted_at = NULL`,
        entry.name.toLowerCase(),
        entry.name,
        entry.id,
        entry.createdAt,
        Date.parse(entry.createdAt),
      );
      return null;
    });
  }

  unregister(name: string, id: string): Promise<Outcome<null>> {
    return outcome(() => {
      this.#sql.exec(
        'UPDATE repos SET deleted_at = ? WHERE lname = ? AND id = ?',
        new Date().toISOString(),
        name.toLowerCase(),
        id,
      );
      return null;
    });
  }

  /** A page of live repositories, newest first: their names and ids (the caller asks each for its row). */
  page(options: unknown): Promise<
    Outcome<{
      repos: { name: string; id: string }[];
      total: number;
      cursor?: string;
    }>
  > {
    return outcome(() => {
      if (
        options !== undefined &&
        options !== null &&
        typeof options !== 'object'
      )
        throw new ArtifactsError('INVALID_INPUT', 'Invalid input.');
      const { limit, cursor } = (options ?? {}) as {
        limit?: unknown;
        cursor?: unknown;
      };
      const size = listLimit(limit);
      const after = decodeCursor(cursor);
      const rows = (
        after === null
          ? this.#sql.exec(
              'SELECT name, id, created_ms FROM repos WHERE deleted_at IS NULL ORDER BY created_ms DESC, id DESC LIMIT ?',
              size + 1,
            )
          : this.#sql.exec(
              `SELECT name, id, created_ms FROM repos WHERE deleted_at IS NULL
               AND (created_ms < ? OR (created_ms = ? AND id < ?)) ORDER BY created_ms DESC, id DESC LIMIT ?`,
              after.v,
              after.v,
              after.i,
              size + 1,
            )
      ).toArray() as { name: string; id: string; created_ms: number }[];
      const total = Number(
        this.#sql
          .exec('SELECT count(*) AS n FROM repos WHERE deleted_at IS NULL')
          .toArray()[0]?.n ?? 0,
      );
      const page = rows.slice(0, size);
      const last = page.at(-1);
      return {
        repos: page.map(({ name, id }) => ({ name, id })),
        total,
        ...(rows.length > size && last !== undefined
          ? {
              cursor: encodeCursor({
                v: last.created_ms,
                i: last.id,
                s: 'created_at',
              }),
            }
          : {}),
      };
    });
  }

  /**
   * Deletes every pack object under the namespace that no repository
   * (live, or deleted and still naming its packs) names and that is older
   * than `graceMs`. Answers what it deleted.
   */
  sweep(
    namespace: string,
    graceMs: number = SWEEP_GRACE_MS,
    /**
     * How long a version of a repository cell is kept for restores
     * (`CELLD_LTX_RETENTION_SECS`); null, the default, is forever, and a
     * pack any version committed is never deleted.
     */
    retentionMs: number | null = null,
  ): Promise<Outcome<{ deleted: string[]; kept: number }>> {
    return outcome(async () => {
      const names = this.#sql
        .exec('SELECT name FROM repos')
        .toArray()
        .map((row) => row.name as string);
      const named = new Set<string>();
      for (const name of names) {
        const answer = await this.#host.repo(namespace, name).namedPacks();
        // A repository that cannot answer stops the sweep: nothing it might name goes.
        if (!('ok' in answer)) throw new Error(`sweep: ${name} did not answer`);
        for (const key of answer.value) named.add(key);
      }
      // Every upload: its objects (pack, index, commit marker), its newest time.
      const uploads = new Map<
        string,
        { objects: string[]; newest: number; committedAt: number | null }
      >();
      for await (const object of this.#host.packs.list(
        packsPrefix(this.#host.packPrefix, namespace),
      )) {
        const key = object.key.replace(/\.(pack|idx|committed)$/, '');
        const upload = uploads.get(key) ?? {
          objects: [],
          newest: 0,
          committedAt: null,
        };
        upload.objects.push(object.key);
        upload.newest = Math.max(upload.newest, object.uploaded.getTime());
        if (object.key.endsWith('.committed'))
          upload.committedAt = object.uploaded.getTime();
        uploads.set(key, upload);
      }
      const deleted: string[] = [];
      let kept = 0;
      const now = Date.now();
      // Every writer the index does not list is asked what it names (once;
      // null when it could not answer), and registers itself again.
      const listed = new Set(names.map((name) => name.toLowerCase()));
      const writers = new Map<string, Set<string> | null>();
      for (const key of uploads.keys()) {
        const writer = packWriter(key);
        if (writer === null || listed.has(writer) || writers.has(writer))
          continue;
        const cell = this.#host.repo(namespace, writer);
        const answer = await cell.namedPacks().catch(() => null);
        const keys =
          answer !== null && 'ok' in answer ? new Set(answer.value) : null;
        writers.set(writer, keys);
        if (keys !== null && keys.size > 0)
          await cell.confirmRegistration().catch(() => undefined);
      }
      const namedByWriter = (key: string): boolean => {
        const writer = packWriter(key);
        // A key from before writers were recorded: its writer is unknown.
        if (writer === null) return true;
        // A listed writer's packs are in `named` already.
        if (listed.has(writer)) return false;
        const keys = writers.get(writer);
        return keys === null || keys === undefined || keys.has(key);
      };
      for (const [key, upload] of uploads) {
        const committedAndRetained =
          upload.committedAt !== null &&
          (retentionMs === null || upload.committedAt > now - retentionMs);
        // With a finite retention, a marker says when a version last named
        // the pack: the sweep renews it for every pack named now.
        if (
          named.has(key) &&
          retentionMs !== null &&
          (upload.committedAt === null || upload.committedAt < now - 86_400_000)
        )
          await this.#host.packs.mark(key);
        if (
          named.has(key) ||
          committedAndRetained ||
          upload.newest > now - graceMs ||
          namedByWriter(key)
        ) {
          kept++;
          continue;
        }
        // The marker last: an interrupted sweep leaves it to say why the rest went.
        for (const object of upload.objects.sort((a, b) =>
          a.endsWith('.committed') ? 1 : b.endsWith('.committed') ? -1 : 0,
        )) {
          await this.#host.packs.delete(object);
          deleted.push(object);
        }
      }
      return { deleted, kept };
    });
  }
}
