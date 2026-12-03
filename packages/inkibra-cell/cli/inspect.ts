// `cell inspect SCOPE --nodes A,B,C`: one cell, as every node and the
// bucket see it. For an operator who asks "where is this cell, what is it
// doing, and why is it not answering".
//
// Each node says (its internal listener, `/cell-inspect/SCOPE`) whether it
// runs the cell, and then on which release, in which process, with how many
// calls in flight; the cell's storage position and any refusal on that
// node; what its replication and disk hold of it (the chain an epoch
// continues, pages still to fetch, a kept image, a copy built for a
// handoff); and the last events it recorded for it. One node also reads the
// bucket: the owner record, the newest epochs and what each holds, and
// whether a recovery pin keeps its older epochs.
//
// Nothing is changed and no cell is woken.

/** What one node answers. Its fields are the node's (`BunEngine::inspect`); the command reads the few it summarises. */
export type NodeView = {
  node: string;
  scope: string;
  running: {
    epoch: number;
    release: string;
    process: {
      executor: number;
      pid: number | null;
      callsInFlight: number;
    } | null;
    webSockets: number;
    beingPagedIn: boolean;
  } | null;
  alarm: string | null;
  storage: {
    position: string | null;
    refused: {
      failures: number;
      retryInMs: number | null;
      waitsForARelease: boolean;
    } | null;
    stranded: boolean;
  };
  heldForARelease: number | null;
  stopped: { reason: string; by: string; at: string; untilMs?: number } | null;
  retired: {
    reason: string;
    by: string;
    at: string;
    alarms: 'dropped' | 'kept';
    purgedAt?: string;
  } | null;
  copy: { from: string; sha256: string } | null;
  quarantinedForMs: number | null;
  replication: unknown;
  recentEvents: Record<string, unknown>[];
  store: {
    owner: unknown;
    epochs: { epoch: number; objects: number; bytes: number; base: boolean }[];
    epochsInAll: number;
    recoveryPin: boolean;
  } | null;
};

export type Inspection = {
  scope: string;
  /** `running` on a node; `resting` when the bucket holds it and no node runs it; `unknown` when neither. */
  state: 'running' | 'resting' | 'unknown';
  /** One line an operator reads first. */
  summary: string;
  /** Anything that keeps the cell from answering, as the nodes report it. */
  problems: string[];
  store: NodeView['store'];
  nodes: (Omit<NodeView, 'store'> & { address: string })[];
  unreachable: { address: string; error: string }[];
};

