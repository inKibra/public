// `cell d1`: an operator's way into a D1 database (cloudflare/d1.ts). A
// database is a cell, so these are calls to it through a node's internal
// listener, as any operator call is: the node finds the cell's owner.
//
//   cell d1 execute DATABASE (--command SQL | --file FILE) --nodes A,B ...
//   cell d1 migrations apply DATABASE --dir DIR [--table NAME] --nodes A,B ...
//   cell d1 migrations list DATABASE [--table NAME] --nodes A,B ...

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type Answer<T> = { ok: T } | { error: { family: string; message: string } };

/** One call to the database's cell, through the first node that answers. */
async function call<T>(
  nodes: readonly string[],
  scope: string,
  method: string,
  args: unknown[],
): Promise<T> {
  let last = 'no node given (--nodes)';
  for (const node of nodes) {
    try {
      const response = await fetch(`http://${node}/do/${scope}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, args }),
        signal: AbortSignal.timeout(120_000),
      });
      const reply = (await response.json()) as {
        ok: boolean;
        invoked?: { value: Answer<T> };
        error?: { code: string; message?: string };
      };
      if (!reply.ok || reply.invoked === undefined) {
        last =
          `${node}: ${reply.error?.code ?? `HTTP ${response.status}`} ${reply.error?.message ?? ''}`.trim();
        continue;
      }
      const answer = reply.invoked.value;
      if ('error' in answer)
        throw new Error(`${answer.error.family}: ${answer.error.message}`);
      return answer.ok;
    } catch (error) {
      if (error instanceof Error && /^D1_/.test(error.message)) throw error;
      last = `${node}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  throw new Error(`d1: no node answered (${last})`);
}

export type D1Target = {
  nodes: readonly string[];
  /** The database's cell: `d1:<key>`, where the key carries the deployment and environment on a fleet. */
  scope: string;
};

/** The scope of `database` in an environment (`environmentId` on a fleet). */
export const d1Scope = (
  database: string,
  fleet?: { deployment: string; environmentId: string },
) =>
  fleet === undefined
    ? `d1:${database}`
    : `d1:${fleet.deployment}$${fleet.environmentId}$${database}`;

/** Runs SQL (several statements, in one transaction) and answers each statement's rows. */
export async function d1Execute(target: D1Target, sql: string) {
  const ran = await call<{
    count: number;
    duration: number;
    results: { columns: string[]; rows: unknown[][] }[];
  }>(target.nodes, target.scope, 'd1Exec', [sql, true]);
  return {
    count: ran.count,
    duration: ran.duration,
    results: ran.results.map((result) =>
      result.rows.map((row) =>
        Object.fromEntries(row.map((value, i) => [result.columns[i], value])),
      ),
    ),
  };
}

export const d1Applied = (target: D1Target, table?: string) =>
  call<string[]>(
    target.nodes,
    target.scope,
    'd1Applied',
    table === undefined ? [] : [table],
  );

/** Applies the `.sql` files of `dir` not yet recorded, in name order; each with its record, in one transaction. */
export async function d1Migrate(target: D1Target, dir: string, table?: string) {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  const applied = new Set(await d1Applied(target, table));
  const ran: { name: string; statements: number; ms: number }[] = [];
  for (const name of files) {
    if (applied.has(name)) continue;
    // One at a time, stopping at the first that fails: the ones after it may depend on it.
    const done = await call<{ count: number; duration: number }>(
      target.nodes,
      target.scope,
      'd1Migrate',
      [
        name,
        readFileSync(join(dir, name), 'utf8'),
        ...(table === undefined ? [] : [table]),
      ],
    );
    ran.push({ name, statements: done.count, ms: Math.round(done.duration) });
  }
  return { applied: ran, already: files.filter((name) => applied.has(name)) };
}
