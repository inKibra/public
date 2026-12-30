// Pulumi resources for AWS SES inbound email -> Cell Worker `/__cell/email`.
// Creates: SES domain identity (+ Route 53 MX/DKIM when `hostedZoneId` is
// given), private S3 bucket (`raw/` with lifecycle expiry), IAM role,
// Lambda running `cloudflare/bridge/ses.ts`, and SES Receipt Rule.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as aws from '@pulumi/aws';
import * as pulumi from '@pulumi/pulumi';

export type SesInboundOptions = {
  /** Receiving mail domain (e.g. `inbox.example.com`). */
  domain: string;
  /** AWS region where SES Email Receiving is configured (`us-west-2`, `us-east-1`, or `eu-west-1`). */
  region: string;
  /** Public or internal base URL of the Cell Worker (e.g. `https://work.example.com`). */
  fleetUrl: pulumi.Input<string>;
  /** Shared HMAC secret matching the Worker's `bridge.secret`. */
  bridgeSecret: pulumi.Input<string>;
  /** Path to a prebuilt zip containing `index.mjs`; omitted, bundles `../cloudflare/bridge/ses.ts` automatically. */
  lambdaZipPath?: string;
  /** Route 53 hosted zone ID for MX + DKIM records; omit if DNS is managed externally. */
  hostedZoneId?: pulumi.Input<string>;
  /** Additional receiving domains sharing the same S3 bucket, Lambda bridge, and SES receipt rule. */
  extraDomains?: readonly { domain: string; hostedZoneId?: pulumi.Input<string> }[];
  /** Existing SES receipt rule set name (default `inbound`). */
  ruleSetName?: string;
  /** Whether to create and activate the rule set (default `true`; set `false` when adding a rule to an existing active set). */
  manageRuleSet?: boolean;
  /** S3 bucket name override (default `ses-inbound-<accountId>-<sanitized-domain>`). */
  bucketName?: string;
  /** Lambda function name override (default Pulumi auto-name). */
  functionName?: string;
  /** IAM role name override (default Pulumi auto-name). */
  roleName?: string;
  /** Inline IAM RolePolicy name override (default Pulumi auto-name). */
  rolePolicyName?: string;
  /** Lambda invoke Permission statementId override (default Pulumi auto-name). */
  permissionStatementId?: string;
  /** Lambda CPU architecture (default `arm64`). */
  architecture?: 'arm64' | 'x86_64';
  /** Lambda memory size in MB (default `256`). */
  memorySize?: number;
  /** Days to retain raw MIME objects in S3 before expiry (default `7`). */
  rawRetentionDays?: number;
  /** Optional verified SES sender address used when a Worker calls `message.forward()`. */
  forwardFrom?: pulumi.Input<string>;
};

