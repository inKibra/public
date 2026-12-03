// `site-driver layout-seed check | update | verify`.
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  LayoutPageSeed,
  LayoutSeeds,
} from '@inkibra/site-driver-core/layout-seed-format';
import { loadLayoutSeedConfig, type LayoutSeedConfig } from './config';
import { pageFingerprint } from './fingerprint';
import { probePages } from './probe';
import { seedModuleSource, seedPage, type SeedReportEntry } from './seed';
import { serveBuiltSite } from './serve';
import { verifyPages } from './verify';

type Io = { stdout(message: string): void; stderr(message: string): void };

export type LayoutSeedCommand = Readonly<{
  action: 'check' | 'update' | 'verify';
  configFile: string;
  all: boolean;
  paths: readonly string[];
}>;

export function parseLayoutSeedArgs(
  args: readonly string[],
): LayoutSeedCommand {
  const [action, ...rest] = args;
  if (action !== 'check' && action !== 'update' && action !== 'verify')
    throw new Error(
      'Expected layout-seed action to be "check", "update", or "verify"',
    );
  let configFile = 'layout-seed.config.ts';
  let all = false;
  const paths: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (value === '--config-file') {
      const next = rest[index + 1];
      if (!next) throw new Error('--config-file needs a path');
      configFile = next;
      index += 1;
    } else if (value === '--all') all = true;
    else if (value?.startsWith('/')) paths.push(value);
    else if (value) throw new Error(`Unknown argument: ${value}`);
  }
  return { action, configFile: resolve(configFile), all, paths };
}

async function currentSeeds(config: LayoutSeedConfig): Promise<LayoutSeeds> {
  const module: { layoutSeeds?: LayoutSeeds } = await import(
    `${resolve(config.root, config.seedModule)}?read=${Date.now()}`
  );
  return module.layoutSeeds ?? { version: 2, pages: {} };
}

function freshness(
  config: LayoutSeedConfig,
  configFile: string,
  seeds: LayoutSeeds,
) {
  return Object.keys(config.pages).map((path) => {
    const current = pageFingerprint(config, path, configFile);
    const recorded = seeds.pages[path]?.fingerprint;
    return {
      path,
      ...current,
      state:
        recorded === current.fingerprint
          ? 'fresh'
          : recorded
            ? 'stale'
            : 'missing',
    } as const;
  });
}

async function run(config: LayoutSeedConfig, command: readonly string[]) {
  const [program, ...args] = command;
  if (!program) return;
  const child = Bun.spawn([program, ...args], {
    cwd: config.root,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if ((await child.exited) !== 0)
    throw new Error(`${command.join(' ')} failed`);
}

async function launchBrowser() {
  // Only measurement needs a browser; `check` never loads Playwright.
  const { chromium } = await import('@playwright/test');
  return chromium.launch({ channel: 'chrome' });
}

async function buildAndServe(config: LayoutSeedConfig) {
  for (const step of config.prepare ?? []) await run(config, step);
  await run(config, config.build);
  return serveBuiltSite(config);
}

export async function runLayoutSeedCommand(command: LayoutSeedCommand, io: Io) {
  const config = await loadLayoutSeedConfig(command.configFile);
  const seeds = await currentSeeds(config);
  const pages = freshness(config, command.configFile, seeds);

  if (command.action === 'check') {
    for (const page of pages)
      io.stdout(
        `${page.state.padEnd(7)} ${page.path}  (${page.files} files, ${page.packages} packages)\n`,
      );
    const stale = pages.filter((page) => page.state !== 'fresh');
    if (stale.length)
      throw new Error(
        `Layout seed is stale for ${stale.length} page(s). Run: site-driver layout-seed update`,
      );
    return;
  }

  if (command.action === 'verify') {
    const served = await buildAndServe(config);
    const browser = await launchBrowser();
    try {
      const result = await verifyPages(
        browser,
        served.url,
        command.paths.length ? command.paths : Object.keys(config.pages),
      );
      io.stdout(
        `${JSON.stringify({ compared: result.compared, mismatched: result.failures.length, stuck: result.stuck.length, maxPageMove: result.maxPageMove }, null, 1)}\n`,
      );
      for (const line of [
        ...result.failures,
        ...result.stuck,
        ...result.pageMoves,
      ])
        io.stdout(`${line}\n`);
      if (result.failures.length || result.stuck.length)
        throw new Error('Seeded first paint differs from the hydrated layout');
    } finally {
      await browser.close();
      served.stop();
    }
    return;
  }

  const targets = command.all
    ? Object.keys(config.pages)
    : command.paths.length
      ? command.paths
      : pages.filter((page) => page.state !== 'fresh').map((page) => page.path);
  for (const path of targets)
    if (!(path in config.pages))
      throw new Error(`${path} is not a seeded page in the config`);
  if (targets.length === 0) {
    io.stdout('Layout seed is fresh.\n');
    return;
  }
  const started = performance.now();
  const served = await buildAndServe(config);
  const browser = await launchBrowser();
  const probe = await probePages(browser, served.url, targets).finally(
    async () => {
      await browser.close();
      served.stop();
    },
  );
  io.stdout(
    `probed ${targets.length} page(s), ~${probe.widths} widths each, in ${Math.round(probe.ms / 1000)}s\n`,
  );
  const report: SeedReportEntry[] = [];
  const nextPages: Record<string, LayoutPageSeed> = { ...seeds.pages };
  for (const path of Object.keys(nextPages))
    if (!(path in config.pages)) delete nextPages[path];
  for (const path of targets) {
    const { fingerprint } = pageFingerprint(config, path, command.configFile);
    const result = seedPage(path, fingerprint, probe.output[path] ?? []);
    nextPages[path] = result.seed;
    report.push(...result.report);
  }
  const seedFile = resolve(config.root, config.seedModule);
  const source = seedModuleSource({ version: 2, pages: nextPages });
  const unchanged =
    (await Bun.file(seedFile).exists()) &&
    (await Bun.file(seedFile).text()) === source;
  if (!unchanged) await Bun.write(seedFile, source);
  if (config.scratchDirectory) {
    const scratch = resolve(config.root, config.scratchDirectory);
    mkdirSync(scratch, { recursive: true });
    await Bun.write(resolve(scratch, 'probe.json'), JSON.stringify(probe));
    await Bun.write(
      resolve(scratch, 'report.json'),
      JSON.stringify(report, null, 1),
    );
  }
  const outcomes = Map.groupBy(
    report,
    (entry) => entry.outcome.split(':')[0] ?? '',
  );
  io.stdout(
    `${JSON.stringify(Object.fromEntries([...outcomes].map(([outcome, entries]) => [outcome, entries.length])))}\n`,
  );
  for (const entry of report)
    if (entry.outcome.startsWith('skipped'))
      io.stdout(`  ${entry.page} ${entry.key}: ${entry.outcome}\n`);
  // Rebuild so the new seed's CSS is in the output; an identical seed means
  // the first build already is the output.
  if (unchanged) io.stdout('Seed unchanged; skipping rebuild.\n');
  else await run(config, config.build);
  io.stdout(
    `Re-seeded ${targets.length} page(s) in ${Math.round((performance.now() - started) / 1000)}s.\n`,
  );
}