export async function inspect(
  nodes: readonly string[],
  scope: string,
): Promise<Inspection> {
  const views: (NodeView & { address: string })[] = [];
  const unreachable: { address: string; error: string }[] = [];
  let store: NodeView['store'] = null;
  for (const address of nodes) {
    // The bucket is read once, by the first node that answers.
    const url = `http://${address}/cell-inspect/${encodeURIComponent(scope)}${store === null ? '?store' : ''}`;
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const view = (await response.json()) as NodeView;
      if (view.store !== null && view.store !== undefined) store = view.store;
      views.push({ ...view, address });
    } catch (error) {
      unreachable.push({
        address,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const running = views.filter((view) => view.running !== null);
  const problems: string[] = [];
  for (const view of views) {
    if (view.storage.refused !== null)
      problems.push(
        `${view.node}: its storage could not be brought to the head (${view.storage.refused.failures} failed attempts; ${
          view.storage.refused.waitsForARelease
            ? 'waits for a release'
            : `tried again in ${Math.ceil((view.storage.refused.retryInMs ?? 0) / 1000)} s`
        })`,
      );
    if (view.storage.stranded)
      problems.push(
        `${view.node}: a release switch began its migration and did not finish; it starts again at its next call`,
      );
    if (view.quarantinedForMs !== null)
      problems.push(
        `${view.node}: it runs alone in a process of its own for ${Math.ceil(view.quarantinedForMs / 1000)} s more (it held its process's thread, or its whole share of a core)`,
      );
    if (view.heldForARelease !== null)
      problems.push(
        `${view.node}: a release has waited ${Math.ceil(view.heldForARelease / 1000)} s for its outbound WebSocket to close`,
      );
  }
  // An operator's stop is the environment's: every node reports the same.
  const stop = views.find((view) => view.stopped !== null)?.stopped;
  if (stop !== undefined && stop !== null)
    problems.unshift(
      `stopped by ${stop.by} at ${stop.at}${stop.untilMs === undefined ? '' : ` until ${new Date(stop.untilMs).toISOString()}`}: ${stop.reason} (\`cell start\` lets it run)`,
    );
  const retired = views.find((view) => view.retired !== null)?.retired;
  if (retired !== undefined && retired !== null)
    problems.unshift(
      `retired by ${retired.by} at ${retired.at}: ${retired.reason} (${
        retired.purgedAt === undefined
          ? 'its data is kept: `cell unretire` brings it back, `cell purge` removes it'
          : `its data was removed at ${retired.purgedAt}: \`cell reuse\` gives the id to a new cell`
      })`,
    );
  if (running.length > 1)
    problems.push(
      `more than one node runs it: ${running.map((view) => `${view.node} (epoch ${view.running?.epoch})`).join(', ')}; the lower epoch is fenced`,
    );
  for (const node of unreachable)
    problems.push(`${node.address} did not answer (${node.error})`);
  const held =
    store !== null && (store.epochsInAll > 0 || store.owner !== null);
  const state = running.length > 0 ? 'running' : held ? 'resting' : 'unknown';
  const first = running[0];
  const summary =
    first?.running !== null && first !== undefined
      ? `running on ${first.node}, epoch ${first.running?.epoch}, release ${first.running?.release}, ${first.running?.process?.callsInFlight ?? 0} calls in flight${
          first.running?.beingPagedIn ? ', being paged in' : ''
        }`
      : held
        ? `${retired !== undefined && retired !== null ? 'retired' : stop === undefined || stop === null ? 'resting' : 'stopped'}: no node runs it; the bucket holds ${store?.epochsInAll} epochs of it${store?.recoveryPin ? ', and a recovery pin keeps the older ones' : ''}`
        : unreachable.length === nodes.length
          ? 'no node answered'
          : retired?.purgedAt !== undefined
            ? 'retired and purged: no node runs it and the bucket holds nothing of it'
            : 'no node runs it and the bucket holds nothing of it';
  return {
    scope,
    state,
    summary,
    problems,
    store,
    nodes: views.map(({ store: _store, ...view }) => view),
    unreachable,
  };
}

export type Eviction = {
  scope: string;
  /** `asleep`: its node closed it. `not running`: no node ran it. `refused`: its node would not (it is in use, an alarm is about to fire). `failed`: the node could not finish. */
  outcome: 'asleep' | 'not running' | 'refused' | 'failed' | 'would be asked';
  /** The node that ran it, and the epoch. */
  ran?: { node: string; epoch: number };
  /** Why not, as the node said it. */
  reason?: string;
};

/**
 * `cell evict SCOPE ... --nodes A,B,C`: puts a cell to sleep now, on the
 * node that runs it. Its state is in the bucket before it is closed; its
 * next call wakes it. A cell that is in the middle of a call, or whose
 * alarm is about to fire, is not closed: the node says why.
 */
export async function evict(
  nodes: readonly string[],
  scope: string,
  options: { dryRun?: boolean } = {},
): Promise<Eviction> {
  const seen = await inspect(nodes, scope);
  const at = seen.nodes.find((view) => view.running !== null);
  if (at === undefined || at.running === null)
    return { scope, outcome: 'not running' };
  const ran = { node: at.node, epoch: at.running.epoch };
  if (options.dryRun === true)
    return {
      scope,
      outcome: 'would be asked',
      ran,
      reason: `${at.running.process?.callsInFlight ?? 0} calls in flight, ${at.running.webSockets} WebSockets${at.alarm === null ? '' : ', an alarm armed'}; the node refuses when its alarm is about to fire`,
    };
  const response = await fetch(`http://${at.address}/evict/${scope}`, {
    method: 'POST',
    signal: AbortSignal.timeout(60_000),
  }).catch((error: unknown) =>
    error instanceof Error ? error : new Error(String(error)),
  );
  if (response instanceof Error)
    return { scope, outcome: 'failed', ran, reason: response.message };
  const reply = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: { kind?: string; reason?: string };
  };
  if (reply.ok === true) return { scope, outcome: 'asleep', ran };
  return {
    scope,
    // 409: the node chose not to; anything else: it could not.
    outcome: response.status === 409 ? 'refused' : 'failed',
    ran,
    reason:
      [reply.error?.kind, reply.error?.reason]
        .filter((part) => part !== undefined)
        .join(': ') || `HTTP ${response.status}`,
  };
}
