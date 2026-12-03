// Spike 12: the paper estimate. What the pilot measured (CPU, memory, bucket
// operations and storage per construct, and the fleet's floor), priced on two
// providers, against what the same constructs cost as Durable Objects.
//
//   bun drills/cost.ts --pilot pilot-r2.json --r2 r2-usage.json --do do-usage.json --out cost.json
//
// Every price is a list price read on 2026-11-07 (sources in PRICES); none
// is a quote. The pilot ran on a shared machine with capped containers, so
// its CPU numbers are upper bounds (noisy neighbours, a 2-CPU cap per node).

import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    pilot: { type: 'string' },
    r2: { type: 'string' },
    do: { type: 'string' },
    out: { type: 'string', default: '/tmp/inkibra-cell/cost.json' },
  },
});
const read = <T>(file: string | undefined): T =>
  JSON.parse(readFileSync(file ?? '', 'utf8')) as T;

export const PRICES = {
  read: '2026-11-07',
  gcp: {
    source:
      'cloud.google.com/products/compute/pricing/general-purpose, Iowa (us-central1), on-demand and committed-use',
    region: 'us-central1 (next to the PlanetScale database)',
    machines: {
      'e2-medium': {
        vcpu: 2,
        shared: true,
        memGiB: 4,
        hourly: 0.03350571,
        cud1y: 0.024124113,
        cud3y: 0.018093083,
      },
      'e2-standard-2': {
        vcpu: 2,
        shared: false,
        memGiB: 8,
        hourly: 0.06701142,
        cud1y: 0.048248226,
        cud3y: 0.036186166,
      },
      'e2-standard-4': {
        vcpu: 4,
        shared: false,
        memGiB: 16,
        hourly: 0.13402284,
        cud1y: 0.096496452,
        cud3y: 0.072372332,
      },
    },
    diskGBMonth: 0.1,
    diskGB: 20,
    egressNote:
      'R2 has no egress charge; traffic to PlanetScale in the same region is intra-region',
  },
  hetzner: {
    source:
      'website-price-api.hetzner.com (the prices hetzner.com/cloud shows), USD incl. the IPv4 address; products mapped to plans by their order on the page',
    region:
      'Falkenstein/Nuremberg (EU): about 100 ms from us-central1; Ashburn (US) is about twice the price',
    machines: {
      CX23: {
        vcpu: 2,
        shared: true,
        memGiB: 4,
        monthly: 7.09,
        product: 'CLOUD_132',
      },
      CX33: {
        vcpu: 4,
        shared: true,
        memGiB: 8,
        monthly: 10.59,
        product: 'CLOUD_133',
      },
      CX43: {
        vcpu: 8,
        shared: true,
        memGiB: 16,
        monthly: 19.09,
        product: 'CLOUD_134',
      },
      CCX13: {
        vcpu: 2,
        shared: false,
        memGiB: 8,
        monthly: 51.09,
        product: 'CLOUD_115',
      },
    },
    availabilityNote: 'many plans showed "currently unavailable" on 2026-11-07',
  },
  r2: {
    source: 'developers.cloudflare.com/r2/pricing',
    classAPerMillion: 4.5,
    classBPerMillion: 0.36,
    storageGBMonth: 0.015,
    free: { classA: 1e6, classB: 10e6, storageGB: 10 },
  },
  durableObjects: {
    source:
      'developers.cloudflare.com/durable-objects/platform/pricing (Oct 18 2026)',
    requestsPerMillion: 0.15,
    gbSPerMillion: 12.5,
    billedGB: 0.128,
    rowsReadPerMillion: 0.001,
    rowsWrittenPerMillion: 1,
    storedGBMonth: 0.2,
    included: {
      requests: 1e6,
      gbS: 400_000,
      rowsRead: 25e9,
      rowsWritten: 50e6,
      storedGB: 5,
    },
  },
};

