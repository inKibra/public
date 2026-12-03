#!/usr/bin/env bun

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  SiteDriverApplyResult,
  SiteDriverConfig,
  SiteDriverDeployStdinEnvelope,
  SiteDriverDestroyResult,
} from '@inkibra/site-driver-core';
import {
  compileSiteDriverDeploySpec,
  type SiteDriverCompiledDeploySpec,
} from '@inkibra/site-driver-core/deploy-compile';
import {
  applySiteDriverDeployment,
  destroySiteDriverDeployment,
  type SiteDriverApplyDeps,
} from './deploy-apply';
import {
  parseLayoutSeedArgs,
  runLayoutSeedCommand,
} from './layout-seed/commands';

type Command = {
  category: 'deploy';
  action: 'compile' | 'dry-run' | 'apply' | 'destroy';
  configFile?: string;
  json: boolean;
  stdin: boolean;
};

type Io = {
  stdout(message: string): void;
  stderr(message: string): void;
};

type CliDeps = {
  readStdin?: () => Promise<string>;
  applyDeps?: SiteDriverApplyDeps;
};

export async function runSiteDriverCli(
  args: string[] = process.argv.slice(2),
  io: Io = defaultIo,
  deps: CliDeps = {},
): Promise<void> {
  if (args[0] === 'layout-seed') {
    await runLayoutSeedCommand(parseLayoutSeedArgs(args.slice(1)), io);
    return;
  }
  const command = parseArgs(args);
  const stdinEnvelope = command.stdin
    ? parseStdinEnvelope(await (deps.readStdin ?? readStdinText)())
    : undefined;
  const config =
    stdinEnvelope?.config ?? readConfig(requireConfigFile(command));
  const compiled = compileSiteDriverDeploySpec(config);

  if (command.action === 'dry-run') {
    io.stdout(formatDryRun(compiled));
    return;
  }

  if (command.action === 'apply') {
    if (!stdinEnvelope?.applyContext) {
      throw new Error('deploy apply requires stdin envelope with applyContext');
    }
    const result = await applySiteDriverDeployment(
      compiled,
      stdinEnvelope.applyContext,
      deps.applyDeps,
    );
    io.stdout(formatJson(result, command.json));
    return;
  }

  if (command.action === 'destroy') {
    if (!stdinEnvelope?.applyContext) {
      throw new Error(
        'deploy destroy requires stdin envelope with applyContext',
      );
    }
    const result = await destroySiteDriverDeployment(
      compiled,
      stdinEnvelope.applyContext,
      deps.applyDeps,
    );
    io.stdout(formatJson(result, command.json));
    return;
  }

  io.stdout(formatJson(compiled, command.json));
}

function parseArgs(args: string[]): Command {
  const [category, action, ...rest] = args;
  if (category !== 'deploy') {
    throw new Error('Expected first argument to be "deploy" or "layout-seed"');
  }
  if (
    action !== 'compile' &&
    action !== 'dry-run' &&
    action !== 'apply' &&
    action !== 'destroy'
  ) {
    throw new Error(
      'Expected deploy action to be "compile", "dry-run", "apply", or "destroy"',
    );
  }

  let configFile: string | undefined;
  let json = false;
  let stdin = false;
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (!value) {
      continue;
    }
    if (value === '--config-file') {
      configFile = rest[index + 1];
      index += 1;
      continue;
    }
    if (value === '--json') {
      json = true;
      continue;
    }
    if (value === '--stdin') {
      stdin = true;
      continue;
    }
    throw new Error(`Unknown argument: ${value}`);
  }

  if (!stdin && !configFile) {
    throw new Error('--config-file is required unless --stdin is provided');
  }

  return {
    category: 'deploy',
    action,
    configFile,
    json,
    stdin,
  };
}

function requireConfigFile(command: Command): string {
  if (!command.configFile) {
    throw new Error('--config-file is required unless --stdin is provided');
  }
  return command.configFile;
}

function readConfig(configFile: string): SiteDriverConfig {
  const configJson = readFileSync(resolve(configFile), 'utf8');
  return JSON.parse(configJson) as SiteDriverConfig;
}

function parseStdinEnvelope(stdinText: string): SiteDriverDeployStdinEnvelope {
  const parsed = JSON.parse(stdinText) as
    SiteDriverConfig | SiteDriverDeployStdinEnvelope;
  if (parsed && typeof parsed === 'object' && 'config' in parsed) {
    return parsed as SiteDriverDeployStdinEnvelope;
  }
  return { config: parsed as SiteDriverConfig };
}

function formatDryRun(compiled: SiteDriverCompiledDeploySpec): string {
  const lines = [
    `Site Driver config version: ${compiled.configVersion}`,
    `Worker: ${compiled.worker.scriptName}`,
    `Routes: ${compiled.worker.routes.length}`,
  ];
  for (const route of compiled.worker.routes) {
    lines.push(`  - ${route.pattern} [zone ${route.zoneName}]`);
  }
  lines.push(
    `R2 bindings: ${compiled.worker.bindings.r2Buckets.length > 0 ? compiled.worker.bindings.r2Buckets.join(', ') : '(none)'}`,
  );
  lines.push(
    `KV bindings: ${compiled.worker.bindings.kvNamespaces.length > 0 ? compiled.worker.bindings.kvNamespaces.join(', ') : '(none)'}`,
  );
  lines.push(
    `Plain text bindings: ${Object.keys(compiled.worker.bindings.plainText).join(', ')}`,
  );
  lines.push('');
  lines.push('Compiled deployment JSON:');
  lines.push(JSON.stringify(compiled, null, 2));
  lines.push('');
  return lines.join('\n');
}

function formatJson(
  value:
    | SiteDriverCompiledDeploySpec
    | SiteDriverApplyResult
    | SiteDriverDestroyResult,
  compact: boolean,
): string {
  return compact
    ? `${JSON.stringify(value)}\n`
    : `${JSON.stringify(value, null, 2)}\n`;
}

async function readStdinText(): Promise<string> {
  return await new Promise<string>((resolveText, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    process.stdin.on('end', () => {
      resolveText(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', reject);
  });
}

const defaultIo: Io = {
  stdout(message) {
    process.stdout.write(message);
  },
  stderr(message) {
    process.stderr.write(message);
  },
};

if (import.meta.main) {
  let exitCode = 0;
  try {
    await runSiteDriverCli();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    exitCode = 1;
  }
  process.exit(exitCode);
}
