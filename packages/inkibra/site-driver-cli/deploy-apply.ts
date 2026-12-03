import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  SiteDriverAppliedKvNamespace,
  SiteDriverAppliedWorkerResult,
  SiteDriverApplyResult,
  SiteDriverDeployApplyContext,
  SiteDriverDestroyResult,
} from '@inkibra/site-driver-core';
import type {
  SiteDriverCompiledDeploySpec,
  SiteDriverCompiledWorkerRoute,
  SiteDriverCompiledWorkerSpec,
} from '@inkibra/site-driver-core/deploy-compile';
import { assertCloudflareTextBindingSizes } from '@inkibra/site-driver-core/deploy-compile';
import { buildWorkerTarget } from '@inkibra/build-pack';

// Workers Cache (`[cache] enabled`) is only active at runtime when the Worker's
// compatibility date is >= 2026-05-01; an older date silently disables it even
// with the config present. Keep this current so deployed workers actually get
// the feature they're configured for.
const DEFAULT_COMPATIBILITY_DATE = '2026-07-21';
const DEFAULT_COMPATIBILITY_FLAGS = ['nodejs_compat'];
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type SiteDriverApplyDeps = {
  fetchFn?: FetchLike;
  runCommand?: (
    command: string,
    args: string[],
    options?: { stdin?: string; env?: Record<string, string> },
  ) => Promise<void>;
  buildWorkerTargetFn?: typeof buildWorkerTarget;
};

type CloudflareListResult = {
  id: string;
  title: string;
};

type CloudflareEnvelope<TResult> = {
  success: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  messages?: Array<{ code?: number; message?: string }>;
  result: TResult;
  result_info?: {
    page?: number;
    per_page?: number;
    count?: number;
    total_count?: number;
    total_pages?: number;
  };
};

type ResolvedKvNamespace = SiteDriverAppliedKvNamespace;

type SynthesizedWorkerConfig = {
  mainPath: string;

  scriptName: string;
  accountId: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  routes: SiteDriverCompiledWorkerRoute[];
  r2Bindings: Record<string, string>;
  serviceBindings: Record<string, string>;
  kvBindings: Record<string, ResolvedKvNamespace>;
  vars: Record<string, string>;
};

export async function applySiteDriverDeployment(
  compiled: SiteDriverCompiledDeploySpec,
  applyContext: SiteDriverDeployApplyContext,
  deps: SiteDriverApplyDeps = {},
): Promise<SiteDriverApplyResult> {
  const fetchFn: FetchLike = deps.fetchFn ?? fetch;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const buildWorkerTargetFn = deps.buildWorkerTargetFn ?? buildWorkerTarget;
  const compatibilityFlags = Array.from(
    new Set(applyContext.compatibilityFlags ?? DEFAULT_COMPATIBILITY_FLAGS),
  );
  const compatibilityDate =
    applyContext.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE;

  const resolvedKvByBinding = new Map<string, ResolvedKvNamespace>();
  for (const bindingName of compiled.worker.bindings.kvNamespaces) {
    if (resolvedKvByBinding.has(bindingName)) continue;
    const spec = applyContext.kvNamespaces?.[bindingName];
    if (!spec) {
      throw new Error(
        `Missing apply-context kv namespace mapping for binding ${bindingName}`,
      );
    }
    if (spec.id) {
      resolvedKvByBinding.set(bindingName, {
        bindingName,
        id: spec.id,
        title: spec.title,
      });
      continue;
    }
    const ensured = await ensureKvNamespace({
      accountId: applyContext.accountId,
      bindingName,
      title: spec.title,
      fetchFn,
    });
    resolvedKvByBinding.set(bindingName, ensured);
  }

  const worker = await applyWorker({
    spec: compiled.worker,
    accountId: applyContext.accountId,
    compatibilityDate,
    compatibilityFlags,
    r2Buckets: applyContext.r2Buckets ?? {},
    resolvedKvByBinding,
    vars: applyContext.vars ?? {},
    secrets: applyContext.secrets ?? {},
    keepStage: applyContext.keepStage,
    runCommand,
    buildWorkerTargetFn,
    fetchFn,
  });

  return {
    configVersion: compiled.configVersion,
    compiled,
    worker,
  };
}

