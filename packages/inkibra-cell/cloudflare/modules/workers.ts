// `cloudflare:workers` for a bundle that runs on Cell: the build maps the
// specifier here. Everything comes from the adapter (../workers.ts).
export {
  DurableObject,
  RpcTarget,
  tracing,
  waitUntil,
  WorkerEntrypoint,
  workerExports as exports,
} from '../workers';
export { WorkflowEntrypoint } from '../workflows';
import { workerEnv } from '../workers';
// Enumerable as Workers' `env` is: `@cloudflare/playwright` finds its
// binding's name with `Object.keys(env).find((key) => env[key] === binding)`.
export const env = new Proxy(
  {},
  {
    get: (_target, name) =>
      typeof name === 'string' ? workerEnv()[name] : undefined,
    has: (_target, name) => typeof name === 'string' && name in workerEnv(),
    ownKeys: () => Object.keys(workerEnv()),
    getOwnPropertyDescriptor: (_target, name) =>
      typeof name === 'string' && name in workerEnv()
        ? {
            value: workerEnv()[name],
            enumerable: true,
            configurable: true,
            writable: false,
          }
        : undefined,
  },
);