type Sample = {
  at: number;
  phase: string;
  containers: Record<
    string,
    { cpuUsec: number; memoryBytes: number; peakBytes: number }
  >;
};
type Pilot = {
  constructs: number;
  samples: Sample[];
  phases: { name: string; at: string }[];
  finished: string;
  verification: { by_phase: Record<string, { sent: number; acked: number }> };
  storage: {
    fleet: { objects: number; bytes: number };
    releases: { objects: number; bytes: number };
  };
  idle?: { seconds: number };
  steady?: { minutes: number };
};
type R2Phase = {
  seconds: number;
  classA: number;
  classB: number;
  byAction: Record<string, number>;
};
type DoUsage = {
  environments: Record<
    string,
    {
      requests: number;
      activeSeconds: number;
      cpuSeconds: number;
      rowsRead: number;
      rowsWritten: number;
      storedBytesMax: number;
      classes: Record<
        string,
        {
          requests: number;
          activeSeconds: number;
          cpuSeconds: number;
          rowsRead: number;
          rowsWritten: number;
          storedBytesMax: number;
        }
      >;
    }
  >;
  window: { days: number };
};

const pilot = read<Pilot>(values.pilot);
const r2 = read<{ phases: Record<string, R2Phase> }>(values.r2);
const doUsage = read<DoUsage>(values.do);
const MONTH_S = 30 * 86_400;

/** The nodes' CPU (cores) and memory (MiB) over a phase, from cgroup counters (first and last sample inside it). */
function phaseUsage(name: string) {
  const start = Date.parse(pilot.phases.find((p) => p.name === name)?.at ?? '');
  const next = pilot.phases[pilot.phases.findIndex((p) => p.name === name) + 1];
  const end = Date.parse(next?.at ?? pilot.finished);
  const inside = pilot.samples.filter((s) => s.at >= start && s.at <= end);
  const first = inside[0];
  const last = inside.at(-1);
  if (first === undefined || last === undefined || first === last) return null;
  const seconds = (last.at - first.at) / 1000;
  const nodes = Object.keys(last.containers).filter((n) =>
    /^s12-node-\d$/.test(n),
  );
  let cores = 0;
  let memMiB = 0;
  let peakMiB = 0;
  const perNode: Record<string, { cores: number; memMiB: number }> = {};
  for (const node of nodes) {
    const a = first.containers[node];
    const b = last.containers[node];
    if (a === undefined || b === undefined) continue;
    const c = Math.max(0, b.cpuUsec - a.cpuUsec) / 1e6 / seconds;
    const memAvg =
      inside.reduce(
        (sum, s) => sum + (s.containers[node]?.memoryBytes ?? 0),
        0,
      ) /
      inside.length /
      2 ** 20;
    cores += c;
    memMiB += memAvg;
    peakMiB = Math.max(peakMiB, (b.peakBytes ?? 0) / 2 ** 20);
    perNode[node] = {
      cores: Math.round(c * 1000) / 1000,
      memMiB: Math.round(memAvg),
    };
  }
  return { seconds, cores, memMiB, peakMiBOneNode: peakMiB, perNode };
}

const idle = phaseUsage('idle');
const steady = phaseUsage('steady');
if (idle === null || steady === null)
  throw new Error('the pilot has no idle or steady samples');
const N = pilot.constructs;
const steadyMessages = pilot.verification.by_phase.steady?.acked ?? 0;
const messagesPerConstructMonth =
  (steadyMessages / steady.seconds / N) * MONTH_S;
const r2Idle = r2.phases.idle;
const r2Steady = r2.phases.steady;
if (r2Idle === undefined || r2Steady === undefined)
  throw new Error('no R2 operations for idle or steady');

// The fleet's floor (3 nodes up, constructs provisioned, no traffic) and what traffic adds per construct.
const measured = {
  fleet_floor: {
    cores: idle.cores,
    memMiB: idle.memMiB,
    r2ClassAPerMonth: (r2Idle.classA / r2Idle.seconds) * MONTH_S,
    r2ClassBPerMonth: (r2Idle.classB / r2Idle.seconds) * MONTH_S,
  },
  per_construct_at_pilot_traffic: {
    messagesPerMonth: messagesPerConstructMonth,
    cores: Math.max(0, steady.cores - idle.cores) / N,
    memMiB: Math.max(0, steady.memMiB - idle.memMiB) / N,
    r2ClassAPerMonth:
      (Math.max(
        0,
        r2Steady.classA / r2Steady.seconds - r2Idle.classA / r2Idle.seconds,
      ) *
        MONTH_S) /
      N,
    r2ClassBPerMonth:
      (Math.max(
        0,
        r2Steady.classB / r2Steady.seconds - r2Idle.classB / r2Idle.seconds,
      ) *
        MONTH_S) /
      N,
    storedMB: pilot.storage.fleet.bytes / N / 1e6,
  },
  per_message: {
    cpuSeconds:
      (Math.max(0, steady.cores - idle.cores) * steady.seconds) /
      Math.max(1, steadyMessages),
    r2ClassA:
      Math.max(
        0,
        r2Steady.classA - (r2Idle.classA / r2Idle.seconds) * r2Steady.seconds,
      ) / Math.max(1, steadyMessages),
    r2ClassB:
      Math.max(
        0,
        r2Steady.classB - (r2Idle.classB / r2Idle.seconds) * r2Steady.seconds,
      ) / Math.max(1, steadyMessages),
  },
  phases: { idle, steady },
  r2: { idle: r2Idle, steady: r2Steady },
};

