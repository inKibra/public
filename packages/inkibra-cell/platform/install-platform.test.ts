// The install's platform (install-platform.ts): what a tenant's account
// Worker asks about itself, and the compute provider in front of the
// sandbox Worker, which nothing else of reaches.

import { describe, expect, test } from 'bun:test';
import { withInstallPlatform } from './install-platform';

const env = {
  TENANT_ID: 'work',
  PROVIDER_ACCOUNT_ID: `u-${'a'.repeat(32)}`,
  PLATFORM_TOKEN: 'platform-token',
  SANDBOX_IMAGE: 'gitspace-sandbox:work',
  GITSPACE_RELEASE: 'abc123',
};

/** The sandbox Worker, recording what reached it. */
function sandbox() {
  const seen: {
    url: string;
    user: string | null;
    token: string | null;
    body: string;
  }[] = [];
  const worker = {
    async fetch(request: Request) {
      seen.push({
        url: request.url,
        user: request.headers.get('x-gitspace-user-id'),
        token: request.headers.get('x-gitspace-provider-token'),
        body: request.method === 'GET' ? '' : await request.text(),
      });
      return Response.json({ status: 'ok', value: {} });
    },
  };
  return { seen, platform: withInstallPlatform(worker) };
}

const call = (
  platform: ReturnType<typeof withInstallPlatform>,
  path: string,
  init: RequestInit = {},
) =>
  platform.fetch(
    new Request(`https://platform.example${path}`, init),
    env as never,
    {} as never,
  );

describe('the install platform', () => {
  test('answers the tenant its state, on the release installed, only with its token', async () => {
    const { platform } = sandbox();
    const state = await call(platform, '/__platform/tenants/work/state', {
      headers: { authorization: 'Bearer platform-token' },
    });
    expect(await state.json()).toEqual({
      control: { status: 'active' },
      deployment: { active: 'abc123', startupTimeMs: null },
    });
    expect(
      (
        await call(platform, '/__platform/tenants/work/state', {
          headers: { authorization: 'Bearer nope' },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(platform, '/__platform/tenants/other/state', {
          headers: { authorization: 'Bearer platform-token' },
        })
      ).status,
    ).toBe(404);
  });

  test('refuses a deploy or a revert from the account: the install upgrades from its script', async () => {
    const { platform, seen } = sandbox();
    for (const action of ['deploy', 'revert']) {
      const answer = await call(
        platform,
        `/__platform/tenants/work/${action}`,
        {
          method: 'POST',
          headers: { authorization: 'Bearer platform-token' },
          body: '{}',
        },
      );
      expect(answer.status).toBe(409);
      expect(
        ((await answer.json()) as { error: { code: string } }).error.code,
      ).toBe('PLATFORM_DEPLOY_UNSUPPORTED');
    }
    expect(
      (
        await call(platform, '/__platform/tenants/work/deploy', {
          method: 'POST',
          body: '{}',
        })
      ).status,
    ).toBe(401);
    expect(seen).toEqual([]);
  });

  test("passes the compute provider's calls to the sandbox Worker as the account, without the token; nothing else", async () => {
    const { platform, seen } = sandbox();
    const enrolled = await call(
      platform,
      '/__platform/tenants/work/provider/compute/v1/sandboxes',
      {
        method: 'POST',
        headers: {
          'x-gitspace-provider-token': 'platform-token',
          'x-gitspace-user-id': 'u-forged',
        },
        body: JSON.stringify({ machineId: 'm1', environment: { A: '1' } }),
      },
    );
    expect(enrolled.status).toBe(200);
    expect(seen).toEqual([
      {
        url: 'https://sandbox.internal/v1/sandboxes',
        user: env.PROVIDER_ACCOUNT_ID,
        token: null,
        body: JSON.stringify({
          userId: env.PROVIDER_ACCOUNT_ID,
          machineId: 'm1',
          environment: { A: '1' },
        }),
      },
    ]);
    expect(
      (
        await call(
          platform,
          '/__platform/tenants/work/provider/compute/v1/sandboxes',
          {
            method: 'POST',
            headers: { 'x-gitspace-provider-token': 'nope' },
            body: '{}',
          },
        )
      ).status,
    ).toBe(401);
    // The sandbox Worker's own routes are not reachable from outside.
    expect((await call(platform, '/v1/sandboxes')).status).toBe(404);
    expect(seen).toHaveLength(1);
  });
});
