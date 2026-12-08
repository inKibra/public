// A fleet's environments (docs/environments.md): `bunx cell fleet init` and
// `bunx cell env create|stop|start|delete|restore|list`.
//
//   routing/<fleet>/routes.json          the fleet's routing table: every environment it hosts
//   routing/<fleet>/nodes/<node>.json    each node's report: the table generation it holds
//
// (`routing/`, not `fleets/`: celld's own records for a fleet are often
// kept under `fleets/<name>/` of the same bucket, with a `nodes/` of their
// own.)
//
// An environment has a **name** (what people type, and what its hostname
// uses) and an **id** (unique to one creation of it). The id names its
// records (`deployments/<d>/envs/<id>/`) and is part of every one of its
// cells' scopes, so creating `pr-123` again gives a new id: the same name
// and hostname with empty data, and nothing left over from the earlier id
// can be picked up. An id is never accepted twice; a deleted one stays in
// the table.
//
// The table is written with a condition on its version, so two commands at
// once cannot overwrite one another. Nodes read it every 30 s and report the
// generation they hold; `create` returns once every serving node has it.

import type { CheckpointManifest } from './checkpoint';
import {
  append,
  current,
  type EnvironmentSwitches,
  emptyConfig,
  who,
} from './ledger';
import { keys, readJson, type Store, toJson } from './store';

export type EnvironmentState = 'active' | 'stopped' | 'deleted';

export type EnvironmentRoute = {
  deployment: string;
  name: string;
  id: string;
  hostnames: string[];
  state: EnvironmentState;
  /** Deleting it needs `--force`. */
  protected?: boolean;
  createdAt: string;
  deletedAt?: string;
  /** Its data was removed (`env purge`): it cannot be restored. */
  purgedAt?: string;
  /** Where its cells are seeded from when first used (docs/environments.md, "Lazy fork"). */
  fork?: { environment: string; checkpoint: string };
  /**
   * `false`: the fleet gives it no name of its own
   * (`<name>--<deployment>.<routing domain>`), so it answers only at its
   * domains, or, with none, to nothing outside the fleet: other
   * deployments still reach it by service binding (Wrangler's
   * `workers_dev: false`). Set with `ownName` at creation, or `setOwnName`.
   */
  ownName?: false;
};

export type Routes = {
  generation: number;
  /** Every environment gets `<name>--<deployment>.<routingDomain>`. */
  routingDomain: string;
  environments: EnvironmentRoute[];
  /** `cell rebalance pause`: while it stands, no node moves cells to even out load. A node that restarts reads it here. */
  rebalance?: { paused: true; reason: string; by: string; at: string };
};

export class EnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentError';
  }
}

const routesKey = (fleet: string) => `routing/${fleet}/routes.json`;
const nodesPrefix = (fleet: string) => `routing/${fleet}/nodes/`;
const decoder = new TextDecoder();

/** Lowercase letters, digits and single hyphens, starting and ending with a letter or digit. */
const NAME = /^[a-z0-9](?:[a-z0-9]|-(?!-))*[a-z0-9]$|^[a-z0-9]$/;

export function validateName(what: string, name: string, max = 32): void {
  if (name.length > max || !NAME.test(name))
    throw new EnvironmentError(
      `${what} '${name}': lowercase letters, digits and single hyphens, starting and ending with a letter or digit, at most ${max} characters`,
    );
}

export async function readRoutes(
  store: Store,
  fleet: string,
): Promise<{ routes: Routes; etag: string } | null> {
  const found = await store.getVersioned(routesKey(fleet));
  return found === null
    ? null
    : {
        routes: JSON.parse(decoder.decode(found.bytes)) as Routes,
        etag: found.etag,
      };
}

