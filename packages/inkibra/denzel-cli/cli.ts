#!/usr/bin/env bun

import type { ArgumentsCamelCase } from 'yargs';
import { hideBin } from 'yargs/helpers';
import yargs from 'yargs/yargs';
import type { CdnWorkerArgs } from './lib/cdn-worker-commands';
import type { CdnWorkerSecretsArgs } from './lib/cdn-worker-secrets-commands';

type CdnWorkerSecretsCliArgs = ArgumentsCamelCase<
  CdnWorkerSecretsArgs & { action: 'set-secrets' }
>;
type CdnWorkerCliArgs = ArgumentsCamelCase<CdnWorkerArgs>;
type CdnWorkersCommandArgs = CdnWorkerSecretsCliArgs | CdnWorkerCliArgs;

const cdnWorkerActionChoices = [
  'deploy',
  'tail',
  'dry-run',
  'set-secrets',
] as const;

const isSetSecretsArgs = (
  args: CdnWorkersCommandArgs,
): args is CdnWorkerSecretsCliArgs => args.action === 'set-secrets';

const parser = yargs(hideBin(process.argv))
  .scriptName('inkibra-denzel')
  .usage('$0 <cmd> [args]')
  .strictCommands()
  .option('interactive', { type: 'boolean' })
  .option('yes', {
    type: 'boolean',
    describe: 'Auto-confirm prompts in interactive mode',
  })
  .command<CdnWorkersCommandArgs>(
    'cdn-workers <action>',
    'Deploy/manage CDN workers via Wrangler',
    (y) =>
      y
        .positional('action', {
          type: 'string',
          choices: cdnWorkerActionChoices,
        })
        .option('config-file', { type: 'string' })
        .option('worker-name', { type: 'string' })
        .option('record-package', { type: 'string' })
        .option('stage-dir', { type: 'string' })
        .option('keep-stage', { type: 'boolean', default: false })
        .option('dry-run', {
          type: 'boolean',
          default: false,
          describe:
            'Print the derived settings without updating wrangler secrets',
        }),
    async (args) => {
      if (isSetSecretsArgs(args)) {
        const { cdnWorkerSecretsCommands } =
          await import('./lib/cdn-worker-secrets-commands');
        await cdnWorkerSecretsCommands.handler(args);
        return;
      }

      const { cdnWorkerCommands } = await import('./lib/cdn-worker-commands');
      await cdnWorkerCommands.handler(args);
    },
  )
  .demandCommand(1)
  .help();

await parser.parseAsync();
process.exit(0);
