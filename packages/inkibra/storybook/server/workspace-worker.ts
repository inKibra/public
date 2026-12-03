import { serveStorybook } from './serve';

const workspaceUrl = process.argv[2];
const mount = process.argv[3];
if (!workspaceUrl || mount === undefined)
  throw new Error('Workspace worker requires its catalog origin and mount.');
const buildWaiters: Array<() => void> = [];
process.on('message', (message: unknown) => {
  if (message === 'build:granted') buildWaiters.shift()?.();
  if (message === 'shutdown') process.exit(0);
});
process.on('disconnect', () => process.exit(0));

await serveStorybook({
  packageRoot: process.cwd(),
  host: '127.0.0.1',
  worker: {
    workspaceOrigin: new URL(workspaceUrl).origin,
    mount,
    ready: (port) => process.send?.(port),
    acquireBuild: () =>
      new Promise<void>((resolve) => {
        buildWaiters.push(resolve);
        process.send?.('build:acquire');
      }),
    releaseBuild: () => {
      process.send?.('build:release');
    },
  },
});