// Our constructs as Durable Objects today (production, the measured window, scaled to 30 days).
const production = doUsage.environments.production;
if (production === undefined) throw new Error('no production usage');
const prod: NonNullable<typeof production> = production;
const scale = 30 / doUsage.window.days;
const doPrice = (
  u: {
    requests: number;
    activeSeconds: number;
    rowsRead: number;
    rowsWritten: number;
    storedBytesMax: number;
  },
  k = 1,
) => {
  const p = PRICES.durableObjects;
  return {
    requests: ((u.requests * scale * k) / 1e6) * p.requestsPerMillion,
    duration:
      ((u.activeSeconds * p.billedGB * scale * k) / 1e6) * p.gbSPerMillion,
    rowsRead: ((u.rowsRead * scale * k) / 1e6) * p.rowsReadPerMillion,
    rowsWritten: ((u.rowsWritten * scale * k) / 1e6) * p.rowsWrittenPerMillion,
    stored: ((u.storedBytesMax * k) / 1e9) * p.storedGBMonth,
  };
};
const sum = (o: Record<string, number>) =>
  Object.values(o).reduce((a, b) => a + b, 0);
const constructsToday = 3;
const doToday = doPrice(prod);
const doPerConstruct = doPrice(prod, 1 / constructsToday);
/** Durable Objects for n constructs like today's (`traffic`: times today's messages per construct): gross at list price, and net of the plan's included amounts. */
function durableObjectsFor(n: number, traffic = 1) {
  const k = (n / constructsToday) * traffic;
  const p = PRICES.durableObjects;
  const gross = doPrice(prod, k);
  const net = {
    requests:
      (Math.max(0, prod.requests * scale * k - p.included.requests) / 1e6) *
      p.requestsPerMillion,
    duration:
      (Math.max(
        0,
        prod.activeSeconds * p.billedGB * scale * k - p.included.gbS,
      ) /
        1e6) *
      p.gbSPerMillion,
    rowsRead:
      (Math.max(0, prod.rowsRead * scale * k - p.included.rowsRead) / 1e6) *
      p.rowsReadPerMillion,
    rowsWritten:
      (Math.max(0, prod.rowsWritten * scale * k - p.included.rowsWritten) /
        1e6) *
      p.rowsWrittenPerMillion,
    stored:
      Math.max(0, (prod.storedBytesMax * k) / 1e9 - p.included.storedGB) *
      p.storedGBMonth,
  };
  return { gross: sum(gross), net: sum(net) };
}

// Cell for n constructs with the pilot's traffic (Alfred-like: about 130k
// messages a month each, every one a full impulse). Nodes: at least three
// (each cell's writes are proved by a follower on another node); enough that
// two carry everything when one is lost or drained (each at most two thirds
// used); one machine type per provider.
const NODE = { gcp: 'e2-standard-4', hetzner: 'CX43' } as const;
// (the fallback only: each row takes the cheapest machine type that fits)
/** R2's floor as the pilot ran (health every 3 s, pointer and live values polled every second) and tuned (health every 30 s, polls every 5 s: the leases remain). */
const r2Floor = {
  asRun: {
    classA: measured.fleet_floor.r2ClassAPerMonth,
    classB: measured.fleet_floor.r2ClassBPerMonth,
  },
  tuned: {
    classA: 3 * (1 / (10 / 3)) * MONTH_S + 3 * (1 / 30) * MONTH_S,
    classB: 3 * (2 / 5) * MONTH_S + 3 * (1 / (10 / 3)) * MONTH_S,
  },
};
/** Production's messages per construct today: its ConstructCell requests over the pilot's requests per message (calls and alarm firings, measured). */
const REQUESTS_PER_MESSAGE = Number(
  process.env.PILOT_REQUESTS_PER_MESSAGE ?? 1.1,
);
const todayMessagesPerConstruct =
  ((prod.classes.ConstructCell?.requests ?? 0) * scale) /
  constructsToday /
  REQUESTS_PER_MESSAGE;