/** Applies `change` to the table as it is now; when someone else wrote in between, reads again and decides again. */
async function updateRoutes(
  store: Store,
  fleet: string,
  change: (routes: Routes) => Routes,
): Promise<Routes> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const found = await readRoutes(store, fleet);
    if (found === null)
      throw new EnvironmentError(
        `fleet ${fleet} has no routing table: bunx cell fleet init --fleet ${fleet} --routing-domain DOMAIN`,
      );
    const next = {
      ...change(found.routes),
      generation: found.routes.generation + 1,
    };
    if (await store.putIfVersion(routesKey(fleet), toJson(next), found.etag))
      return next;
  }
  throw new EnvironmentError(
    `fleet ${fleet}: the routing table kept moving; retry`,
  );
}

const operationsPrefix = (fleet: string) => `routing/${fleet}/operations/`;

/** What operators did to the fleet itself, oldest first (the routing table holds only what stands now). */
export async function fleetOperations(store: Store, fleet: string) {
  const found: unknown[] = [];
  for (const key of (await store.list(operationsPrefix(fleet))).sort())
    found.push(await readJson<unknown>(store, key));
  return found;
}

/**
 * `cell rebalance pause --reason WHY | resume | status`: the fleet's
 * balancing switch, in its routing table. While it is paused no node hands
 * cells off to even out load (drains and takeovers go on). Every node
 * follows the table, so the switch reaches nodes that were not there when
 * it was set, and a node that restarts. Each change is also one record
 * under `routing/<fleet>/operations/`.
 */
export async function setRebalance(
  store: Store,
  fleet: string,
  change: { paused: boolean; reason?: string },
  options: { dryRun?: boolean; waitMs?: number } = {},
) {
  if (change.paused && (change.reason ?? '').trim() === '')
    throw new EnvironmentError('rebalance pause: say why (--reason)');
  const before = (await readRoutes(store, fleet))?.routes;
  if (before === undefined)
    throw new EnvironmentError(`fleet ${fleet} has no routing table`);
  const was = before.rebalance ?? null;
  if (!change.paused && was === null)
    throw new EnvironmentError(`fleet ${fleet}: balancing is not paused`);
  if (change.paused && was !== null)
    throw new EnvironmentError(
      `fleet ${fleet}: balancing is already paused (${was.by} at ${was.at}: ${was.reason})`,
    );
  const at = new Date().toISOString();
  const standing = change.paused
    ? { paused: true as const, reason: change.reason ?? '', by: who(), at }
    : null;
  if (options.dryRun === true)
    return { fleet, dryRun: true, paused: change.paused, was, would: standing };
  const routes = await updateRoutes(store, fleet, (current) => {
    const { rebalance: _was, ...rest } = current;
    return standing === null ? rest : { ...rest, rebalance: standing };
  });
  await store.put(
    `${operationsPrefix(fleet)}${at}-rebalance-${change.paused ? 'pause' : 'resume'}.json`,
    toJson({
      action: `rebalance ${change.paused ? 'pause' : 'resume'}`,
      by: who(),
      at,
      generation: routes.generation,
      ...(change.paused ? { reason: change.reason } : { was }),
    }),
  );
  const nodes = await waitForGeneration(store, fleet, routes.generation, {
    timeoutMs: options.waitMs ?? 90_000,
  });
  // (A node says what it applied in its next report.)
  let applied = false;
  for (let attempt = 0; attempt < 60 && nodes.applied && !applied; attempt++) {
    const fresh = (await nodeReports(store, fleet)).filter(
      (report) => Date.now() - report.at_ms < 120_000,
    );
    applied =
      fresh.length > 0 &&
      fresh.every((report) => report.rebalance_paused === change.paused);
    if (!applied) await Bun.sleep(500);
  }
  return {
    fleet,
    paused: change.paused,
    ...(standing === null ? { was } : { standing }),
    generation: routes.generation,
    confirmedOnNodes: applied,
    nodes: nodes.nodes,
  };
}

/** `cell rebalance status`: the switch as the table holds it, and as each node last applied it. */
export async function rebalanceStatus(store: Store, fleet: string) {
  const routes = (await readRoutes(store, fleet))?.routes;
  if (routes === undefined)
    throw new EnvironmentError(`fleet ${fleet} has no routing table`);
  return {
    fleet,
    paused: routes.rebalance !== undefined,
    standing: routes.rebalance ?? null,
    nodes: (await nodeReports(store, fleet))
      .filter((report) => Date.now() - report.at_ms < 120_000)
      .map((report) => ({
        node: report.node,
        paused: report.rebalance_paused ?? null,
      })),
  };
}

