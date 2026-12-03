// An operator's way into the platform's cells (cloudflare/): Workflows, KV
// and cron triggers, and which cells of a kind exist. Each is a call to a
// cell through a node's internal listener, as `cell d1` and `cell queue`
// make: the node finds the cell's owner. The cell's namespace must admit
// `ingress`.
//
//   cell workflow list NAME [--limit N]
//   cell workflow status | pause | resume | restart | terminate NAME ID
//   cell workflow trigger NAME [--id ID] [--params JSON]
//   cell workflow send-event NAME ID --type TYPE [--payload JSON]
//   cell kv list NAMESPACE [--prefix P] [--limit N] | get NAMESPACE KEY
//   cell kv put NAMESPACE KEY (VALUE | --file FILE) | delete NAMESPACE KEY
//   cell cron list | trigger [EXPRESSION]
//   cell cells list --type TYPE [--prefix P]      (also: cell queue list, cell d1 list, cell kv namespaces)

import { CRON_CELL, CRON_KEY } from '../cloudflare/cron';
import { kvNamespace } from '../cloudflare/kv';
import { WORKFLOW_CELL, workflowBinding } from '../cloudflare/workflows';
import type { Store } from './store';

export type Fleet = { deployment: string; environmentId: string };
export type Target = { nodes: readonly string[]; fleet?: Fleet };

/** The scope of the cell `cell`/`key` in an environment (`environmentId` on a fleet). */
export const scopeOf = (cell: string, key: string, fleet?: Fleet) =>
  fleet === undefined
    ? `${cell}:${key}`
    : `${cell}:${fleet.deployment}$${fleet.environmentId}$${key}`;