/** `traffic`: the share of the pilot's messages per construct (CPU and bucket operations scale with it; memory does not). */
function cellFor(
  n: number,
  provider: 'gcp' | 'hetzner',
  floor: 'asRun' | 'tuned',
  traffic = 1,
) {
  const pc = measured.per_construct_at_pilot_traffic;
  const cpuCores = measured.fleet_floor.cores + n * pc.cores * traffic;
  const memGiB = (measured.fleet_floor.memMiB + n * pc.memMiB) / 1024;
  // The cheapest machine type for the fleet: n nodes of it, enough that the
  // others carry a lost node's cells (each at most (n-1)/n used).
  const machines: Record<
    string,
    {
      vcpu: number;
      shared: boolean;
      memGiB: number;
      hourly?: number;
      monthly?: number;
    }
  > = provider === 'gcp' ? PRICES.gcp.machines : PRICES.hetzner.machines;
  const options = Object.entries(machines).map(([name, machine]) => {
    const usableCores = machine.vcpu * (machine.shared ? 0.5 : 1);
    const usableMem = machine.memGiB * 0.75;
    let nodes = 3;
    while (
      cpuCores / (nodes - 1) > usableCores ||
      memGiB / (nodes - 1) > usableMem
    )
      nodes++;
    return {
      name,
      nodes,
      cost:
        nodes *
        (monthly(machine) +
          (provider === 'gcp'
            ? PRICES.gcp.diskGB * PRICES.gcp.diskGBMonth
            : 0)),
    };
  });
  const best = options.sort((a, b) => a.cost - b.cost)[0] ?? {
    name: NODE[provider],
    nodes: 3,
    cost: 0,
  };
  const nodes = best.nodes;
  const hostCost = best.cost;
  const messages = n * pc.messagesPerMonth * traffic;
  const r2ClassA =
    r2Floor[floor].classA + messages * measured.per_message.r2ClassA;
  const r2ClassB =
    r2Floor[floor].classB + messages * measured.per_message.r2ClassB;
  const storedGB = (n * pc.storedMB) / 1000;
  const r2Cost =
    (Math.max(0, r2ClassA - PRICES.r2.free.classA) / 1e6) *
      PRICES.r2.classAPerMillion +
    (Math.max(0, r2ClassB - PRICES.r2.free.classB) / 1e6) *
      PRICES.r2.classBPerMillion +
    Math.max(0, storedGB - PRICES.r2.free.storageGB) * PRICES.r2.storageGBMonth;
  return {
    n,
    nodes,
    machine: best.name,
    hosts: round(hostCost),
    r2: round(r2Cost),
    total: round(hostCost + r2Cost),
    needs: { cpuCores: round(cpuCores, 2), memGiB: round(memGiB, 1) },
  };
}
/** Cell's smallest fleet: three of the cheapest machine that holds the floor (today's three constructs). */
function cellSmallest(provider: 'gcp' | 'hetzner', floor: 'asRun' | 'tuned') {
  const machines =
    provider === 'gcp' ? PRICES.gcp.machines : PRICES.hetzner.machines;
  const memGiB =
    (measured.fleet_floor.memMiB +
      constructsToday * measured.per_construct_at_pilot_traffic.memMiB) /
    1024;
  const [name, machine] = Object.entries(machines)
    .filter(([, m]) => m.memGiB * 0.75 * 2 >= memGiB)
    .sort((a, b) => monthly(a[1]) - monthly(b[1]))[0] ??
    Object.entries(machines)[0] ?? ['?', { vcpu: 0, shared: true, memGiB: 0 }];
  const hosts =
    3 *
    (monthly(machine) +
      (provider === 'gcp' ? PRICES.gcp.diskGB * PRICES.gcp.diskGBMonth : 0));
  const r2ClassA = r2Floor[floor].classA;
  const r2ClassB = r2Floor[floor].classB;
  const r2Cost =
    (Math.max(0, r2ClassA - PRICES.r2.free.classA) / 1e6) *
      PRICES.r2.classAPerMillion +
    (Math.max(0, r2ClassB - PRICES.r2.free.classB) / 1e6) *
      PRICES.r2.classBPerMillion;
  return {
    machine: name,
    hosts: round(hosts),
    r2: round(r2Cost),
    total: round(hosts + r2Cost),
  };
}
function monthly(m: { hourly?: number; monthly?: number }) {
  return m.monthly ?? (m.hourly ?? 0) * 730;
}
const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

