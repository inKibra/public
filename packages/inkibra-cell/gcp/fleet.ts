// A fleet of Cell nodes on GCP: bare spot VMs, no Kubernetes. A Pulumi
// program calls `gcpFleet` once per fleet (the soak's stack, an operator's
// fleet stack); it makes, under one name prefix:
//
//   - a VPC with one subnet, Private Google Access on (the bucket without
//     leaving Google's network), Cloud NAT for the rest of the outbound;
//     no external IPs: the internet reaches the nodes only through a
//     Cloudflare Tunnel the nodes dial out to (`tunnel`), and operators
//     through IAP;
//   - the fleet's bucket: leases, release pointers, live values,
//     replication, checkpoints, the node artifacts and the node secrets;
//   - a service account for the nodes with access to that bucket only, and
//     an HMAC key for its S3-compatible API;
//   - a regional managed instance group of spot VMs (`startup.sh` boots each
//     one), autohealed on celld's node-local `/healthz`; and optionally
//     (`standardSize`) a second group of standard VMs beside it, a floor of
//     nodes preemption cannot take;
//   - optionally (`costGuard`), a budget topic and a kill switch that resizes
//     the group to 0 past a cost.
//
// A node's secrets are objects under the bucket's `secrets/`, readable by the
// nodes' account: `fleet-<fleet>.key` (the fleet's private key, which opens
// its environments' sealed configuration) and, with `tunnel`,
// `tunnel-token` (its Cloudflare Tunnel connector token). `nodeSecrets`
// puts them there before any node boots; the soak's were put by hand.

import * as gcp from '@pulumi/gcp';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type GcpFleetSettings = {
  /** Every resource's name starts with it (`cell-soak`). */
  readonly prefix: string;
  /** The fleet's name: its routing table (`routing/<fleet>/`), its cells (`fleets/<fleet>/`), its key (`secrets/fleet-<fleet>.key`). */
  readonly fleet: string;
  readonly project: string;
  readonly region: string;
  /** The zones the group may place nodes in. */
  readonly zones: readonly string[];
  /** The subnet's range. */
  readonly cidr: string;
  /** The bucket's (globally unique) name. */
  readonly bucket: string;
  /** The nodes' machine type first; any others, the group's fallback when it is stocked out. */
  readonly machineTypes: readonly [string, ...string[]];
  /** The main group's nodes: spot unless `spot` is false. */
  readonly targetSize: number;
  /**
   * Standard (not spot) nodes beside a spot group, in a group of their own
   * (`<prefix>-standard`): the fleet keeps serving when its spot nodes are
   * preempted or stocked out, and their cells drain to these. Absent: none.
   */
  readonly standardSize?: number;
  /** The node artifact's object name in the bucket (`artifacts/cell-<sha>.tar.gz`). */
  readonly artifact: string;
  readonly runtime: {
    /** A cell's idle time before it is evicted (INKIBRA_CELL_IDLE_MS). */
    readonly idleMs: number;
    /** Warm executors per release on a node (INKIBRA_CELL_WARM_EXECUTORS). */
    readonly warmExecutors: number;
    /** Followers each node's log recruits (CELLD_LOG_FOLLOWERS). */
    readonly logFollowers: number;
    /**
     * How long an alarm firing may run on every node of the fleet
     * (CELLD_ALARM_DEADLINE_MS); absent, celld's 15 minutes. A workflow's
     * delivery runs in an alarm: keep it above the longest
     * `workflow.timeoutMs` of the fleet's deployments.
     */
    readonly alarmDeadlineMs?: number;
  };
  /**
   * Spot VMs (preemptible, much cheaper; the group restarts a preempted
   * one), by default. `false` for a fleet whose nodes should not be taken
   * away under it (an install people work in all day).
   */
  readonly spot?: boolean;
  /** The nodes run `cloudflared` with `secrets/tunnel-token`. */
  readonly tunnel: boolean;
  readonly labels: Readonly<Record<string, string>>;
  /** Objects to write under `secrets/` before the nodes boot, by name (`fleet-<fleet>.key`, `tunnel-token`). */
  readonly nodeSecrets?: Readonly<Record<string, pulumi.Input<string>>>;
  readonly costGuard?: {
    /** Resize the group to 0 once the month's cost passes this. */
    readonly killAtUsd: number;
    /** A budget Pulumi makes; absent, an administrator makes it in the billing console, on `budgetTopic`. */
    readonly budget?: { readonly billingAccount: string; readonly usd: number };
  };
};