async function applyWorker(args: {
  spec: SiteDriverCompiledWorkerSpec;
  accountId: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  r2Buckets: Record<string, string>;
  resolvedKvByBinding: Map<string, ResolvedKvNamespace>;
  vars: Record<string, string>;
  secrets: Record<string, string>;
  keepStage?: boolean;
  runCommand: NonNullable<SiteDriverApplyDeps['runCommand']>;
  fetchFn: FetchLike;
  buildWorkerTargetFn: NonNullable<SiteDriverApplyDeps['buildWorkerTargetFn']>;
}): Promise<SiteDriverAppliedWorkerResult> {
  const r2Bindings = resolveR2Bindings(
    args.spec.bindings.r2Buckets,
    args.r2Buckets,
  );
  const kvBindings = resolveKvBindings(
    args.spec.bindings.kvNamespaces,
    args.resolvedKvByBinding,
  );
  for (const name of Object.keys(args.vars)) {
    if (Object.hasOwn(args.spec.bindings.plainText, name)) {
      throw new Error(
        `Site Driver apply variable ${name} conflicts with a compiled text binding`,
      );
    }
  }
  const vars = assertCloudflareTextBindingSizes({
    ...args.spec.bindings.plainText,
    ...args.vars,
  });
  const stageDir = mkdtempSync(
    join(tmpdir(), `site-driver-${sanitizeWorkerName(args.spec.scriptName)}-`),
  );
  const configPath = join(stageDir, 'wrangler.toml');

  try {
    const buildResult = await args.buildWorkerTargetFn({
      entrypoint: getWorkerMainPath(),
      outdir: stageDir,
    });
    if (!buildResult.success || buildResult.logs.length > 0) {
      throw new Error(
        `Site Driver Worker build failed: ${JSON.stringify(buildResult.logs)}`,
      );
    }
    const workerArtifact = buildResult.outputs.find(
      (output) => output.kind === 'entry-point',
    );
    if (!workerArtifact) {
      throw new Error(
        `Site Driver Worker build produced no entry-point artifact: ${JSON.stringify(buildResult.logs)}`,
      );
    }
    const wranglerToml = synthesizeWrangler({
      scriptName: args.spec.scriptName,
      mainPath: workerArtifact.path,
      accountId: args.accountId,
      compatibilityDate: args.compatibilityDate,
      compatibilityFlags: args.compatibilityFlags,
      routes: args.spec.routes,
      r2Bindings,
      serviceBindings: args.spec.bindings.services,
      kvBindings,
      vars,
    });

    writeFileSync(configPath, wranglerToml, 'utf8');
    // Take over any zone routes matching our patterns that are currently owned
    // by a DIFFERENT worker (e.g. a legacy router worker being retired).
    // Cloudflare refuses `wrangler deploy` over foreign-owned routes, so we
    // adopt them first — the Site Driver owns its routes.
    await takeOverConflictingRoutes({
      routes: args.spec.routes,
      scriptName: args.spec.scriptName,
      fetchFn: args.fetchFn,
    });
    // Pin to `@latest` explicitly — an unversioned `bunx wrangler` can
    // resolve to whatever version happens to be cached locally (observed:
    // a stale 4.43.0 that silently ignores the wrangler.toml `cache`/
    // `exports` blocks Workers Cache needs, logging only a warning, not an
    // error). Workers Cache's per-entrypoint `exports` config requires
    // Wrangler >= 4.107.0.
    await args.runCommand('bunx', [
      'wrangler@latest',
      'deploy',
      '--config',
      configPath,
    ]);
    for (const [secretName, secretValue] of Object.entries(args.secrets)) {
      await args.runCommand(
        'bunx',
        [
          'wrangler@latest',
          'secret',
          'put',
          secretName,
          '--config',
          configPath,
          '--name',
          args.spec.scriptName,
        ],
        { stdin: secretValue },
      );
    }
  } finally {
    if (!args.keepStage) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  return {
    scriptName: args.spec.scriptName,
    routes: args.spec.routes.map((route) => route.pattern),
    r2Bindings,
    serviceBindings: args.spec.bindings.services,
    kvBindings,
    plainTextBindings: Object.keys(vars).sort(),
    secretNames: Object.keys(args.secrets).sort(),
  };
}

async function takeOverConflictingRoutes(args: {
  routes: SiteDriverCompiledWorkerRoute[];
  scriptName: string;
  fetchFn: FetchLike;
}): Promise<void> {
  const patternsByZone = new Map<string, Set<string>>();
  for (const route of args.routes) {
    const set = patternsByZone.get(route.zoneName) ?? new Set<string>();
    set.add(route.pattern);
    patternsByZone.set(route.zoneName, set);
  }
  for (const [zoneName, patterns] of patternsByZone) {
    const zoneId = await resolveZoneId({ zoneName, fetchFn: args.fetchFn });
    if (!zoneId) continue;
    const existing = await cloudflareZoneApi<
      Array<{ id: string; pattern: string; script?: string }>
    >({
      method: 'GET',
      path: `/zones/${zoneId}/workers/routes`,
      fetchFn: args.fetchFn,
    });
    for (const route of existing) {
      if (
        patterns.has(route.pattern) &&
        route.script &&
        route.script !== args.scriptName
      ) {
        await cloudflareZoneApi({
          method: 'DELETE',
          path: `/zones/${zoneId}/workers/routes/${route.id}`,
          fetchFn: args.fetchFn,
        });
      }
    }
  }
}

async function resolveZoneId(args: {
  zoneName: string;
  fetchFn: FetchLike;
}): Promise<string | undefined> {
  const zones = await cloudflareZoneApi<Array<{ id: string; name: string }>>({
    method: 'GET',
    path: `/zones?name=${encodeURIComponent(args.zoneName)}`,
    fetchFn: args.fetchFn,
  });
  return zones.find((zone) => zone.name === args.zoneName)?.id;
}

async function cloudflareZoneApi<TResult>(args: {
  method: 'GET' | 'DELETE';
  path: string;
  fetchFn: FetchLike;
}): Promise<TResult> {
  const token = requireCloudflareApiToken();
  const response = await args.fetchFn(
    `https://api.cloudflare.com/client/v4${args.path}`,
    {
      method: args.method,
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  const envelope = (await response.json()) as CloudflareEnvelope<TResult>;
  if (!response.ok || !envelope.success) {
    const details = envelope.errors?.map((error) => error.message).join('; ');
    throw new Error(
      `Cloudflare API ${args.method} ${args.path} failed${details ? `: ${details}` : ''}`,
    );
  }
  return envelope.result;
}

function resolveR2Bindings(
  bindingNames: string[],
  r2Buckets: Record<string, string>,
): Record<string, string> {
  const r2Bindings: Record<string, string> = {};
  for (const bindingName of bindingNames) {
    const bucketName = r2Buckets[bindingName];
    if (!bucketName) {
      throw new Error(
        `Missing apply-context R2 bucket mapping for binding ${bindingName}`,
      );
    }
    r2Bindings[bindingName] = bucketName;
  }
  return sortRecord(r2Bindings);
}

function resolveKvBindings(
  bindingNames: string[],
  resolvedKvByBinding: Map<string, ResolvedKvNamespace>,
): Record<string, ResolvedKvNamespace> {
  const kvBindings: Record<string, ResolvedKvNamespace> = {};
  for (const bindingName of bindingNames) {
    const resolved = resolvedKvByBinding.get(bindingName);
    if (!resolved) {
      throw new Error(
        `Missing resolved kv namespace for binding ${bindingName}`,
      );
    }
    kvBindings[bindingName] = resolved;
  }
  return sortRecord(kvBindings);
}

async function ensureKvNamespace(args: {
  accountId: string;
  bindingName: string;
  title: string;
  fetchFn: FetchLike;
}): Promise<ResolvedKvNamespace> {
  const existing = await findKvNamespaceByTitle({
    accountId: args.accountId,
    title: args.title,
    fetchFn: args.fetchFn,
  });
  if (existing) {
    return {
      bindingName: args.bindingName,
      id: existing.id,
      title: existing.title,
    };
  }

  const created = await callCloudflareApi<CloudflareListResult>({
    accountId: args.accountId,
    method: 'POST',
    path: '/storage/kv/namespaces',
    body: { title: args.title },
    fetchFn: args.fetchFn,
  });

  return {
    bindingName: args.bindingName,
    id: created.id,
    title: created.title,
  };
}

async function findKvNamespaceByTitle(args: {
  accountId: string;
  title: string;
  fetchFn: FetchLike;
}): Promise<CloudflareListResult | null> {
  let page = 1;
  while (true) {
    const result = await callCloudflareApi<CloudflareListResult[]>({
      accountId: args.accountId,
      method: 'GET',
      path: `/storage/kv/namespaces?page=${page}&per_page=100`,
      fetchFn: args.fetchFn,
      includeEnvelope: true,
    });
    const match = result.result.find((entry) => entry.title === args.title);
    if (match) {
      return match;
    }
    const totalPages = result.result_info?.total_pages ?? page;
    if (page >= totalPages || result.result.length === 0) {
      return null;
    }
    page += 1;
  }
}

async function callCloudflareApi<TResult>(args: {
  accountId: string;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  fetchFn: FetchLike;
  includeEnvelope?: false;
}): Promise<TResult>;
async function callCloudflareApi<TResult>(args: {
  accountId: string;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  fetchFn: FetchLike;
  includeEnvelope: true;
}): Promise<CloudflareEnvelope<TResult>>;
async function callCloudflareApi<TResult>(args: {
  accountId: string;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  fetchFn: FetchLike;
  includeEnvelope?: boolean;
}): Promise<TResult | CloudflareEnvelope<TResult>> {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    throw new Error(
      'CLOUDFLARE_API_TOKEN is required for site-driver deploy apply',
    );
  }

  const response = await args.fetchFn(
    `https://api.cloudflare.com/client/v4/accounts/${args.accountId}${args.path}`,
    {
      method: args.method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(args.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: args.body ? JSON.stringify(args.body) : undefined,
    },
  );

  const envelope = (await response.json()) as CloudflareEnvelope<TResult>;
  if (!response.ok || !envelope.success) {
    const details = envelope.errors?.map((error) => error.message).join('; ');
    throw new Error(
      `Cloudflare API ${args.method} ${args.path} failed${details ? `: ${details}` : ''}`,
    );
  }

  if (args.includeEnvelope) {
    return envelope;
  }
  return envelope.result;
}

function synthesizeWrangler(config: SynthesizedWorkerConfig): string {
  const lines = [
    `name = ${jsonStringLiteral(config.scriptName)}`,
    `main = ${jsonStringLiteral(config.mainPath)}`,
    `account_id = ${jsonStringLiteral(config.accountId)}`,
    `compatibility_date = ${jsonStringLiteral(config.compatibilityDate)}`,
    `compatibility_flags = [${config.compatibilityFlags.map(jsonStringLiteral).join(', ')}]`,
    // Preview URLs default to following `workers_dev` (true here, since
    // this worker isn't given a custom workers_dev setting), and Cloudflare
    // caps script names at 54 characters when they're enabled. Preview
    // preview-stack scriptNames (e.g. "inkibra-site-driver-<branch-slug>")
    // regularly exceed that. Traffic reaches this worker exclusively via
    // the custom-domain `routes` above — a workers.dev preview URL is not
    // needed, so disable it rather than truncate/rename scripts.
    'preview_urls = false',
    '',
  ];

  if (config.routes.length > 0) {
    lines.push('routes = [');
    for (const route of config.routes) {
      lines.push(
        `  { pattern = ${jsonStringLiteral(route.pattern)}, zone_name = ${jsonStringLiteral(route.zoneName)} },`,
      );
    }
    lines.push(']');
    lines.push('');
  }

  for (const [bindingName, bucketName] of Object.entries(config.r2Bindings)) {
    lines.push('[[r2_buckets]]');
    lines.push(`binding = ${jsonStringLiteral(bindingName)}`);
    lines.push(`bucket_name = ${jsonStringLiteral(bucketName)}`);
    lines.push('');
  }

  for (const [bindingName, service] of Object.entries(config.serviceBindings)) {
    lines.push('[[services]]');
    lines.push(`binding = ${jsonStringLiteral(bindingName)}`);
    lines.push(`service = ${jsonStringLiteral(service)}`);
    lines.push('');
  }

  for (const [bindingName, namespace] of Object.entries(config.kvBindings)) {
    lines.push('[[kv_namespaces]]');
    lines.push(`binding = ${jsonStringLiteral(bindingName)}`);
    lines.push(`id = ${jsonStringLiteral(namespace.id)}`);
    lines.push('');
  }

  if (Object.keys(config.vars).length > 0) {
    lines.push('[vars]');
    for (const [key, value] of Object.entries(sortRecord(config.vars))) {
      lines.push(`${key} = ${jsonStringLiteral(value)}`);
    }
    lines.push('');
  }

  // Workers Cache: table headers MUST come last. TOML scopes any bare
  // top-level key (like `routes = [...]` above) to the most recently
  // opened table header — putting these blocks earlier silently nested
  // `routes` inside `exports.CachedRouter.cache` instead of the document
  // root. The default entrypoint (gateway — auth/tenant resolution,
  // fail-closed gating) must never itself be served from cache, so it's
  // opted out per-entrypoint. CachedRouter (the SSR proxy path) is the
  // only entrypoint opted in. See
  // packages/inkibra/site-driver-workers/lib/handlers/router.ts and
  // cached-router.ts for the code side of this split.
  lines.push(
    '[cache]',
    'enabled = true',
    '',
    '[exports.default]',
    'type = "worker"',
    '',
    '  [exports.default.cache]',
    '  enabled = false',
    '',
    '[exports.CachedRouter]',
    'type = "worker"',
    '',
    '  [exports.CachedRouter.cache]',
    '  enabled = true',
  );

  return lines.join('\n');
}

function getWorkerMainPath(): string {
  return resolve(__dirname, '../site-driver-workers/worker.ts');
}

function jsonStringLiteral(value: string): string {
  return JSON.stringify(String(value));
}

function sanitizeWorkerName(scriptName: string): string {
  return scriptName.replace(/[^a-z0-9-]+/gi, '-');
}

function sortRecord<TValue>(
  record: Record<string, TValue>,
): Record<string, TValue> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}

async function defaultRunCommand(
  command: string,
  args: string[],
  options?: { stdin?: string; env?: Record<string, string> },
): Promise<void> {
  const proc = Bun.spawn([command, ...args], {
    stdin: options?.stdin ? new TextEncoder().encode(options.stdin) : 'inherit',
    stdout: 'pipe',
    stderr: 'inherit',
    env: {
      ...process.env,
      ...(options?.env ?? {}),
    },
  });
  // Forward subprocess stdout to stderr so it doesn't pollute the
  // machine-readable JSON output the CLI emits on stdout.
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  const forwarding = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      process.stderr.write(decoder.decode(value));
    }
  })();
  const [exitCode] = await Promise.all([proc.exited, forwarding]);
  if (exitCode !== 0) {
    throw new Error(`Command failed: ${command} ${args.join(' ')}`);
  }
}