/** `fleet init`: the fleet's routing table, with its routing domain. */
export async function initFleet(
  store: Store,
  fleet: string,
  routingDomain: string,
): Promise<Routes> {
  validateName('fleet', fleet);
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(routingDomain))
    throw new EnvironmentError(
      `routing domain '${routingDomain}' is not a domain`,
    );
  const routes: Routes = { generation: 1, routingDomain, environments: [] };
  if (!(await store.putIfVersion(routesKey(fleet), toJson(routes), null)))
    throw new EnvironmentError(`fleet ${fleet} already has a routing table`);
  return routes;
}

/**
 * `fleet init --key-file`: the fleet as its operator declares it (a stack
 * that keeps the private key itself). Makes the routing table and puts the
 * public key when they are missing; when they are there, they must already
 * say the same, so running it again changes nothing.
 */
export async function ensureFleet(
  store: Store,
  fleet: string,
  routingDomain: string,
  publicKey: string,
  existingKey: string | null,
): Promise<{ routes: 'made' | 'kept'; key: 'put' | 'kept' }> {
  const found = await readRoutes(store, fleet);
  if (found !== null && found.routes.routingDomain !== routingDomain)
    throw new EnvironmentError(
      `fleet ${fleet} routes ${found.routes.routingDomain}, not ${routingDomain}`,
    );
  if (existingKey !== null && existingKey !== publicKey)
    throw new EnvironmentError(
      `fleet ${fleet} has another key: its secrets would not open with this one`,
    );
  if (found === null) await initFleet(store, fleet, routingDomain);
  return {
    routes: found === null ? 'made' : 'kept',
    key: existingKey === null ? 'put' : 'kept',
  };
}

/** The environment's id for `name`: the one that is active or stopped. */
export async function resolveEnvironment(
  store: Store,
  fleet: string,
  deployment: string,
  name: string,
): Promise<EnvironmentRoute> {
  const found = (await readRoutes(store, fleet))?.routes.environments.find(
    (e) =>
      e.deployment === deployment && e.name === name && e.state !== 'deleted',
  );
  if (found === undefined)
    throw new EnvironmentError(
      `fleet ${fleet} has no environment ${deployment}/${name}: bunx cell env create ${name}`,
    );
  return found;
}

/** `<name>-<yyyymmdd>-<4 characters>`: readable, ordered by day, and never the same twice. */
function newId(name: string, now: Date): string {
  const day = now.toISOString().slice(0, 10).replaceAll('-', '');
  const tail =
    (now.getTime() % 46_656).toString(36).padStart(3, '0') +
    Math.floor(Math.random() * 36).toString(36);
  return `${name}-${day}-${tail}`;
}

export type CreateOptions = {
  /** The id, when the caller has one of its own; never one the fleet has seen. */
  id?: string;
  fork?: { environment: string; checkpoint: string };
  protected?: boolean;
  /** Outbound effects are off for a new environment unless this says otherwise. */
  switches?: EnvironmentSwitches;
  /** `false`: no name of its own on the fleet (`EnvironmentRoute.ownName`). */
  ownName?: boolean;
  now?: Date;
};

/**
 * `env create`: the environment's ledger, then its route. (A route always
 * has a ledger behind it; a ledger without a route is unreachable and
 * harmless.)
 */
