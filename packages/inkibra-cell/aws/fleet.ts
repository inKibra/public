// A fleet of Cell nodes on AWS: bare EC2 spot instances, no Kubernetes, the
// AWS counterpart of `gcp/fleet.ts`. A Pulumi program calls `awsFleet` once
// per fleet; it makes, under one name prefix:
//
//   - a VPC with one public subnet per zone and an internet gateway for
//     the nodes' outbound. The security group takes nothing from the
//     internet: the internet reaches the nodes only through a Cloudflare
//     Tunnel they dial out to (`tunnel`), and operators through SSM. (No
//     NAT gateway: a node's public address is outbound only.)
//   - the fleet's bucket: leases, release pointers, live values,
//     replication, checkpoints, the node artifacts and the node secrets;
//   - a role for the nodes with access to that bucket, and SSM;
//   - an Auto Scaling group of spot instances (`startup.sh` boots each one)
//     over several instance types.
//
// A node runs its cells' containers on its own Docker engine, from images
// the deploy saved in the bucket (`fleets/<fleet>/deploy/images/`).
//
// A node's secrets are objects under the bucket's `secrets/`, readable by
// the nodes' role: `fleet-<fleet>.key` and, with `tunnel`, `tunnel-token`.

import * as aws from '@pulumi/aws';
import * as pulumi from '@pulumi/pulumi';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type AwsFleetSettings = {
  /** Every resource's name starts with it (`cell-aws-trial`). */
  readonly prefix: string;
  /** The fleet's name: its routing table (`routing/<fleet>/`), its cells (`fleets/<fleet>/`), its key (`secrets/fleet-<fleet>.key`). */
  readonly fleet: string;
  readonly region: string;
  /** The availability zones the group may place nodes in, one subnet each. */
  readonly zones: readonly string[];
  /** The VPC's range; each zone's subnet is a /24 of it, in order. */
  readonly cidr: string;
  /** The bucket's (globally unique) name. */
  readonly bucket: string;
  /** The nodes' instance types, first preferred; spot capacity is taken from any. */
  readonly instanceTypes: readonly [string, ...string[]];
  readonly targetSize: number;
  /** The node's root volume, in GiB (container images and the pack cache live there). */
  readonly diskGb?: number;
  /** The node artifact's object key in the bucket (`artifacts/cell-<sha>.tar.gz`). */
  readonly artifact: string;
  readonly runtime: {
    /** A cell's idle time before it is evicted (INKIBRA_CELL_IDLE_MS). */
    readonly idleMs: number;
    /** Warm executors per release on a node (INKIBRA_CELL_WARM_EXECUTORS). */
    readonly warmExecutors: number;
    /** Followers each node's log recruits (CELLD_LOG_FOLLOWERS). */
    readonly logFollowers: number;
    /** How long an alarm firing may run on every node (CELLD_ALARM_DEADLINE_MS). */
    readonly alarmDeadlineMs?: number;
  };
  /** The nodes run `cloudflared` with `secrets/tunnel-token`. */
  readonly tunnel: boolean;
  readonly tags: Readonly<Record<string, string>>;
  /** Objects to write under `secrets/` before the nodes boot, by name (`fleet-<fleet>.key`, `tunnel-token`). */
  readonly nodeSecrets?: Readonly<Record<string, pulumi.Input<string>>>;
};

export type AwsFleet = {
  readonly bucket: aws.s3.BucketV2;
  readonly group: aws.autoscaling.Group;
  readonly nodeRole: aws.iam.Role;
  readonly vpc: aws.ec2.Vpc;
  readonly subnets: aws.ec2.Subnet[];
  readonly securityGroup: aws.ec2.SecurityGroup;
};

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** The `index`th /24 of a /16 (`10.82.0.0/16`, 1 → `10.82.1.0/24`). */
function subnetCidr(cidr: string, index: number): string {
  const [a, b] = cidr.split('.');
  return `${a}.${b}.${index}.0/24`;
}

