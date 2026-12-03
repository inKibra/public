// `cell retire`, `cell unretire`, `cell purge` and `cell reuse`: one cell
// that is not expected back.
//
//   retire    the cell drops its alarms, then an entry in the environment's
//             ledger has every node refuse it (`CELL_RETIRED`). Its data
//             stays.
//   unretire  removes the entry while the data is still there.
//   purge     removes a retired cell's data: its objects and wake entries
//             in the cell store, and its recovery points. The entry stays,
//             marked purged, so the id is not given to a new cell.
//   reuse     removes a purged cell's entry: the next call to the id starts
//             a new, empty cell.
//
// Purge deletes from outside celld, as `env purge` does. What makes that
// safe is the same: every node holds the retirement (the command checks
// each one) and none runs the cell, so no node can own or write it.

import { type Inspection, inspect } from './inspect';
import { markCellPurged, retireCell } from './live';
import type { Store } from './store';

export class RetireError extends Error {
  override name = 'RetireError';
}

/** Every node given holds the retirement and none runs the cell. */
const heldEverywhere = (seen: Inspection) =>
  seen.state !== 'running' &&
  seen.unreachable.length === 0 &&
  seen.nodes.length > 0 &&
  seen.nodes.every((view) => view.retired !== null);

async function waitUntilHeld(nodes: readonly string[], scope: string) {
  let seen = await inspect(nodes, scope);
  for (let attempt = 0; attempt < 120 && !heldEverywhere(seen); attempt++) {
    await Bun.sleep(500);
    seen = await inspect(nodes, scope);
  }
  return seen;
}

/** Waits until every node given answers and sees the cell as `seen` says (a change to the environment's config reaching them). */
export async function settled(
  nodes: readonly string[],
  scope: string,
  seen: (view: Inspection['nodes'][number]) => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < 120; attempt++) {
    const now = await inspect(nodes, scope);
    if (
      now.unreachable.length === 0 &&
      now.nodes.length > 0 &&
      now.nodes.every(seen)
    )
      return true;
    await Bun.sleep(500);
  }
  return false;
}

/** `cell retire SCOPE --reason WHY --yes --nodes A,B,C`. */
export async function retire(
  store: Store,
  d: string,
  env: string,
  nodes: readonly string[],
  scope: string,
  reason: string,
  options: { dryRun?: boolean } = {},
) {
  if (reason.trim() === '') throw new RetireError('retire: say why (--reason)');
  const before = await inspect(nodes, scope);
  if (before.state === 'unknown')
    throw new RetireError(`nothing to retire: ${before.summary} (${scope})`);
  if (options.dryRun === true) {
    // (Refused here as it would be: already retired, no release.)
    await retireCell(
      store,
      d,
      env,
      scope,
      { reason, alarms: 'dropped' },
      options,
    );
    const runs = before.nodes.find((view) => view.running !== null);
    return {
      scope,
      dryRun: true,
      would: [
        'ask the cell to drop its alarms (waking it if it is asleep)',
        'record the retirement: every node refuses it with CELL_RETIRED',
        ...(runs === undefined
          ? []
          : [
              `put it to sleep on ${runs.node} (${runs.running?.process?.callsInFlight ?? 0} calls in flight, ${runs.running?.webSockets ?? 0} WebSockets, which close)`,
            ]),
      ],
      now: before.summary,
      problems: before.problems,
      data: `kept: ${before.store?.epochsInAll ?? 0} epochs in the bucket`,
    };
  }
  // The cell drops its alarms itself (on its owner, or the node that wakes
  // it for this). One that cannot be woken keeps them: they cannot fire
  // while it is retired, and go with its data at a purge.
  let alarms: { alarms: 'dropped' | 'kept'; alarmsKeptBecause?: string } = {
    alarms: 'kept',
    alarmsKeptBecause: 'no node answered',
  };
  let alarmsDropped = 0;
  for (const node of nodes) {
    const response = await fetch(
      `http://${node}/cell-retire/${encodeURIComponent(scope)}`,
      { method: 'POST', signal: AbortSignal.timeout(130_000) },
    ).catch(() => null);
    if (response === null || !response.ok) continue;
    const reply = (await response.json().catch(() => null)) as {
      ok?: boolean;
      retired?: { alarmsDropped?: number };
      error?: { code?: string; message?: string };
    } | null;
    if (reply === null) continue;
    if (reply.ok === true) {
      alarmsDropped = reply.retired?.alarmsDropped ?? 0;
      alarms = { alarms: 'dropped' };
    } else
      alarms = {
        alarms: 'kept',
        alarmsKeptBecause: `the cell could not be asked (${reply.error?.code ?? 'error'}: ${reply.error?.message ?? ''})`,
      };
    break;
  }
  const config = await retireCell(store, d, env, scope, { reason, ...alarms });
  const seen = await waitUntilHeld(nodes, scope);
  return {
    scope,
    retired: true,
    configVersion: config.version,
    retirement: config.retired?.[scope],
    alarmsDropped,
    // Its sockets close as it is put to sleep.
    ranOn: before.nodes.find((view) => view.running !== null)?.node ?? null,
    confirmedOnNodes: heldEverywhere(seen),
    data: `kept: ${seen.store?.epochsInAll ?? 0} epochs in the bucket (\`cell purge\` removes them, \`cell unretire\` brings the cell back)`,
  };
}

