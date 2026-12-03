// `cell copy SCOPE --to-env E` and `cell move SCOPE --to-env E`: one cell,
// to another environment of the same deployment, under the same key.
//
//   copy  the cell's database is exported (from the node that runs it, else
//         its newest replica) and recorded for the same class and key in
//         the other environment. A node there seeds the cell from it the
//         first time it starts it, and brings it to that environment's
//         head as it would any cell behind it. The copy lands stopped
//         (`cell start` there lets it run) unless `--start`: it carries the
//         source's alarms, which would fire.
//   move  the source is stopped first, so nothing is written after the
//         export; then copied; then retired, with where it went as the
//         reason. Its alarms are in the copy. A copy that fails leaves the
//         source started again.
//
// The destination must hold nothing under that key, on any node or in the
// bucket. Another deployment, or another key, is not offered: the cell's
// tables are its class's, and a key inside its rows is the application's
// to rewrite.

import { createHash } from 'node:crypto';
import { exportCell } from './checkpoint';
import { inspect } from './inspect';
import { recordCopy, retireCell, startCell, stopCell } from './live';
import { settled } from './retire';
import type { Store } from './store';

export class CopyError extends Error {
  override name = 'CopyError';
}

export type CopyOptions = {
  store: Store;
  deployment: string;
  /** Environment ids, as scopes carry them. */
  from: string;
  to: string;
  /** What the operator called the destination (for messages). */
  toName: string;
  nodes: string[];
  scope: string;
  /** Let the copy run at once instead of landing stopped. */
  start: boolean;
  /** Check and say what would be done; nothing is exported or written. */
  dryRun?: boolean;
};

/** The same class and key in the other environment. */
export function destinationOf(options: CopyOptions): string {
  const { deployment: d, from, to, scope } = options;
  const marker = `:${d}$${from}$`;
  if (!scope.includes(marker))
    throw new CopyError(
      `${scope} is not a cell of ${d} in the environment given (its key does not begin ${d}$${from}$)`,
    );
  if (from === to)
    throw new CopyError('the destination is the environment the cell is in');
  return scope.replace(marker, `:${d}$${to}$`);
}