export function awsFleet(settings: AwsFleetSettings): AwsFleet {
  const { prefix, region, tags } = settings;
  const named = (name: string) => ({ ...tags, Name: name });

  // --- the network ------------------------------------------------------------
  const vpc = new aws.ec2.Vpc(prefix, {
    cidrBlock: settings.cidr,
    enableDnsHostnames: true,
    enableDnsSupport: true,
    tags: named(prefix),
  });
  const gateway = new aws.ec2.InternetGateway(prefix, {
    vpcId: vpc.id,
    tags: named(prefix),
  });
  const routes = new aws.ec2.RouteTable(prefix, {
    vpcId: vpc.id,
    routes: [{ cidrBlock: '0.0.0.0/0', gatewayId: gateway.id }],
    tags: named(prefix),
  });
  const subnets = settings.zones.map((zone, index) => {
    const subnet = new aws.ec2.Subnet(`${prefix}-${zone}`, {
      vpcId: vpc.id,
      availabilityZone: zone,
      cidrBlock: subnetCidr(settings.cidr, index + 1),
      mapPublicIpOnLaunch: true,
      tags: named(`${prefix}-${zone}`),
    });
    new aws.ec2.RouteTableAssociation(`${prefix}-${zone}`, {
      subnetId: subnet.id,
      routeTableId: routes.id,
    });
    return subnet;
  });
  // Nothing from the internet. Within the fleet: everything, so celld's listeners (7000-7002), container
  // ports and the browser's CDP reach each other.
  const securityGroup = new aws.ec2.SecurityGroup(prefix, {
    vpcId: vpc.id,
    description: `inKibra Cell ${settings.fleet}: nodes and their containers`,
    ingress: [
      { protocol: '-1', fromPort: 0, toPort: 0, self: true },
      { protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: [settings.cidr] },
    ],
    egress: [
      { protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'] },
    ],
    tags: named(prefix),
  });

  // --- the bucket ---------------------------------------------------------------
  const bucket = new aws.s3.BucketV2(prefix, {
    bucket: settings.bucket,
    forceDestroy: true,
    tags,
  });
  new aws.s3.BucketPublicAccessBlock(prefix, {
    bucket: bucket.id,
    blockPublicAcls: true,
    blockPublicPolicy: true,
    ignorePublicAcls: true,
    restrictPublicBuckets: true,
  });
  const secrets = Object.entries(settings.nodeSecrets ?? {}).map(
    ([name, content]) =>
      new aws.s3.BucketObjectv2(`${prefix}-secret-${name}`, {
        bucket: bucket.id,
        key: `secrets/${name}`,
        content: pulumi.secret(content),
        contentType: 'text/plain',
        serverSideEncryption: 'AES256',
      }),
  );

  // --- the nodes' identity ------------------------------------------------------
  const nodeRole = new aws.iam.Role(`${prefix}-node`, {
    name: `${prefix}-node`,
    assumeRolePolicy: aws.iam.getPolicyDocumentOutput({
      statements: [
        {
          actions: ['sts:AssumeRole'],
          principals: [{ type: 'Service', identifiers: ['ec2.amazonaws.com'] }],
        },
      ],
    }).json,
    tags,
  });
  // Shell access through Session Manager (no SSH, no inbound port).
  new aws.iam.RolePolicyAttachment(`${prefix}-node-ssm`, {
    role: nodeRole.name,
    policyArn: 'arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore',
  });
  new aws.iam.RolePolicy(`${prefix}-node`, {
    role: nodeRole.id,
    policy: bucket.arn.apply((bucketArn) =>
      JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'FleetBucket',
            Effect: 'Allow',
            Action: ['s3:ListBucket', 's3:GetBucketLocation'],
            Resource: bucketArn,
          },
          {
            Sid: 'FleetObjects',
            Effect: 'Allow',
            Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
            Resource: `${bucketArn}/*`,
          },
        ],
      }),
    ),
  });
  const profile = new aws.iam.InstanceProfile(`${prefix}-node`, {
    name: `${prefix}-node`,
    role: nodeRole.name,
  });

  // --- the nodes ------------------------------------------------------------------
  // Ubuntu 24.04, as on GCP (bubblewrap and docker.io from its archive).
  const ami = aws.ssm.getParameterOutput({
    name: '/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id',
  }).value;
  // The boot script reads its settings from these lines (the counterpart
  // of the GCP template's metadata).
  const userData = bucket.bucket.apply((bucketName) =>
    Buffer.from(
      readFileSync(here('./startup.sh'), 'utf8').replace(
        '# @settings',
        [
          `CELL_BUCKET=${bucketName}`,
          `CELL_REGION=${region}`,
          `CELL_FLEET=${settings.fleet}`,
          `CELL_ARTIFACT=${settings.artifact}`,
          `CELL_IDLE_MS=${settings.runtime.idleMs}`,
          `CELL_WARM_EXECUTORS=${settings.runtime.warmExecutors}`,
          `CELL_LOG_FOLLOWERS=${settings.runtime.logFollowers}`,
          `CELL_ALARM_DEADLINE_MS=${settings.runtime.alarmDeadlineMs ?? 900000}`,
          `CELL_TUNNEL=${settings.tunnel ? 'on' : 'off'}`,
        ].join('\n'),
      ),
    ).toString('base64'),
  );
  const [instanceType, ...fallbacks] = settings.instanceTypes;
  const template = new aws.ec2.LaunchTemplate(prefix, {
    namePrefix: `${prefix}-`,
    imageId: ami,
    instanceType,
    iamInstanceProfile: { arn: profile.arn },
    vpcSecurityGroupIds: [securityGroup.id],
    userData,
    metadataOptions: {
      httpEndpoint: 'enabled',
      httpTokens: 'required',
      // Containers on the node must not reach the node's role.
      httpPutResponseHopLimit: 1,
    },
    blockDeviceMappings: [
      {
        deviceName: '/dev/sda1',
        ebs: {
          volumeSize: settings.diskGb ?? 40,
          volumeType: 'gp3',
          deleteOnTermination: 'true',
        },
      },
    ],
    tagSpecifications: [
      { resourceType: 'instance', tags: named(`${prefix}-node`) },
      { resourceType: 'volume', tags: named(`${prefix}-node`) },
    ],
    tags,
  });
  const group = new aws.autoscaling.Group(
    prefix,
    {
      name: prefix,
      vpcZoneIdentifiers: subnets.map((subnet) => subnet.id),
      desiredCapacity: settings.targetSize,
      minSize: 0,
      maxSize: Math.max(settings.targetSize * 2, settings.targetSize + 1),
      healthCheckType: 'EC2',
      healthCheckGracePeriod: 600,
      capacityRebalance: true,
      mixedInstancesPolicy: {
        launchTemplate: {
          launchTemplateSpecification: {
            launchTemplateId: template.id,
            version: '$Latest',
          },
          overrides: [instanceType, ...fallbacks].map((type) => ({
            instanceType: type,
          })),
        },
        instancesDistribution: {
          onDemandBaseCapacity: 0,
          onDemandPercentageAboveBaseCapacity: 0,
          spotAllocationStrategy: 'price-capacity-optimized',
        },
      },
      // A new runtime reaches a node when the group replaces it
      // (ops/roll-aws.sh pushes it one node at a time, as ops/roll.sh on GCP).
      tags: Object.entries(named(`${prefix}-node`)).map(([key, value]) => ({
        key,
        value,
        propagateAtLaunch: true,
      })),
    },
    { dependsOn: secrets },
  );

  return {
    bucket,
    group,
    nodeRole,
    vpc,
    subnets,
    securityGroup,
  };
}