/** `cell purge SCOPE --yes --nodes A,B,C`: removes a retired cell's data. */
export async function purge(
  store: Store,
  cells: Store,
  d: string,
  env: string,
  nodes: readonly string[],
  scope: string,
  options: { cellsPrefix?: string; dryRun?: boolean } = {},
) {
  const seen =
    options.dryRun === true
      ? await inspect(nodes, scope)
      : await waitUntilHeld(nodes, scope);
  if (!seen.nodes.some((view) => view.retired !== null))
    throw new RetireError(
      `${scope} is not retired: \`cell retire\` first (a purge removes its data for good)`,
    );
  if (!heldEverywhere(seen))
    throw new RetireError(
      `not every node holds the retirement, or one still runs the cell: ${seen.summary}; ${seen.problems.join('; ')}`,
    );
  const prefix = options.cellsPrefix ?? '';
  // The node that ran the cell may still be closing it (its last uploads,
  // its ownership record) a moment after it stops showing it as running:
  // what is listed is deleted until a listing, two seconds after the last
  // deletion, finds nothing.
  const found = async (): Promise<[Store, string][]> => [
    ...(await cells.list(`${prefix}cells/${scope}/`)).map(
      (key): [Store, string] => [cells, key],
    ),
    ...(await cells.list(`${prefix}wake/`))
      .filter((key) => key.split('/').pop() === `${scope}.json`)
      .map((key): [Store, string] => [cells, key]),
    ...(
      await store.list(`deployments/${d}/envs/${env}/recovery/${scope}/`)
    ).map((key): [Store, string] => [store, key]),
    // (A copy it was seeded from, `cli/copy.ts`.)
    ...(
      await store.list(`deployments/${d}/envs/${env}/copies/${scope}.sqlite`)
    ).map((key): [Store, string] => [store, key]),
  ];
  let objects = 0;
  let left = await found();
  if (options.dryRun === true)
    return {
      scope,
      dryRun: true,
      would: `delete ${left.length} objects and mark the retirement purged; the id stays refused until \`cell reuse\``,
      objects: left.length,
      keys: left.slice(0, 20).map(([, key]) => key),
    };
  for (let round = 0; left.length > 0; round++) {
    if (round === 10)
      throw new RetireError(
        `${scope}: its objects keep coming back (${left.length} now): a node still writes it`,
      );
    let next = 0;
    const batch = left;
    await Promise.all(
      Array.from({ length: Math.min(16, batch.length) }, async () => {
        while (next < batch.length) {
          const [from, key] = batch[next++] as [Store, string];
          await from.delete(key);
        }
      }),
    );
    objects += batch.length;
    await Bun.sleep(2000);
    left = await found();
  }
  const config = await markCellPurged(store, d, env, scope, {
    objects,
  });
  // Until every node says so to its callers.
  const told = await settled(
    nodes,
    scope,
    (view) => view.retired?.purgedAt !== undefined,
  );
  return {
    scope,
    purged: true,
    configVersion: config.version,
    confirmedOnNodes: told,
    objects,
    retirement: config.retired?.[scope],
  };
}