export async function createEnvironment(
  store: Store,
  fleet: string,
  deployment: string,
  name: string,
  options: CreateOptions = {},
): Promise<{ route: EnvironmentRoute; generation: number }> {
  validateName('deployment', deployment);
  // A name may be a preview's slug (up to 40 characters); its id adds 14.
  validateName('environment', name, 48);
  if (`${name}--${deployment}`.length > 63)
    throw new EnvironmentError(
      `'${name}--${deployment}' is longer than a hostname label (63 characters)`,
    );
  const now = options.now ?? new Date();
  const id = options.id ?? newId(name, now);
  validateName('environment id', id, 64);
  const before = await readRoutes(store, fleet);
  if (before === null)
    throw new EnvironmentError(
      `fleet ${fleet} has no routing table: bunx cell fleet init --fleet ${fleet} --routing-domain DOMAIN`,
    );
  const check = (routes: Routes) => {
    if (routes.environments.some((e) => e.id === id))
      throw new EnvironmentError(
        `environment id ${id} has been used on this fleet; an id is never reused`,
      );
    if (
      routes.environments.some(
        (e) =>
          e.deployment === deployment &&
          e.name === name &&
          e.state !== 'deleted',
      )
    )
      throw new EnvironmentError(
        `${deployment}/${name} already exists on fleet ${fleet}; delete it first for a fresh one`,
      );
    if (
      options.fork !== undefined &&
      !routes.environments.some(
        (e) =>
          e.deployment === deployment && e.id === options.fork?.environment,
      )
    )
      throw new EnvironmentError(
        `cannot fork from ${options.fork.environment}: no such environment id on fleet ${fleet}`,
      );
  };
  check(before.routes);
  const at = now.toISOString();
  // A fork begins on the release its checkpoint was taken on, with the
  // source's storage graph (so its cells have a way forward), and with its
  // alarms held: the copies' alarms would otherwise fire in the fork.
  let forked:
    | {
        head: string;
        storage?: Awaited<ReturnType<typeof current>>['state']['storage'];
      }
    | undefined;
  if (options.fork !== undefined) {
    const manifest = await readJson<CheckpointManifest>(
      store,
      `${keys.checkpoint(deployment, options.fork.checkpoint)}/manifest.json`,
    );
    if (manifest === null)
      throw new EnvironmentError(
        `checkpoint ${options.fork.checkpoint} does not exist`,
      );
    if (manifest.environment !== options.fork.environment)
      throw new EnvironmentError(
        `checkpoint ${options.fork.checkpoint} is of environment ${manifest.environment}, not ${options.fork.environment}`,
      );
    const source = (await current(store, deployment, options.fork.environment))
      .state;
    forked = {
      head: manifest.release,
      ...(source.storage === undefined ? {} : { storage: source.storage }),
    };
  }
  const switches =
    options.switches ??
    (forked === undefined
      ? { effects: 'off' as const, effectsAllow: [] }
      : { effects: 'off' as const, effectsAllow: [], paused: true });
  const entry = await append(store, deployment, id, (current) =>
    current.seq !== 0
      ? null
      : {
          transition: {
            kind: 'create',
            name,
            fleet,
            ...(options.fork === undefined ? {} : { fork: options.fork }),
          },
          state: {
            head: forked?.head ?? null,
            previous: null,
            ...(forked?.storage === undefined
              ? {}
              : { storage: forked.storage }),
            config: {
              ...emptyConfig(),
              version: 1,
              at,
              by: who(),
              environment: switches,
            },
          },
        },
  );
  if (entry === null)
    throw new EnvironmentError(
      `environment id ${id} already has a ledger; an id is never reused`,
    );
  const route: EnvironmentRoute = {
    deployment,
    name,
    id,
    hostnames:
      options.ownName === false
        ? []
        : [`${name}--${deployment}.${before.routes.routingDomain}`],
    state: 'active',
    ...(options.protected === true ? { protected: true } : {}),
    ...(options.ownName === false ? { ownName: false as const } : {}),
    createdAt: at,
    ...(options.fork === undefined ? {} : { fork: options.fork }),
  };
  const routes = await updateRoutes(store, fleet, (current) => {
    check(current);
    return { ...current, environments: [...current.environments, route] };
  });
  return { route, generation: routes.generation };
}