/**
 * Tear down a Site Driver deployment created by `applySiteDriverDeployment`.
 *
 * Deletes the worker script (which cascades CF-managed routes) and any KV
 * namespaces whose bindings were marked `managed: true` in the apply context.
 * R2 buckets are NOT deleted here — they're infrastructure and typically
 * owned by a higher-level resource (Pulumi). The caller is responsible for
 * ensuring no in-flight traffic requires the worker before calling.
 *
 * Idempotent: 404 responses from the CF API are treated as "already gone".
 */
export async function destroySiteDriverDeployment(
  compiled: SiteDriverCompiledDeploySpec,
  applyContext: SiteDriverDeployApplyContext,
  deps: SiteDriverApplyDeps = {},
): Promise<SiteDriverDestroyResult> {
  const fetchFn: FetchLike = deps.fetchFn ?? fetch;

  const scriptName = compiled.worker.scriptName;
  const deletedWorker = await deleteWorkerScript({
    accountId: applyContext.accountId,
    scriptName,
    fetchFn,
  });

  const deletedKvNamespaces: SiteDriverDestroyResult['deletedKvNamespaces'] =
    [];
  for (const bindingName of compiled.worker.bindings.kvNamespaces) {
    const spec = applyContext.kvNamespaces?.[bindingName];
    // Only destroy namespaces the apply flow was responsible for creating.
    // If the caller passed an explicit `id` or omitted `managed`, assume the
    // namespace is externally owned and leave it.
    if (!spec || !spec.managed || spec.id) continue;
    const namespace = await findKvNamespaceByTitle({
      accountId: applyContext.accountId,
      title: spec.title,
      fetchFn,
    });
    if (!namespace) continue;
    const deleted = await deleteKvNamespace({
      accountId: applyContext.accountId,
      namespaceId: namespace.id,
      fetchFn,
    });
    if (deleted) {
      deletedKvNamespaces.push({
        bindingName,
        id: namespace.id,
        title: namespace.title,
      });
    }
  }

  return {
    configVersion: compiled.configVersion,
    scriptName,
    deletedWorker,
    deletedKvNamespaces,
  };
}

async function deleteWorkerScript(args: {
  accountId: string;
  scriptName: string;
  fetchFn: FetchLike;
}): Promise<boolean> {
  const token = requireCloudflareApiToken();
  const response = await args.fetchFn(
    `https://api.cloudflare.com/client/v4/accounts/${args.accountId}/workers/scripts/${encodeURIComponent(args.scriptName)}?force=true`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (response.status === 404) return false;
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Cloudflare DELETE worker ${args.scriptName} failed (${response.status}): ${body}`,
    );
  }
  return true;
}

async function deleteKvNamespace(args: {
  accountId: string;
  namespaceId: string;
  fetchFn: FetchLike;
}): Promise<boolean> {
  const token = requireCloudflareApiToken();
  const response = await args.fetchFn(
    `https://api.cloudflare.com/client/v4/accounts/${args.accountId}/storage/kv/namespaces/${args.namespaceId}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (response.status === 404) return false;
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Cloudflare DELETE kv namespace ${args.namespaceId} failed (${response.status}): ${body}`,
    );
  }
  return true;
}

function requireCloudflareApiToken(): string {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    throw new Error(
      'CLOUDFLARE_API_TOKEN is required to destroy a Site Driver deployment',
    );
  }
  return token;
}