function defaultSesBridgeArchive(): pulumi.asset.Archive {
  const here = dirname(fileURLToPath(import.meta.url));
  const entry = join(here, '../cloudflare/bridge/ses.ts');
  const dir = mkdtempSync(join(tmpdir(), 'cell-ses-pulumi-'));
  try {
    const out = join(dir, 'index.mjs');
    const bunBin =
      process.env.CELL_BUN_BIN ??
      (typeof (globalThis as Record<string, unknown>).Bun !== 'undefined'
        ? process.execPath
        : 'bun');
    const built = spawnSync(
      bunBin,
      [
        'build',
        entry,
        '--target',
        'node',
        '--format',
        'esm',
        '--minify',
        '--outfile',
        out,
      ],
      { encoding: 'utf8' },
    );
    if (built.status !== 0)
      throw new Error(
        `sesInboundBridge: bundling ${entry} failed: ${built.stderr ?? built.error?.message ?? 'unknown error'}`,
      );
    const code = readFileSync(out, 'utf8');
    return new pulumi.asset.AssetArchive({
      'index.mjs': new pulumi.asset.StringAsset(code),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export type SesInboundResult = {
  bucket: aws.s3.BucketV2;
  lambda: aws.lambda.Function;
  rule: aws.ses.ReceiptRule;
  identity: aws.sesv2.EmailIdentity;
};

export function sesInboundBridge(
  name: string,
  options: SesInboundOptions,
  opts?: pulumi.ComponentResourceOptions,
): SesInboundResult {
  const caller = aws.getCallerIdentityOutput({});
  const ruleSetName = options.ruleSetName ?? 'inbound';
  const ruleName = options.domain.replace(/[^a-zA-Z0-9-]/g, '-');
  const retentionDays = options.rawRetentionDays ?? 7;

  const identity = new aws.sesv2.EmailIdentity(
    `${name}-identity`,
    { emailIdentity: options.domain },
    opts,
  );

  if (options.hostedZoneId !== undefined) {
    new aws.route53.Record(
      `${name}-mx`,
      {
        zoneId: options.hostedZoneId,
        name: options.domain,
        type: 'MX',
        ttl: 300,
        records: [`10 inbound-smtp.${options.region}.amazonaws.com`],
      },
      opts,
    );
    identity.dkimSigningAttributes.apply((dkim) => {
      const tokens = dkim?.tokens ?? [];
      tokens.forEach((token, idx) => {
        new aws.route53.Record(
          `${name}-dkim-${idx}`,
          {
            zoneId: options.hostedZoneId!,
            name: `${token}._domainkey.${options.domain}`,
            type: 'CNAME',
            ttl: 300,
            records: [`${token}.dkim.amazonses.com`],
          },
          opts,
        );
      });
    });
  }

  for (const extra of options.extraDomains ?? []) {
    const slug = extra.domain.replace(/[^a-zA-Z0-9-]/g, '-');
    const extraIdentity = new aws.sesv2.EmailIdentity(
      `${name}-extra-${slug}-identity`,
      { emailIdentity: extra.domain },
      opts,
    );
    if (extra.hostedZoneId !== undefined) {
      new aws.route53.Record(
        `${name}-extra-${slug}-mx`,
        {
          zoneId: extra.hostedZoneId,
          name: extra.domain,
          type: 'MX',
          ttl: 300,
          records: [`10 inbound-smtp.${options.region}.amazonaws.com`],
        },
        opts,
      );
      extraIdentity.dkimSigningAttributes.apply((dkim) => {
        const tokens = dkim?.tokens ?? [];
        tokens.forEach((token, idx) => {
          new aws.route53.Record(
            `${name}-extra-${slug}-dkim-${idx}`,
            {
              zoneId: extra.hostedZoneId!,
              name: `${token}._domainkey.${extra.domain}`,
              type: 'CNAME',
              ttl: 300,
              records: [`${token}.dkim.amazonses.com`],
            },
            opts,
          );
        });
      });
    }
  }

  const bucket = new aws.s3.BucketV2(
    `${name}-bucket`,
    {
      bucket:
        options.bucketName ??
        pulumi.interpolate`ses-inbound-${caller.accountId}-${ruleName}`,
    },
    opts,
  );

  new aws.s3.BucketPublicAccessBlock(
    `${name}-bucket-pab`,
    {
      bucket: bucket.id,
      blockPublicAcls: true,
      ignorePublicAcls: true,
      blockPublicPolicy: true,
      restrictPublicBuckets: true,
    },
    opts,
  );

  new aws.s3.BucketLifecycleConfigurationV2(
    `${name}-bucket-lifecycle`,
    {
      bucket: bucket.id,
      rules: [
        {
          id: 'expire-raw-mime',
          status: 'Enabled',
          filter: { prefix: 'raw/' },
          expiration: { days: retentionDays },
        },
      ],
    },
    opts,
  );

  const ruleArn = pulumi.interpolate`arn:aws:ses:${options.region}:${caller.accountId}:receipt-rule-set/${ruleSetName}:receipt-rule/${ruleName}`;

  const bucketPolicy = new aws.s3.BucketPolicy(
    `${name}-bucket-policy`,
    {
      bucket: bucket.id,
      policy: pulumi
        .all([bucket.arn, caller.accountId, ruleArn])
        .apply(([bucketArn, accountId, sourceArn]) =>
          JSON.stringify({
            Version: '2012-10-17',
            Statement: [
              {
                Sid: 'AllowSESPuts',
                Effect: 'Allow',
                Principal: { Service: 'ses.amazonaws.com' },
                Action: 's3:PutObject',
                Resource: `${bucketArn}/raw/*`,
                Condition: {
                  StringEquals: {
                    'AWS:SourceAccount': accountId,
                    'AWS:SourceArn': sourceArn,
                  },
                },
              },
            ],
          }),
        ),
    },
    opts,
  );

  const role = new aws.iam.Role(
    `${name}-role`,
    {
      ...(options.roleName ? { name: options.roleName } : {}),
      assumeRolePolicy: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      }),
    },
    opts,
  );

  new aws.iam.RolePolicyAttachment(
    `${name}-logs`,
    {
      role: role.name,
      policyArn:
        'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
    },
    opts,
  );

  new aws.iam.RolePolicy(
    `${name}-s3-read`,
    {
      ...(options.rolePolicyName ? { name: options.rolePolicyName } : {}),
      role: role.id,
      policy: bucket.arn.apply((bucketArn) =>
        JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: ['s3:GetObject'],
              Resource: `${bucketArn}/raw/*`,
            },
            ...(options.forwardFrom
              ? [
                  {
                    Effect: 'Allow',
                    Action: ['ses:SendRawEmail', 'ses:SendEmail'],
                    Resource: '*',
                  },
                ]
              : []),
          ],
        }),
      ),
    },
    opts,
  );

  const lambda = new aws.lambda.Function(
    `${name}-fn`,
    {
      ...(options.functionName ? { name: options.functionName } : {}),
      runtime: 'nodejs24.x',
      architectures: [options.architecture ?? 'arm64'],
      handler: 'index.handler',
      role: role.arn,
      timeout: 60,
      memorySize: options.memorySize ?? 256,
      code: options.lambdaZipPath
        ? new pulumi.asset.FileArchive(options.lambdaZipPath)
        : defaultSesBridgeArchive(),
      environment: {
        variables: {
          BUCKET: bucket.bucket,
          RAW_PREFIX: 'raw/',
          FLEET_URL: options.fleetUrl,
          BRIDGE_SECRET: options.bridgeSecret,
          ...(options.forwardFrom ? { FORWARD_FROM: options.forwardFrom } : {}),
        },
      },
    },
    opts,
  );

  const invokePerm = new aws.lambda.Permission(
    `${name}-ses-invoke`,
    {
      ...(options.permissionStatementId
        ? { statementId: options.permissionStatementId }
        : {}),
      action: 'lambda:InvokeFunction',
      function: lambda.name,
      principal: 'ses.amazonaws.com',
      sourceAccount: caller.accountId,
      sourceArn: ruleArn,
    },
    opts,
  );

  let ruleSet: aws.ses.ReceiptRuleSet | undefined;
  if (options.manageRuleSet !== false) {
    ruleSet = new aws.ses.ReceiptRuleSet(
      `${name}-ruleset`,
      { ruleSetName },
      opts,
    );
    new aws.ses.ActiveReceiptRuleSet(
      `${name}-active-ruleset`,
      { ruleSetName: ruleSet.ruleSetName },
      opts,
    );
  }

  const rule = new aws.ses.ReceiptRule(
    `${name}-rule`,
    {
      name: ruleName,
      ruleSetName: ruleSet ? ruleSet.ruleSetName : ruleSetName,
      enabled: true,
      tlsPolicy: 'Optional',
      scanEnabled: true,
      recipients: [
        options.domain,
        ...(options.extraDomains ?? []).map((extra) => extra.domain),
      ],
      s3Actions: [
        {
          position: 1,
          bucketName: bucket.bucket,
          objectKeyPrefix: 'raw/',
        },
      ],
      lambdaActions: [
        {
          position: 2,
          functionArn: lambda.arn,
          invocationType: 'Event',
        },
      ],
    },
    {
      ...opts,
      dependsOn: [bucketPolicy, invokePerm, ...(ruleSet ? [ruleSet] : [])],
    },
  );

  return { bucket, lambda, rule, identity };
}