/** Changes one environment's route; `find` picks it among the fleet's. */
async function changeRoute(
  store: Store,
  fleet: string,
  find: (e: EnvironmentRoute) => boolean,
  missing: string,
  change: (route: EnvironmentRoute, routes: Routes) => EnvironmentRoute,
): Promise<{ route: EnvironmentRoute; generation: number }> {
  let changed: EnvironmentRoute | undefined;
  const routes = await updateRoutes(store, fleet, (current) => {
    const at = current.environments.findIndex(find);
    if (at < 0) throw new EnvironmentError(missing);
    changed = change(current.environments[at] as EnvironmentRoute, current);
    return {
      ...current,
      environments: current.environments.map((e, i) =>
        i === at ? (changed as EnvironmentRoute) : e,
      ),
    };
  });
  return { route: changed as EnvironmentRoute, generation: routes.generation };
}

const live = (deployment: string, name: string) => (e: EnvironmentRoute) =>
  e.deployment === deployment && e.name === name && e.state !== 'deleted';

/** `env stop`: its processes stop and it answers 404; its data and its name stay. */
export const stopEnvironment = (
  store: Store,
  fleet: string,
  deployment: string,
  name: string,
) =>
  changeRoute(
    store,
    fleet,
    live(deployment, name),
    `fleet ${fleet} has no environment ${deployment}/${name}`,
    (route) => ({ ...route, state: 'stopped' }),
  );

export const startEnvironment = (
  store: Store,
  fleet: string,
  deployment: string,
  name: string,
) =>
  changeRoute(
    store,
    fleet,
    live(deployment, name),
    `fleet ${fleet} has no environment ${deployment}/${name}`,
    (route) => ({ ...route, state: 'active' }),
  );

/** How long a deleted environment can be restored. */
export const RESTORE_WITHIN_MS = 7 * 86_400_000;

/**
 * `env delete`: nodes stop routing it and refuse to start its cells. Its data
 * is kept for `RESTORE_WITHIN_MS`; its entry stays in the table for good.
 */
export async function deleteEnvironment(
  store: Store,
  fleet: string,
  deployment: string,
  name: string,
  options: { yes?: boolean; force?: boolean; now?: Date } = {},
) {
  if (options.yes !== true)
    throw new EnvironmentError(`deleting ${deployment}/${name} needs --yes`);
  return changeRoute(
    store,
    fleet,
    live(deployment, name),
    `fleet ${fleet} has no environment ${deployment}/${name}`,
    (route) => {
      if (route.protected === true && options.force !== true)
        throw new EnvironmentError(
          `${deployment}/${name} is protected: deleting it needs --force`,
        );
      return {
        ...route,
        state: 'deleted',
        deletedAt: (options.now ?? new Date()).toISOString(),
      };
    },
  );
}

/** `env restore NAME@ID`: a deleted environment, within the grace period, becomes active again. */
export async function restoreEnvironment(
  store: Store,
  fleet: string,
  deployment: string,
  id: string,
  options: { now?: Date } = {},
) {
  return changeRoute(
    store,
    fleet,
    (e) => e.deployment === deployment && e.id === id,
    `fleet ${fleet} has no environment id ${id}`,
    (route, routes) => {
      if (route.state !== 'deleted')
        throw new EnvironmentError(`${id} is not deleted`);
      if (route.purgedAt !== undefined)
        throw new EnvironmentError(
          `${id} was purged at ${route.purgedAt}: its data is gone`,
        );
      const since =
        (options.now ?? new Date()).getTime() -
        Date.parse(route.deletedAt ?? route.createdAt);
      if (since > RESTORE_WITHIN_MS)
        throw new EnvironmentError(
          `${id} was deleted more than ${RESTORE_WITHIN_MS / 86_400_000} days ago`,
        );
      if (routes.environments.some(live(deployment, route.name)))
        throw new EnvironmentError(
          `${deployment}/${route.name} exists again; delete or rename it before restoring ${id}`,
        );
      const taken = route.hostnames.find((hostname) =>
        routes.environments.some(
          (e) => e.state !== 'deleted' && e.hostnames.includes(hostname),
        ),
      );
      if (taken !== undefined)
        throw new EnvironmentError(
          `${taken} now belongs to another environment`,
        );
      const { deletedAt: _deletedAt, ...rest } = route;
      return { ...rest, state: 'active' };
    },
  );
}

