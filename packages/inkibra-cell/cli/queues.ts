// `cell queue`: an operator's way into a queue (cloudflare/queues.ts). A
// queue is a cell, so these are calls to it through a node's internal
// listener: the node finds the cell's owner.
//
//   cell queue info|pause|resume|purge QUEUE --nodes A,B ...
//   cell queue peek QUEUE [--limit N] --nodes A,B ...       (messages, not leased)
//   cell queue redrive QUEUE [--limit N] --nodes A,B ...    (a dead-letter queue's messages, back to their source)

export const QUEUE_OPERATIONS = [
  'info',
  'pause',
  'resume',
  'purge',
  'peek',
  'redrive',
] as const;
export type QueueOperation = (typeof QUEUE_OPERATIONS)[number];
export type QueueTarget = { nodes: readonly string[]; scope: string };

/** The scope of `queue` in an environment (`environmentId` on a fleet). */
export const queueScope = (
  queue: string,
  fleet?: { deployment: string; environmentId: string },
) =>
  fleet === undefined
    ? `queue:${queue}`
    : `queue:${fleet.deployment}$${fleet.environmentId}$${queue}`;

/** One operation on the queue's cell, through the first node that answers. */
export async function queueOperate(
  target: QueueTarget,
  operation: QueueOperation,
  limit?: number,
): Promise<unknown> {
  let last = 'no node given (--nodes)';
  for (const node of target.nodes) {
    const response = await fetch(`http://${node}/do/${target.scope}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'queueOperate',
        args: limit === undefined ? [operation] : [operation, limit],
      }),
      signal: AbortSignal.timeout(120_000),
    }).catch((error: unknown) => {
      last = `${node}: ${error instanceof Error ? error.message : String(error)}`;
      return undefined;
    });
    if (response === undefined) continue;
    const reply = (await response.json()) as {
      ok: boolean;
      invoked?: { value: unknown };
      error?: { code: string; message?: string };
    };
    if (reply.ok && reply.invoked !== undefined) return reply.invoked.value;
    // The queue's own refusal is the answer; a node that could not reach the cell is not.
    if (reply.error?.code === 'APPLICATION')
      throw new Error(reply.error.message ?? 'QUEUE_ERROR');
    last =
      `${node}: ${reply.error?.code ?? `HTTP ${response.status}`} ${reply.error?.message ?? ''}`.trim();
  }
  throw new Error(`queue: no node answered (${last})`);
}