export type GcpFleet = {
  readonly bucket: gcp.storage.Bucket;
  readonly group: gcp.compute.RegionInstanceGroupManager;
  /** The standard nodes beside a spot group (`standardSize`). */
  readonly standardGroup: gcp.compute.RegionInstanceGroupManager | undefined;
  readonly nodeAccount: gcp.serviceaccount.Account;
  readonly hmac: gcp.storage.HmacKey;
  /** The topic the budget notifies (with `costGuard`). */
  readonly budgetTopic: pulumi.Output<string> | undefined;
};

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export function gcpFleet(settings: GcpFleetSettings): GcpFleet {
  const { prefix, region, labels } = settings;

  // --- the network ----------------------------------------------------------
  const network = new gcp.compute.Network(prefix, {
    autoCreateSubnetworks: false,
    routingMode: 'REGIONAL',
  });
  const subnet = new gcp.compute.Subnetwork(prefix, {
    network: network.id,
    region,
    ipCidrRange: settings.cidr,
    privateIpGoogleAccess: true,
  });
  const router = new gcp.compute.Router(prefix, {
    network: network.id,
    region,
  });
  new gcp.compute.RouterNat(prefix, {
    router: router.name,
    region,
    natIpAllocateOption: 'AUTO_ONLY',
    sourceSubnetworkIpRangesToNat: 'ALL_SUBNETWORKS_ALL_IP_RANGES',
    // Every Postgres branch of a provider can sit behind one address (all
    // of PlanetScale's behind one PgBouncer), and NAT's default of 64 ports
    // per node for one address and port capped a node at 64 connections to
    // all of them: past that, connections were dropped. Ports grow with use.
    enableEndpointIndependentMapping: false,
    enableDynamicPortAllocation: true,
    minPortsPerVm: 64,
    maxPortsPerVm: 8192,
    logConfig: { enable: true, filter: 'ERRORS_ONLY' },
  });
  // Node to node: celld's public and internal listeners, the app process.
  new gcp.compute.Firewall(`${prefix}-internal`, {
    network: network.id,
    sourceRanges: [settings.cidr],
    targetTags: ['cell-node'],
    allows: [{ protocol: 'tcp', ports: ['7000-7002'] }],
  });
  // Google's health checkers, for autohealing (celld's /healthz on 7000).
  new gcp.compute.Firewall(`${prefix}-health`, {
    network: network.id,
    sourceRanges: ['35.191.0.0/16', '130.211.0.0/22'],
    targetTags: ['cell-node'],
    allows: [{ protocol: 'tcp', ports: ['7000'] }],
  });
  // SSH through Identity-Aware Proxy only (no external IPs).
  new gcp.compute.Firewall(`${prefix}-iap`, {
    network: network.id,
    sourceRanges: ['35.235.240.0/20'],
    targetTags: ['cell-node'],
    allows: [{ protocol: 'tcp', ports: ['22'] }],
  });

  // --- the bucket and the nodes' identity -----------------------------------
  const bucket = new gcp.storage.Bucket(prefix, {
    name: settings.bucket,
    location: region.toUpperCase(),
    uniformBucketLevelAccess: true,
    publicAccessPrevention: 'enforced',
    forceDestroy: true,
    labels,
  });
  const nodeAccount = new gcp.serviceaccount.Account(`${prefix}-node`, {
    accountId: `${prefix}-node`,
    displayName: `inKibra Cell ${settings.fleet} node (its bucket only)`,
  });
  new gcp.storage.BucketIAMMember(`${prefix}-node-bucket`, {
    bucket: bucket.name,
    role: 'roles/storage.objectAdmin',
    member: pulumi.interpolate`serviceAccount:${nodeAccount.email}`,
  });
  // For the S3-compatible XML API (ConstructCell's attachments binding speaks S3).
  const hmac = new gcp.storage.HmacKey(`${prefix}-node`, {
    serviceAccountEmail: nodeAccount.email,
  });
  const secrets = Object.entries(settings.nodeSecrets ?? {}).map(
    ([name, content]) =>
      new gcp.storage.BucketObject(`${prefix}-secret-${name}`, {
        bucket: bucket.name,
        name: `secrets/${name}`,
        content: pulumi.secret(content),
        contentType: 'text/plain',
      }),
  );

  // --- the nodes --------------------------------------------------------------
  const [machineType, ...fallbacks] = settings.machineTypes;
  const standardScheduling = {
    provisioningModel: 'STANDARD',
    preemptible: false,
    automaticRestart: true,
    onHostMaintenance: 'MIGRATE',
  };
  const spotScheduling = {
    provisioningModel: 'SPOT',
    preemptible: true,
    automaticRestart: false,
    onHostMaintenance: 'TERMINATE',
    // A managed group takes only STOP for spot VMs; it restarts a preempted one.
    instanceTerminationAction: 'STOP',
  };
  const nodeTemplate = (
    name: string,
    scheduling: typeof standardScheduling | typeof spotScheduling,
  ) =>
    new gcp.compute.RegionInstanceTemplate(name, {
      region,
      namePrefix: `${name}-`,
      machineType,
      tags: ['cell-node'],
      labels,
      disks: [
        {
          boot: true,
          autoDelete: true,
          sourceImage: 'ubuntu-os-cloud/ubuntu-2404-lts-amd64',
          diskSizeGb: 20,
          diskType: 'pd-balanced',
        },
      ],
      networkInterfaces: [{ subnetwork: subnet.id }],
      scheduling,
      serviceAccount: {
        email: nodeAccount.email,
        scopes: ['https://www.googleapis.com/auth/devstorage.read_write'],
      },
      metadata: {
        'startup-script': readFileSync(here('./startup.sh'), 'utf8'),
        'cell-bucket': bucket.name,
        'cell-fleet': settings.fleet,
        'cell-artifact': settings.artifact,
        'cell-idle-ms': String(settings.runtime.idleMs),
        'cell-warm-executors': String(settings.runtime.warmExecutors),
        'cell-log-followers': String(settings.runtime.logFollowers),
        ...(settings.runtime.alarmDeadlineMs === undefined
          ? {}
          : {
              'cell-alarm-deadline-ms': String(
                settings.runtime.alarmDeadlineMs,
              ),
            }),
        'cell-tunnel': settings.tunnel ? 'on' : 'off',
        'enable-oslogin': 'TRUE',
      },
    });
  const health = new gcp.compute.RegionHealthCheck(prefix, {
    region,
    checkIntervalSec: 10,
    timeoutSec: 5,
    healthyThreshold: 2,
    unhealthyThreshold: 6,
    httpHealthCheck: { port: 7000, requestPath: '/healthz' },
  });
  const nodeGroup = (
    name: string,
    template: gcp.compute.RegionInstanceTemplate,
    targetSize: number,
  ) =>
    new gcp.compute.RegionInstanceGroupManager(
      name,
      {
        name,
        region,
        baseInstanceName: name,
        targetSize,
        distributionPolicyZones: [...settings.zones],
        // BALANCED: spread across zones, but a stocked-out zone may be skipped (instance
        // flexibility allows only ANY, ANY_SINGLE_ZONE and BALANCED).
        distributionPolicyTargetShape: 'BALANCED',
        versions: [{ instanceTemplate: template.selfLink, name: 'primary' }],
        instanceFlexibilityPolicy: {
          instanceSelections: [
            { name: 'first', rank: 1, machineTypes: [machineType] },
            ...(fallbacks.length > 0
              ? [{ name: 'second', rank: 2, machineTypes: fallbacks }]
              : []),
          ],
        },
        autoHealingPolicies: { healthCheck: health.id, initialDelaySec: 600 },
        // inKibra/core#1480: the fleet's runtime is the `artifact` (celld, the
        // executor host, the shim, the pinned Bun); a node fetches it at boot.
        // Updates are opportunistic: a new runtime reaches a node only when the
        // group recreates it (autohealing, a scale-up, a replacement), so a less
        // urgent runtime spreads by itself. `ops/roll.sh` pushes it now, one
        // node at a time: a new node first, then an old one drains to warm peers.
        // (A proactive update was tried and set aside: a regional group's fixed
        // surge is 0 or at least its zone count, so a small fleet is replaced all
        // at once, every cell moving to cold nodes: runtime-roll drill 1.)
        updatePolicy: {
          type: 'OPPORTUNISTIC',
          minimalAction: 'REPLACE',
          instanceRedistributionType: 'NONE',
          maxSurgeFixed: 0,
          maxUnavailableFixed: settings.zones.length,
        },
      },
      { dependsOn: secrets },
    );
  const group = nodeGroup(
    prefix,
    nodeTemplate(
      prefix,
      settings.spot === false ? standardScheduling : spotScheduling,
    ),
    settings.targetSize,
  );
  const standardGroup =
    settings.spot !== false && (settings.standardSize ?? 0) > 0
      ? nodeGroup(
          `${prefix}-standard`,
          nodeTemplate(`${prefix}-standard`, standardScheduling),
          settings.standardSize ?? 0,
        )
      : undefined;

  return {
    bucket,
    group,
    standardGroup,
    nodeAccount,
    hmac,
    budgetTopic:
      settings.costGuard === undefined
        ? undefined
        : costGuard(settings, bucket, group, settings.costGuard),
  };
}