/**
 * Whether `host` has the shape of an environment's own name on the fleet
 * (`<env>--<deployment>.<routing domain>`, one label), or is the routing
 * domain itself: names no environment may add or remove. Any other name
 * under the routing domain (`relay.<domain>`, `a.b.<domain>`) can never be
 * an environment's own, and is a domain like any other.
 */
const ownNameShape = (host: string, routingDomain: string) =>
  host === routingDomain ||
  (host.endsWith(`.${routingDomain}`) &&
    !host.slice(0, -routingDomain.length - 1).includes('.') &&
    host.slice(0, -routingDomain.length - 1).includes('--'));

/**
 * `env domain add`: the environment also answers at `hostname` (a site's
 * own domain, pointed at the fleet by its owner). A name with the shape of
 * an environment's own name on the fleet is refused (it belongs to the
 * environment it names), and a hostname belongs to one environment at a
 * time. Environments' names are explicit: a host answers only where it was
 * added or created.
 *
 * A wildcard (`*--<suffix>` or `*.<suffix>`) answers for every name under
 * it that no environment names exactly, the longest suffix first: the names
 * a tenant makes up as it goes (GitSpace's hosted services,
 * `<service>--<handle>-srv.<domain>`). One that would take an environment's
 * own name is refused.
 */
export async function addDomain(
  store: Store,
  fleet: string,
  deployment: string,
  name: string,
  hostname: string,
) {
  const host = hostname.toLowerCase();
  const wildcard = host.startsWith('*');
  const suffix = wildcard ? host.slice(1) : host;
  if (
    (wildcard && !/^(--|\.)/.test(suffix)) ||
    !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(
      wildcard ? `x${suffix}` : host,
    )
  )
    throw new EnvironmentError(`'${hostname}' is not a hostname`);
  return changeRoute(
    store,
    fleet,
    live(deployment, name),
    `fleet ${fleet} has no environment ${deployment}/${name}`,
    (route, routes) => {
      if (!wildcard && ownNameShape(host, routes.routingDomain))
        throw new EnvironmentError(
          `${host} has the shape of an environment's own name on the fleet's routing domain`,
        );
      const taken = wildcard
        ? routes.environments.find(
            (e) =>
              e.state !== 'deleted' &&
              `${e.name}--${e.deployment}.${routes.routingDomain}`.endsWith(
                suffix,
              ),
          )
        : undefined;
      if (taken !== undefined)
        throw new EnvironmentError(
          `${host} would take ${taken.deployment}/${taken.name}'s own name`,
        );
      const owner = routes.environments.find(
        (e) => e.state !== 'deleted' && e.hostnames.includes(host),
      );
      if (owner !== undefined && owner.id !== route.id)
        throw new EnvironmentError(
          `${host} belongs to ${owner.deployment}/${owner.name}`,
        );
      return owner === undefined
        ? { ...route, hostnames: [...route.hostnames, host] }
        : route;
    },
  );
}

/**
 * Gives an environment its own name on the fleet back (`on`), or takes it
 * away: it then answers only at its domains (`EnvironmentRoute.ownName`).
 */
export async function setOwnName(
  store: Store,
  fleet: string,
  deployment: string,
  name: string,
  on: boolean,
) {
  return changeRoute(
    store,
    fleet,
    live(deployment, name),
    `fleet ${fleet} has no environment ${deployment}/${name}`,
    (route, routes) => {
      const own = `${route.name}--${route.deployment}.${routes.routingDomain}`;
      const others = route.hostnames.filter((h) => h !== own);
      if (on) {
        const { ownName: _, ...rest } = route;
        return { ...rest, hostnames: [own, ...others] };
      }
      return { ...route, hostnames: others, ownName: false };
    },
  );
}