/** One call to a cell, through the first node that answers. The cell's own refusal is the answer; a node that could not reach it is not. */
export async function cellCall(
  target: Target,
  cell: string,
  key: string,
  method: string,
  args: unknown[],
): Promise<unknown> {
  let last = 'no node given (--nodes)';
  for (const node of target.nodes) {
    const response = await fetch(
      `http://${node}/do/${scopeOf(cell, key, target.fleet)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, args }),
        signal: AbortSignal.timeout(120_000),
      },
    ).catch((error: unknown) => {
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
    if (
      reply.error?.code === 'APPLICATION' ||
      reply.error?.code === 'CAPABILITY'
    )
      throw new Error(reply.error.message ?? reply.error.code);
    last =
      `${node}: ${reply.error?.code ?? `HTTP ${response.status}`} ${reply.error?.message ?? ''}`.trim();
  }
  throw new Error(`no node answered (${last})`);
}
const callOver =
  (target: Target) =>
  (to: { cell: string; key: string }, method: string, args: unknown[]) =>
    cellCall(target, to.cell, to.key, method, args);

/** The keys of the environment's cells of type `cell` the fleet's bucket holds (`<prefix>cells/<scope>/...`). */
export async function cellKeys(
  cells: Store,
  cell: string,
  fleet: Fleet | undefined,
  prefix = '',
): Promise<string[]> {
  const before = `${prefix}cells/${scopeOf(cell, '', fleet)}`;
  const keys = new Set<string>();
  for (const key of await cells.list(before)) {
    const name = key.slice(before.length).split('/')[0];
    if (name !== undefined && name !== '') keys.add(name);
  }
  return [...keys].sort();
}

// ---- Workflows ------------------------------------------------------------------

type Status = {
  status: string;
  output?: unknown;
  error?: { name: string; message: string };
};
type Instance = {
  id: string;
  status(): Promise<Status>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  restart(): Promise<void>;
  terminate(): Promise<void>;
  sendEvent(event: { type: string; payload?: unknown }): Promise<void>;
};
type Workflow = {
  create(options: { id?: string; params?: unknown }): Promise<Instance>;
  get(id: string): Promise<Instance>;
};
const workflow = (target: Target, name: string) =>
  workflowBinding(name, callOver(target)) as Workflow;
/** What a status shows on a terminal: an output or params that JSON cannot carry are shown as text. */
const shown = (value: unknown): unknown => {
  try {
    return JSON.parse(
      JSON.stringify(value, (_key, item) =>
        typeof item === 'bigint'
          ? item.toString()
          : item instanceof Map
            ? Object.fromEntries(item)
            : item instanceof Set
              ? [...item]
              : item,
      ),
    );
  } catch {
    return String(value);
  }
};

export const WORKFLOW_OPERATIONS = [
  'status',
  'pause',
  'resume',
  'restart',
  'terminate',
] as const;
export type WorkflowOperation = (typeof WORKFLOW_OPERATIONS)[number];

export async function workflowOperate(
  target: Target,
  name: string,
  id: string,
  operation: WorkflowOperation,
) {
  const instance = await workflow(target, name).get(id);
  if (operation !== 'status') await instance[operation]();
  return { id, ...(shown(await instance.status()) as Status) };
}

export async function workflowTrigger(
  target: Target,
  name: string,
  options: { id?: string; params?: unknown },
) {
  const instance = await workflow(target, name).create(options);
  return { id: instance.id, ...(shown(await instance.status()) as Status) };
}

export async function workflowSendEvent(
  target: Target,
  name: string,
  id: string,
  event: { type: string; payload?: unknown },
) {
  const instance = await workflow(target, name).get(id);
  await instance.sendEvent(event);
  return {
    id,
    sent: event.type,
    ...(shown(await instance.status()) as Status),
  };
}

/**
 * The workflow's instances, each with its status (of the first `limit`
 * cells). A cell exists from the first time it is asked anything, so one
 * with no instance in it (an id somebody asked about and nobody made, or an
 * instance past its retention) is left out.
 */
export async function workflowList(
  target: Target,
  cells: Store,
  name: string,
  options: { limit?: number; prefix?: string } = {},
) {
  const ids = (
    await cellKeys(cells, WORKFLOW_CELL, target.fleet, options.prefix)
  )
    .filter((key) => key.startsWith(`${name}.`))
    .map((key) => key.slice(name.length + 1));
  const binding = workflow(target, name);
  const asked = await Promise.all(
    ids.slice(0, options.limit ?? 50).map(async (id) => {
      try {
        const status = await (await binding.get(id)).status();
        return {
          id,
          status: status.status,
          ...(status.error === undefined
            ? {}
            : { error: status.error.message }),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('instance does not exist')) return undefined;
        return { id, status: 'unknown', error: message };
      }
    }),
  );
  const instances = asked.filter((instance) => instance !== undefined);
  return {
    workflow: name,
    cells: ids.length,
    total: instances.length,
    instances,
  };
}

// ---- KV -------------------------------------------------------------------------------

type KvList = {
  keys: { name: string; expiration?: number; metadata?: unknown }[];
  list_complete: boolean;
  cursor?: string;
};
type Kv = {
  get(key: string, type: 'text'): Promise<string | null>;
  put(key: string, value: string | Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<KvList>;
};
const kv = (target: Target, namespace: string) =>
  kvNamespace(namespace, callOver(target)) as Kv;

export async function kvList(
  target: Target,
  namespace: string,
  options: { prefix?: string; limit?: number } = {},
) {
  const listed = await kv(target, namespace).list({
    ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
    limit: options.limit ?? 100,
  });
  return {
    namespace,
    keys: listed.keys.map((key) => key.name),
    complete: listed.list_complete,
  };
}
export const kvGet = async (
  target: Target,
  namespace: string,
  key: string,
) => ({ key, value: await kv(target, namespace).get(key, 'text') });
export async function kvPut(
  target: Target,
  namespace: string,
  key: string,
  value: string | Uint8Array,
) {
  await kv(target, namespace).put(key, value);
  return {
    key,
    bytes: typeof value === 'string' ? Buffer.byteLength(value) : value.length,
  };
}
export async function kvDelete(target: Target, namespace: string, key: string) {
  await kv(target, namespace).delete(key);
  return { key, deleted: true };
}

// ---- cron triggers --------------------------------------------------------------------------

export async function cronList(target: Target) {
  const status = (await cellCall(
    target,
    CRON_CELL,
    CRON_KEY,
    'cronStatus',
    [],
  )) as { crons: string[]; next: number | null };
  return {
    crons: status.crons,
    next: status.next === null ? null : new Date(status.next).toISOString(),
  };
}
export const cronTrigger = (target: Target, expression?: string) =>
  cellCall(
    target,
    CRON_CELL,
    CRON_KEY,
    'cronRun',
    expression === undefined ? [] : [expression],
  );
