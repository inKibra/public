// GitSpace's platform for a direct install on Cell (docs/platform.md): the
// service a tenant's account Worker asks about itself and its machines
// (GitSpace's packages/platform/src/index.ts, compute-provider.ts), in front
// of GitSpace's sandbox Worker, on the fleet the install runs on. There is
// no Workers for Platforms here: the install's own script deploys the
// account Worker (deployments/01-inkibra-cell/gitspace.ts), so this answers
//
//   GET  /__platform/tenants/<tenant>/state                  the tenant is active, on the release installed (Bearer PLATFORM_TOKEN)
//   POST /__platform/tenants/<tenant>/deploy | /revert       refused: the install upgrades from its script, not from the account
//   POST /__platform/tenants/<tenant>/provider/compute/...   the compute provider (x-gitspace-provider-token)
//
// The provider's routes go to the sandbox Worker it wraps, in process, as
// the platform's `invokeCompute` sends them: the account's id as
// `x-gitspace-user-id`, the token never passed on, an enrollment re-sent as
// `{ userId, machineId, environment }`, a machine's image reported as the
// one it was placed with. Nothing else is served: the sandbox Worker's own
// routes, which trust `x-gitspace-user-id`, are not reachable from outside.
//
// The account Worker's PLATFORM_URL names this Worker's hostname and its
// PLATFORM_TOKEN is this Worker's. drills/gitspace.ts runs it in front of
// the same sandbox Worker.

type Env = {
  /** The tenant this platform serves. */
  TENANT_ID: string;
  /** The tenant's account id (`u-` and 32 hex digits). */
  PROVIDER_ACCOUNT_ID: string;
  /** What the tenant presents (its PLATFORM_TOKEN). */
  PLATFORM_TOKEN: string;
  /** The image the sandbox Worker's deployment runs, as the platform names it. */
  SANDBOX_IMAGE: string;
  /** The GitSpace release the install deployed (its sha): what `/state` reports as active. */
  GITSPACE_RELEASE?: string;
};

type Handler = {
  fetch(request: Request, env: never, ctx: never): Promise<Response>;
};

/** Whether `given` is `expected`, compared in constant time. */
function same(given: string | null, expected: string): boolean {
  if (given === null || expected.length === 0) return false;
  const left = new TextEncoder().encode(given);
  const right = new TextEncoder().encode(expected);
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < right.length; i++)
    difference |= (left[i] as number) ^ (right[i] as number);
  return difference === 0;
}

const notFound = () => new Response('not found', { status: 404 });

/** `worker` (GitSpace's sandbox Worker) behind the install's platform. */
export function withInstallPlatform<W extends Handler>(worker: W): Handler {
  return {
    async fetch(request, env, ctx) {
      const values = env as unknown as Env;
      const url = new URL(request.url);
      const tenant = `/__platform/tenants/${encodeURIComponent(values.TENANT_ID)}`;
      if (url.pathname === `${tenant}/state`) {
        if (
          !same(
            request.headers.get('authorization'),
            `Bearer ${values.PLATFORM_TOKEN}`,
          )
        )
          return Response.json({ error: 'unauthorized' }, { status: 401 });
        return Response.json(
          {
            control: { status: 'active' },
            deployment: {
              active: values.GITSPACE_RELEASE ?? null,
              startupTimeMs: null,
            },
          },
          { headers: { 'cache-control': 'private, no-store' } },
        );
      }
      if (
        (url.pathname === `${tenant}/deploy` ||
          url.pathname === `${tenant}/revert`) &&
        request.method === 'POST'
      ) {
        if (
          !same(
            request.headers.get('authorization'),
            `Bearer ${values.PLATFORM_TOKEN}`,
          )
        )
          return Response.json({ error: 'unauthorized' }, { status: 401 });
        return Response.json(
          {
            error: {
              code: 'PLATFORM_DEPLOY_UNSUPPORTED',
              message:
                'This install upgrades GitSpace from its install script (deployments/01-inkibra-cell/gitspace.ts), not from the account',
            },
          },
          { status: 409 },
        );
      }
      const prefix = `${tenant}/provider/compute`;
      if (!url.pathname.startsWith(`${prefix}/`)) return notFound();
      if (
        !same(
          request.headers.get('x-gitspace-provider-token'),
          values.PLATFORM_TOKEN,
        )
      )
        return Response.json(
          {
            status: 'error',
            error: {
              code: 'COMPUTE_UNAUTHORIZED',
              message: 'Provider token is invalid',
            },
          },
          { status: 401 },
        );
      const path = url.pathname.slice(prefix.length);
      const image = values.SANDBOX_IMAGE;
      if (path === '/v1/images/default')
        return Response.json({ status: 'ok', value: { image } });
      if (path === '/v1/images/prepare')
        return Response.json({
          status: 'ok',
          value: { image, deploymentId: 'cell' },
        });
      if (path.includes('/_image/')) return notFound();
      let body: BodyInit | null = request.body;
      if (path === '/v1/sandboxes') {
        const enrolled = (await request.json()) as {
          machineId: string;
          environment: Record<string, string>;
        };
        body = JSON.stringify({
          userId: values.PROVIDER_ACCOUNT_ID,
          machineId: enrolled.machineId,
          environment: enrolled.environment,
        });
      }
      const headers = new Headers(request.headers);
      headers.delete('x-gitspace-provider-token');
      headers.delete('content-length');
      headers.set('x-gitspace-user-id', values.PROVIDER_ACCOUNT_ID);
      const answer = await worker.fetch(
        new Request(`https://sandbox.internal${path}${url.search}`, {
          method: request.method,
          headers,
          body:
            request.method === 'GET' || request.method === 'HEAD' ? null : body,
        }),
        env,
        ctx,
      );
      if (path.endsWith('/image/status') && answer.ok) {
        const status = (await answer.json()) as {
          status: string;
          value?: { image?: string | null };
        };
        if (status.status === 'ok' && status.value !== undefined)
          status.value.image = image;
        return Response.json(status);
      }
      return answer;
    },
  };
}