export async function removeDomain(
  store: Store,
  fleet: string,
  deployment: string,
  name: string,
  hostname: string,
) {
  const host = hostname.toLowerCase();
  return changeRoute(
    store,
    fleet,
    live(deployment, name),
    `fleet ${fleet} has no environment ${deployment}/${name}`,
    (route, routes) => {
      if (ownNameShape(host, routes.routingDomain))
        throw new EnvironmentError(
          `${host} is the environment's own name on the fleet`,
        );
      if (!route.hostnames.includes(host))
        throw new EnvironmentError(
          `${deployment}/${name} does not answer at ${host}`,
        );
      return { ...route, hostnames: route.hostnames.filter((h) => h !== host) };
    },
  );
}

/**
 * `services bind DEPLOYMENT --to ENVIRONMENT`: the environment's
 * `service()` calls to `to.deployment` reach that deployment's environment
 * named `to.name`. Without a binding they reach the one with the
 * environment's own name (`web/pr-12` calls `billing/pr-12`), and fail when
 * there is none. Which environment a service call lands in is never the
 * calling code's to choose.
 */
export async function bindService(
  store: Store,
  fleet: string,
  deployment: string,
  environment: string,
  to: { deployment: string; name: string },
) {
  const target = await resolveEnvironment(store, fleet, to.deployment, to.name);
  const entry = await append(store, deployment, environment, (now) =>
    now.state.services?.[to.deployment]?.environment === target.id
      ? null
      : {
          transition: {
            kind: 'services',
            deployment: to.deployment,
            environment: target.id,
          },
          state: {
            ...now.state,
            services: {
              ...(now.state.services ?? {}),
              [to.deployment]: { environment: target.id, name: target.name },
            },
          },
        },
  );
  return {
    seq: entry?.n ?? null,
    services:
      (await current(store, deployment, environment)).state.services ?? {},
  };
}

/** `services unbind DEPLOYMENT`: back to the environment of the same name. */
export async function unbindService(
  store: Store,
  deployment: string,
  environment: string,
  service: string,
) {
  const entry = await append(store, deployment, environment, (now) => {
    if (now.state.services?.[service] === undefined) return null;
    const { [service]: _removed, ...rest } = now.state.services;
    return {
      transition: { kind: 'services', deployment: service, environment: null },
      state: { ...now.state, services: rest },
    };
  });
  return {
    seq: entry?.n ?? null,
    services:
      (await current(store, deployment, environment)).state.services ?? {},
  };
}

async function pool<T>(
  items: T[],
  width: number,
  work: (item: T) => Promise<void>,
) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) await work(items[next++] as T);
    }),
  );
}

/**
 * `env purge ID`: removes a deleted environment's data, once it can no
 * longer be restored: its cells (their replicas, ownership records and wake
 * entries, in the fleet's cell store), its records (ledger, state, health,
 * census) and its secret sets. Its entry stays in the routing table, marked
 * purged, so its id is never used again.
 *
 * No node owns any of these cells: every node holds the deletion (this
 * waits for that), refuses the environment's cells, and stopped the ones it
 * ran. That, and an id that is never reused, is what makes deleting the
 * objects from outside safe. Checkpoints taken of the environment are
 * kept: a fork may be seeded from one.
 */
