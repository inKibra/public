// A probe Worker built from GitSpace's own code (packages/runtime-workspace-do,
// unchanged): it drives GitSpace's Artifacts code store through the paths
// GitSpace's account Worker takes, against the fleet's Artifacts
// (drills/gitspace-artifacts.ts). Each route answers what the call returned,
// or the error it threw.
//
// Built with GitSpace's checkout on the path (`gitspace-artifacts`, its
// artifacts.ts).

// @ts-expect-error: GitSpace's module, resolved at build from its checkout.
import { ArtifactsCodeStore } from 'gitspace-artifacts';

type Env = { ARTIFACTS: unknown };

type Store = Record<string, (...args: unknown[]) => Promise<unknown>>;

const blobText = async (value: unknown) =>
  value instanceof Blob
    ? { type: value.type, text: await value.text() }
    : value;

/** The calls a route makes, as `[method, ...args]` of the code store. */
async function run(store: Store, calls: unknown[][]): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const [method, ...args] of calls) {
    try {
      results.push({
        ok: await blobText(await store[method as string]?.(...args)),
      });
    } catch (error) {
      results.push({
        error:
          error instanceof Error
            ? {
                name: error.name,
                message: error.message,
                code: (error as { code?: unknown }).code,
              }
            : String(error),
      });
    }
  }
  return results;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'POST') return new Response('probe');
    const store = new ArtifactsCodeStore(env.ARTIFACTS) as unknown as Store;
    const { calls } = (await request.json()) as { calls: unknown[][] };
    return Response.json(await run(store, calls));
  },
};
