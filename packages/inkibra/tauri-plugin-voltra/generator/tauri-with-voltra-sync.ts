#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const isXcodePrebuild = args[0] === 'ios' && args[1] === 'xcode-script';
const shouldSyncVoltraApple =
  args[0] === 'ios' && ['init', 'dev', 'build'].includes(args[1] ?? '');

if (shouldSyncVoltraApple && !isXcodePrebuild) {
  const sync = spawnSync('bun', ['run', 'sync:voltra-apple'], {
    stdio: 'inherit',
  });
  if (sync.status !== 0) process.exit(sync.status ?? 1);
}

const result = spawnSync('bunx', ['tauri', ...args], { stdio: 'inherit' });
process.exit(result.status ?? 1);