export async function purgeEnvironment(
  store: Store,
  cells: Store,
  fleet: string,
  deployment: string,
  id: string,
  options: {
    force?: boolean;
    now?: Date;
    cellsPrefix?: string;
    waitMs?: number;
  } = {},
) {
  const found = await readRoutes(store, fleet);
  const route = found?.routes.environments.find(
    (e) => e.deployment === deployment && e.id === id,
  );
  if (found === null || route === undefined)
    throw new EnvironmentError(`fleet ${fleet} has no environment id ${id}`);
  if (route.state !== 'deleted')
    throw new EnvironmentError(
      `${id} is not deleted: bunx cell env delete ${route.name} --yes`,
    );
  const now = options.now ?? new Date();
  const since = now.getTime() - Date.parse(route.deletedAt ?? route.createdAt);
  if (since < RESTORE_WITHIN_MS && options.force !== true)
    throw new EnvironmentError(
      `${id} can be restored for another ${Math.ceil((RESTORE_WITHIN_MS - since) / 3_600_000)} hours; --force purges it now`,
    );
  const nodes = await waitForGeneration(store, fleet, found.routes.generation, {
    timeoutMs: options.waitMs ?? 90_000,
  });
  if (!nodes.applied)
    throw new EnvironmentError(
      `not every node holds the deletion yet: ${JSON.stringify(nodes.nodes)}`,
    );
  const prefix = options.cellsPrefix ?? '';
  const marker = `:${deployment}$${id}$`;
  // `cells/<class>:<d>$<id>$<key>/...`, and a wake entry names the cell in
  // any segment (`wake/entries/<minute>/<class>:<d>$<id>$<key>/<seq>`, and
  // the older `wake/.../<class>:<d>$<id>$<key>.json`).
  const cellObjects = (await cells.list(`${prefix}cells/`)).filter((key) =>
    (key.slice(`${prefix}cells/`.length).split('/')[0] ?? '').includes(marker),
  );
  const wakeObjects = (await cells.list(`${prefix}wake/`)).filter((key) =>
    key.split('/').some((segment) => segment.includes(marker)),
  );
  const scopes = new Set(
    cellObjects.map((key) => key.slice(`${prefix}cells/`.length).split('/')[0]),
  );
  await pool([...cellObjects, ...wakeObjects], 16, (key) => cells.delete(key));
  const records = await store.list(`deployments/${deployment}/envs/${id}/`);
  const sets: string[] = [];
  for (const key of await store.list(`deployments/${deployment}/secrets/`)) {
    const set = await readJson<{ environment?: string }>(store, key);
    if (set?.environment === id) sets.push(key);
  }
  await pool([...records, ...sets], 16, (key) => store.delete(key));
  const purged = await changeRoute(
    store,
    fleet,
    (e) => e.deployment === deployment && e.id === id,
    `fleet ${fleet} has no environment id ${id}`,
    (current) => ({ ...current, purgedAt: now.toISOString() }),
  );
  return {
    ...purged,
    cells: scopes.size,
    objects: cellObjects.length + wakeObjects.length,
    records: records.length,
    secretSets: sets.length,
  };
}

export type NodeReport = {
  node: string;
  at_ms: number;
  generation: number;
  environments?: number;
  /** The balancing switch as the node last applied it (`null` before it publishes load). */
  rebalance_paused?: boolean | null;
};

export async function nodeReports(
  store: Store,
  fleet: string,
): Promise<NodeReport[]> {
  const reports: NodeReport[] = [];
  for (const key of await store.list(nodesPrefix(fleet))) {
    if (!key.endsWith('.json')) continue;
    const bytes = await store.get(key);
    if (bytes === null) continue;
    const value: Partial<NodeReport> = JSON.parse(decoder.decode(bytes));
    if (
      typeof value.node === 'string' &&
      typeof value.at_ms === 'number' &&
      typeof value.generation === 'number'
    )
      reports.push(value as NodeReport);
  }
  return reports;
}

/** Waits until every serving node (one that reported in the last two minutes) holds `generation`. */
export async function waitForGeneration(
  store: Store,
  fleet: string,
  generation: number,
  options: { timeoutMs?: number; intervalMs?: number } = {},
) {
  const started = Date.now();
  for (;;) {
    const fresh = (await nodeReports(store, fleet)).filter(
      (r) => Date.now() - r.at_ms < 120_000,
    );
    const applied = fresh.every((r) => r.generation >= generation);
    if (applied || Date.now() - started >= (options.timeoutMs ?? 90_000))
      return {
        applied,
        nodes: fresh
          .map((r) => ({ node: r.node, generation: r.generation }))
          .sort((a, b) => a.node.localeCompare(b.node)),
        waitedMs: Date.now() - started,
      };
    await Bun.sleep(options.intervalMs ?? 1000);
  }
}