const counts = [3, 10, 30, 100, 300, 1000, 3000];
// Two consistent views: every construct at today's traffic (the pilot's CPU per
// message scaled down, an upper bound: the pilot's messages are full impulses),
// and every construct at the pilot's (Alfred-like) traffic (Durable Objects
// scaled up from today's per-construct usage by messages).
const todayShare =
  todayMessagesPerConstruct /
  measured.per_construct_at_pilot_traffic.messagesPerMonth;
const table = {
  todays_traffic: {
    messages_per_construct_month: Math.round(todayMessagesPerConstruct),
    rows: counts.map((n) => ({
      constructs: n,
      durableObjects: durableObjectsFor(n),
      cellGcp: cellFor(n, 'gcp', 'tuned', todayShare),
      cellHetzner: cellFor(n, 'hetzner', 'tuned', todayShare),
    })),
  },
  alfred_like_traffic: {
    messages_per_construct_month: Math.round(
      measured.per_construct_at_pilot_traffic.messagesPerMonth,
    ),
    rows: counts.map((n) => ({
      constructs: n,
      durableObjects: durableObjectsFor(n, 1 / todayShare),
      cellGcp: cellFor(n, 'gcp', 'tuned'),
      cellHetzner: cellFor(n, 'hetzner', 'tuned'),
    })),
  },
};
const report = {
  prices: PRICES,
  measured,
  production_today: {
    window_days: doUsage.window.days,
    constructs: constructsToday,
    constructcell_requests_per_construct_month: Math.round(
      ((prod.classes.ConstructCell?.requests ?? 0) * scale) / constructsToday,
    ),
    durable_objects_month_gross: round(sum(doToday), 2),
    durable_objects_month_gross_breakdown: Object.fromEntries(
      Object.entries(doToday).map(([k, v]) => [k, round(v, 3)]),
    ),
    durable_objects_month_net_of_included: round(
      durableObjectsFor(constructsToday).net,
      2,
    ),
    durable_objects_per_construct_gross: round(sum(doPerConstruct), 3),
    cell_smallest_fleet: {
      gcp: {
        asRun: cellSmallest('gcp', 'asRun'),
        tuned: cellSmallest('gcp', 'tuned'),
      },
      hetzner: {
        asRun: cellSmallest('hetzner', 'asRun'),
        tuned: cellSmallest('hetzner', 'tuned'),
      },
    },
  },
  r2_floor: r2Floor,
  assumptions: {
    traffic:
      'each construct as the pilot drove it: about 130k messages a month, every one a full impulse (four model turns and a Worker Loader script); production today averages about 37k messages a construct, most far lighter',
    durable_objects_scaling:
      "n constructs like today's three on average (dominated by rows written), at list price, gross and net of the Workers Paid plan's included amounts",
    sizing:
      'at least three nodes; enough that the others carry a lost node (each at most (n-1)/n used); shared vCPUs counted at half; 75% of memory usable',
    excluded:
      'PlanetScale (used either way), the model provider, the web app on Workers, Workers Paid ($5, already paid), Cloudflare Tunnel (free)',
  },
  table,
};
writeFileSync(values.out as string, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  JSON.stringify(
    {
      measured: {
        fleet_floor: measured.fleet_floor,
        per_construct: measured.per_construct_at_pilot_traffic,
        per_message: measured.per_message,
      },
      production_today: report.production_today,
      table: Object.fromEntries(
        Object.entries(table).map(([view, t]) => [
          view,
          {
            messages: t.messages_per_construct_month,
            rows: t.rows.map((r) => ({
              n: r.constructs,
              do_gross: round(r.durableObjects.gross),
              do_net: round(r.durableObjects.net),
              gcp: `${r.cellGcp.total} (${r.cellGcp.nodes}x ${r.cellGcp.machine})`,
              hetzner: `${r.cellHetzner.total} (${r.cellHetzner.nodes}x ${r.cellHetzner.machine})`,
            })),
          },
        ]),
      ),
    },
    null,
    1,
  ),
);
