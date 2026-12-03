// The secrets drill's application (drills/secrets.ts): a `vault` cell that
// keeps files in an object store whose credentials are secrets. The host
// resolves them for the cell's environment; the bundle names them only.

import {
  app,
  appEnv,
  cell,
  namespace,
  objectStore,
  secret,
} from '../../../cell/index';

declare const __FILES_ENDPOINT__: string;
declare const __FILES_BUCKET__: string;
declare const __FILES_HOST__: string;

export const files = objectStore('files', {
  endpoint: __FILES_ENDPOINT__,
  bucket: __FILES_BUCKET__,
  accessKeyId: secret('FILES_KEY'),
  secretAccessKey: secret('FILES_SECRET'),
});

// `API_TOKEN` is given to the cells and to the app as a value, in their env.
const vaults = namespace('vaults', () => ({
  outbound: { hosts: [__FILES_HOST__] },
  callers: ['ingress', 'app'],
  objectStores: ['files'],
  secrets: ['API_TOKEN'],
  limits: { inFlight: 16 },
}));
app({ secrets: ['API_TOKEN'] });

export const vault = cell(
  (ctx) => ({
    /** What the cell was given (never the value itself, in a drill's results: its length and last character). */
    token() {
      const token = ctx.env.API_TOKEN;
      return {
        has: typeof token === 'string',
        tail: typeof token === 'string' ? token.slice(-1) : null,
        names: Object.keys(ctx.env).sort(),
      };
    },
    async put(name: string, text: string) {
      await files.client().put(name, new TextEncoder().encode(text));
      return { stored: name };
    },
    async get(name: string) {
      const got = await files.client().get(name);
      return got === null ? null : new TextDecoder().decode(got.bytes);
    },
  }),
  { id: 'vault', namespace: vaults },
);

// The same bundle is the deployment's app: in the app process it serves what
// the app was given.
if (appEnv() !== undefined)
  Bun.serve({
    fetch() {
      const token = appEnv()?.API_TOKEN;
      return Response.json({
        has: typeof token === 'string',
        tail: typeof token === 'string' ? token.slice(-1) : null,
      });
    },
  });
