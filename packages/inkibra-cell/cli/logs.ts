// What an environment's code printed (docs/environments.md, "Logs"): a
// Worker's handlers and its cells write to their processes' output, each
// node follows its processes' output, keeps the latest lines to hand and
// writes them to the deployment's store every few seconds.
//
//   cell tail --deployment D --env E --nodes A,B [--since 1m] [--for SECONDS] [--grep TEXT]
//       the lines as they are printed, asked of the nodes (a node that is gone has none to give)
//   cell logs --deployment D --env E [--since 15m] [--grep TEXT] [--limit N]
//       the lines the nodes wrote to the store, a node's last few seconds excepted

import { keys, type Store } from './store';

/** One printed line, as a node recorded it. */
export type LogLine = {
  /** When the node read it (ms), or the line's own `time` when it is a JSON log line with one. */
  at: number;
  /** The node's session (`n0.1794…`). */
  node: string;
  /** `app`: the Worker's handlers. `cell`: a process running its cells. */
  source: 'app' | 'cell';
  /** The process, among the release's on that node. */
  process: number;
  /** The release the process runs (the first 12 characters of its id). */
  release: string;
  line: string;
};

/** `90s`, `15m`, `2h`, `1d`, or milliseconds. */
export function duration(text: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(text.trim());
  if (match === null)
    throw new Error(`not a duration: ${text} (90s, 15m, 2h, 1d)`);
  const UNITS: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  return Number(match[1]) * (UNITS[match[2] ?? 'ms'] ?? 1);
}

/** A line as a terminal shows it. */
export const shown = (line: LogLine) =>
  `${new Date(line.at).toISOString()} ${line.node.split('.')[0]} ${line.source.padEnd(4)} ${line.line}`;

const parse = (text: string): LogLine[] =>
  text
    .split('\n')
    .filter((line) => line !== '')
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as LogLine];
      } catch {
        return [];
      }
    });

/** The lines the nodes wrote to the store since `sinceMs` ago, oldest first. */
export async function storedLogs(
  store: Store,
  deployment: string,
  environment: string,
  options: { sinceMs?: number; grep?: string; limit?: number } = {},
): Promise<LogLine[]> {
  const from = Date.now() - (options.sinceMs ?? 15 * 60_000);
  const prefix = `${keys.logs(deployment, environment)}/`;
  // `<day>/<hour>/<node>-<written at>.jsonl`: an object holds lines up to when it was written.
  const wanted = (await store.list(prefix))
    .filter((key) => Number(/-(\d+)\.jsonl$/.exec(key)?.[1] ?? 0) >= from)
    .sort();
  const lines: LogLine[] = [];
  const pending = [...wanted];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
        const bytes = await store.get(key);
        if (bytes !== null)
          lines.push(...parse(new TextDecoder().decode(bytes)));
      }
    }),
  );
  const kept = lines
    .filter(
      (line) =>
        line.at >= from &&
        (options.grep === undefined || line.line.includes(options.grep)),
    )
    .sort((a, b) => a.at - b.at);
  return options.limit === undefined ? kept : kept.slice(-options.limit);
}

export type TailTarget = {
  nodes: readonly string[];
  deployment: string;
  environment: string;
};
/** Where a tail has read up to on each node (a node that restarts starts over). */
export type Cursors = Map<string, { session: string; next: number }>;

/** What the nodes have printed since `cursors` (the lines they still hold, the first time), oldest first. */
export async function tailOnce(
  target: TailTarget,
  cursors: Cursors = new Map(),
): Promise<LogLine[]> {
  const lines: LogLine[] = [];
  await Promise.all(
    target.nodes.map(async (node) => {
      const at = cursors.get(node);
      const response = await fetch(
        `http://${node}/cell-logs?environment=${encodeURIComponent(`${target.deployment}$${target.environment}$`)}&after=${at?.next ?? 0}`,
        { signal: AbortSignal.timeout(10_000) },
      ).catch(() => undefined);
      if (response === undefined || !response.ok) return;
      const answer = (await response.json()) as {
        session: string;
        next: number;
        lines: LogLine[];
      };
      // Another session's numbers are another count: this node started again.
      if (at !== undefined && at.session !== answer.session) {
        cursors.set(node, { session: answer.session, next: 0 });
        return;
      }
      cursors.set(node, { session: answer.session, next: answer.next });
      lines.push(...answer.lines);
    }),
  );
  return lines.sort((a, b) => a.at - b.at);
}

/** Follows the nodes, handing each new line to `print`, until `signal` or `forMs`. */
export async function tail(
  target: TailTarget,
  print: (line: LogLine) => void,
  options: {
    sinceMs?: number;
    forMs?: number;
    grep?: string;
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  const cursors: Cursors = new Map();
  const from = Date.now() - (options.sinceMs ?? 0);
  const until =
    options.forMs === undefined
      ? Number.POSITIVE_INFINITY
      : Date.now() + options.forMs;
  let printed = 0;
  for (;;) {
    for (const line of await tailOnce(target, cursors)) {
      if (
        line.at < from ||
        (options.grep !== undefined && !line.line.includes(options.grep))
      )
        continue;
      print(line);
      printed += 1;
    }
    if (options.signal?.aborted === true || Date.now() >= until) return printed;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