/** `cell copy`. */
export async function copyCell(options: CopyOptions, holdReason?: string) {
  const { store, deployment: d, to, nodes, scope } = options;
  const destination = destinationOf(options);
  const there = await inspect(nodes, destination);
  if (there.unreachable.length > 0)
    throw new CopyError(
      `not every node answered about ${destination}: ${there.problems.join('; ')}`,
    );
  if (there.state !== 'unknown')
    throw new CopyError(
      `${destination} already exists (${there.summary}): a copy does not replace a cell`,
    );
  if (options.dryRun === true) {
    const here = await inspect(nodes, scope);
    if (here.state === 'unknown')
      throw new CopyError(`no node knows ${scope}: ${here.summary}`);
    // (Refused here as it would be: a copy already recorded, a retired id.)
    await recordCopy(
      store,
      d,
      to,
      destination,
      { from: scope, fromEnvironment: options.from, sha256: '', bytes: 0 },
      options.start ? null : 'dry run',
      { dryRun: true },
    );
    return {
      scope,
      dryRun: true,
      destination,
      environment: options.toName,
      would: [
        `export ${scope} (${here.state === 'running' ? 'from the node that runs it' : 'from its newest replica'})`,
        `record the copy for ${destination}${options.start ? ' and wake it there' : ', stopped until `cell start`'}`,
      ],
      source: here.summary,
    };
  }
  const exported = await exportCell(nodes, scope);
  if (exported === null) throw new CopyError(`no node knows ${scope}`);
  const sha256 = createHash('sha256').update(exported.bytes).digest('hex');
  await store.put(
    `deployments/${d}/envs/${to}/copies/${destination}.sqlite`,
    exported.bytes,
  );
  const hold = options.start
    ? null
    : (holdReason ??
      `copied from ${scope}; it carries that cell's alarms (\`cell start\` lets it run)`);
  const config = await recordCopy(
    store,
    d,
    to,
    destination,
    {
      from: scope,
      fromEnvironment: options.from,
      sha256,
      bytes: exported.bytes.length,
    },
    hold,
  );
  // Every node holds the record (and the stop) before anything else: a
  // node that started the cell without it would start it empty, and a cell
  // that has stored is never seeded.
  const recorded = await settled(
    nodes,
    destination,
    (view) =>
      view.copy?.sha256 === sha256 && (options.start || view.stopped !== null),
  );
  const untouched = await inspect(nodes, destination);
  if (!recorded || untouched.state !== 'unknown')
    throw new CopyError(
      recorded
        ? `${destination} was started while the copy was being recorded (${untouched.summary}): it is not the copy. \`cell retire\`, \`cell purge\` and \`cell reuse\` it there, then copy again`
        : `not every node holds the copy's record: ${destination} must not be called until each does`,
    );
  // Started: woken now, so that it is seeded and at the destination's head
  // (or says why not), and seen to have been seeded.
  let woken: unknown;
  let confirmed = true;
  if (options.start) {
    confirmed = false;
    for (const node of nodes) {
      const response = await fetch(`http://${node}/cell-wake/${destination}`, {
        method: 'POST',
        signal: AbortSignal.timeout(130_000),
      }).catch(() => null);
      if (response === null || !response.ok) continue;
      woken = await response.json().catch(() => null);
      const seeded = (await inspect(nodes, destination)).nodes.some((view) =>
        view.recentEvents.some((event) => event.t === 'seeded'),
      );
      if ((woken as { ok?: boolean } | null)?.ok === true && !seeded)
        throw new CopyError(
          `${destination} started without its copy: it is not the copy`,
        );
      confirmed = seeded;
      break;
    }
  }
  return {
    scope,
    copied: true,
    destination,
    environment: options.toName,
    bytes: exported.bytes.length,
    sha256,
    source: exported.source,
    epoch: exported.epoch,
    configVersion: config.version,
    held: !options.start,
    ...(options.start ? { woken } : {}),
    confirmedOnNodes: confirmed,
  };
}

/** `cell move`. */
export async function moveCell(options: CopyOptions) {
  const { store, deployment: d, from, nodes, scope, toName } = options;
  const destination = destinationOf(options);
  if (options.dryRun === true) {
    // (Each step refused here as it would be.)
    await stopCell(
      store,
      d,
      from,
      scope,
      { reason: 'dry run' },
      { dryRun: true },
    );
    await retireCell(
      store,
      d,
      from,
      scope,
      { reason: 'dry run', alarms: 'kept' },
      { dryRun: true },
    );
    const copy = await copyCell(options);
    return {
      ...copy,
      would: [
        `stop ${scope} and wait until no node runs it`,
        ...(('would' in copy ? copy.would : undefined) ?? []),
        `retire ${scope} ("moved to ${toName} as ${destination}"); its data is kept`,
      ],
    };
  }
  // Nothing is written to the source after its export.
  await stopCell(store, d, from, scope, {
    reason: `being moved to ${toName} as ${destination}`,
  });
  let copied: Awaited<ReturnType<typeof copyCell>>;
  try {
    const asleep = await settled(
      nodes,
      scope,
      (view) => view.stopped !== null && view.running === null,
    );
    if (!asleep)
      throw new CopyError(
        `${scope} did not stop on every node: nothing was copied`,
      );
    copied = await copyCell(
      options,
      `moved from ${scope} (\`cell start\` lets it run)`,
    );
  } catch (error) {
    await startCell(store, d, from, scope);
    throw error;
  }
  await retireCell(store, d, from, scope, {
    reason: `moved to ${toName} as ${destination}`,
    alarms: 'kept',
    alarmsKeptBecause: 'they moved with the cell',
  });
  await startCell(store, d, from, scope);
  const retiredEverywhere = await settled(
    nodes,
    scope,
    (view) => view.retired !== null,
  );
  return {
    ...copied,
    copied: undefined,
    moved: true,
    sourceRetired: retiredEverywhere,
    sourceData: `kept: \`cell purge ${scope}\` removes it`,
  };
}