// The kill switch: a function on the budget's topic that resizes the (main)
// group to 0 once the cost passes `killAtUsd`. It runs as its own account, allowed to
// change the project's instance groups and nothing else. The budget itself
// is made in the billing console by the billing account's administrator,
// unless `budget` names the account (the deployer then needs a billing role).
function costGuard(
  settings: GcpFleetSettings,
  bucket: gcp.storage.Bucket,
  group: gcp.compute.RegionInstanceGroupManager,
  guard: NonNullable<GcpFleetSettings['costGuard']>,
): pulumi.Output<string> {
  const { prefix, project, region, labels } = settings;
  const topic = new gcp.pubsub.Topic(`${prefix}-budget`, { labels });
  if (guard.budget !== undefined)
    new gcp.billing.Budget(prefix, {
      billingAccount: guard.budget.billingAccount,
      displayName: `inkibra-cell ${settings.fleet}`,
      budgetFilter: { projects: [`projects/${project}`] },
      amount: {
        specifiedAmount: {
          currencyCode: 'USD',
          units: String(guard.budget.usd),
        },
      },
      thresholdRules: [
        { thresholdPercent: 0.5 },
        { thresholdPercent: 0.9 },
        { thresholdPercent: 1.0 },
      ],
      allUpdatesRule: { pubsubTopic: topic.id },
    });
  const killAccount = new gcp.serviceaccount.Account(`${prefix}-kill`, {
    accountId: `${prefix}-kill`,
    displayName: `inKibra Cell ${settings.fleet} kill switch`,
  });
  const member = pulumi.interpolate`serviceAccount:${killAccount.email}`;
  new gcp.projects.IAMMember(`${prefix}-kill-compute`, {
    project,
    role: 'roles/compute.instanceAdmin.v1',
    member,
  });
  // Eventarc delivers the topic's messages to the function as this account.
  new gcp.projects.IAMMember(`${prefix}-kill-receiver`, {
    project,
    role: 'roles/eventarc.eventReceiver',
    member,
  });
  new gcp.projects.IAMMember(`${prefix}-kill-invoker`, {
    project,
    role: 'roles/run.invoker',
    member,
  });
  // A 2nd-gen function is built by Cloud Build as the project's default
  // compute account, which new projects no longer give the builder role.
  const projectNumber = gcp.organizations.getProjectOutput({
    projectId: project,
  }).number;
  new gcp.projects.IAMMember(`${prefix}-build`, {
    project,
    role: 'roles/cloudbuild.builds.builder',
    member: pulumi.interpolate`serviceAccount:${projectNumber}-compute@developer.gserviceaccount.com`,
  });
  const source = new gcp.storage.BucketObject(`${prefix}-kill-switch-source`, {
    bucket: bucket.name,
    name: 'functions/kill-switch.zip',
    source: new pulumi.asset.FileArchive(here('./kill-switch')),
  });
  new gcp.cloudfunctionsv2.Function(`${prefix}-kill`, {
    location: region,
    buildConfig: {
      runtime: 'nodejs22',
      entryPoint: 'killSwitch',
      source: { storageSource: { bucket: bucket.name, object: source.name } },
    },
    serviceConfig: {
      maxInstanceCount: 1,
      availableMemory: '256M',
      timeoutSeconds: 60,
      serviceAccountEmail: killAccount.email,
      environmentVariables: {
        GROUP: group.name,
        REGION: region,
        PROJECT: project,
        KILL_AT_USD: String(guard.killAtUsd),
      },
    },
    eventTrigger: {
      triggerRegion: region,
      eventType: 'google.cloud.pubsub.topic.v1.messagePublished',
      pubsubTopic: topic.id,
      retryPolicy: 'RETRY_POLICY_DO_NOT_RETRY',
      serviceAccountEmail: killAccount.email,
    },
  });
  return topic.id;
}
