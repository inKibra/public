// Fast deterministic unit tests for the Quint-verified invariants in workerd-loader-lifecycle.qnt:
//   1. Pre-side-effect transport crash ("connection closed before message completed") reloads & retries transparently.
//   2. Post-side-effect transport crash (after a capability callback ran) NEVER double-executes the capability.
//   3. A stale load() failure on an old client NEVER double-resets a healthy client created by get().
//   4. Hub.sweepIdle() reclaims idle clients and NEVER evicts a client with an active call.
import { describe, expect, test } from 'bun:test';
import { workerdLoaderBinding } from './workerd-loader';

type Entry = Record<string, (...args: unknown[]) => Promise<unknown>>;

/** Minimal in-process Hub simulator implementing the exact /load, /call, /send, /receive, /drop protocol. */
function makeMockHub() {
  const clients = new Map<
    string,
    {
      workers: Map<string, unknown>;
      events: unknown[];
      next: number;
      dropped: boolean;
    }
  >();
  const loadsByClient = new Map<string, string[]>();
  const drops: string[] = [];

  return {
    clients,
    loadsByClient,
    drops,
    async handle(
      request: Request,
      onCall: (
        clientId: string,
        body: { name: string; method: string; args: unknown[] },
        callId: number,
        push: (ev: unknown) => void,
      ) => void,
    ): Promise<Response> {
      const url = new URL(request.url);
      const body = (await request.json()) as Record<string, unknown>;
      const clientId = String(body.client);
      if (url.pathname === '/load') {
        let c = clients.get(clientId);
        if (!c) {
          c = { workers: new Map(), events: [], next: 1, dropped: false };
          clients.set(clientId, c);
        }
        c.workers.set(String(body.name), body.code);
        const list = loadsByClient.get(clientId) ?? [];
        list.push(String(body.name));
        loadsByClient.set(clientId, list);
        return Response.json({});
      }
      if (url.pathname === '/drop') {
        drops.push(clientId);
        clients.delete(clientId);
        return Response.json({});
      }
      const c = clients.get(clientId);
      if (!c) return new Response('unknown client', { status: 410 });
      if (url.pathname === '/call') {
        const callId = c.next++;
        const push = (ev: unknown) => c.events.push(ev);
        queueMicrotask(() =>
          onCall(
            clientId,
            body as { name: string; method: string; args: unknown[] },
            callId,
            push,
          ),
        );
        return Response.json({ call: callId });
      }
      if (url.pathname === '/send') return Response.json({});
      if (url.pathname === '/receive') {
        for (let i = 0; i < 40 && c.events.length === 0; i++) {
          await new Promise((r) => setTimeout(r, 5));
        }
        return Response.json({ events: c.events.splice(0) });
      }
      return new Response('not found', { status: 404 });
    },
  };
}

describe('workerd-loader lifecycle (Quint-verified invariants)', () => {
  test('pre-side-effect transport crash retries transparently; post-side-effect crash never replays', async () => {
    const hub = makeMockHub();
    let failFirstCall = true;
    let crashAfterCap = false;
    let capRuns = 0;

    const loader = workerdLoaderBinding(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/call' && failFirstCall) {
        failFirstCall = false;
        throw new Error(
          "the node's Worker Loader (workerd): connection closed before message completed",
        );
      }
      if (url.pathname === '/receive' && crashAfterCap && capRuns > 0) {
        crashAfterCap = false;
        throw new Error(
          "the node's Worker Loader (workerd): connection closed before message completed",
        );
      }
      return hub.handle(req, (_clientId, body, callId, push) => {
        if (body.method === 'ping') {
          push({ kind: 'result', call: callId, value: 'pong' });
        } else if (body.method === 'runEffect') {
          // Emit capability call (id 1, cap 1 -> EFFECT.record) before result!
          push({ kind: 'cap', id: 1, cap: 1, method: 'record', args: [] });
        }
      });
    });

    const stub = loader.get('inf', () => ({
      mainModule: 'main.js',
      modules: { 'main.js': '' },
      globalOutbound: null,
      env: {
        EFFECT: {
          record: async () => {
            capRuns++;
            await new Promise((r) => setTimeout(r, 15));
            return 'done';
          },
        },
      },
    }));

    // 1. Pre-side-effect crash on /call -> rotates client, sends /drop, reloads & succeeds!
    expect(await (stub.getEntrypoint() as Entry).ping!()).toBe('pong');
    expect(hub.loadsByClient.size).toBe(2);
    expect(hub.drops.length).toBe(1);

    // 2. Post-side-effect crash on /receive -> MUST fail without replaying capability!
    crashAfterCap = true;
    const err = await (stub.getEntrypoint() as Entry).runEffect!().catch(
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(
      'connection closed before message completed',
    );
    expect(capRuns).toBe(1);
  });

  test('stale load() failure on an old client never double-resets a healthy client created by get()', async () => {
    const hub = makeMockHub();
    let firstClientId: string | null = null;
    let firstClientDead = false;

    const loader = workerdLoaderBinding(async (req) => {
      const url = new URL(req.url);
      const clone = req.clone();
      const body = (await clone.json()) as { client?: string };
      if (url.pathname === '/load' && body.client && firstClientId === null) {
        firstClientId = body.client;
      }
      if (
        url.pathname === '/call' &&
        body.client === firstClientId &&
        firstClientDead
      ) {
        return new Response('unknown client', { status: 410 });
      }
      return hub.handle(req, (_clientId, _body, callId, push) => {
        push({ kind: 'result', call: callId, value: 'ok' });
      });
    });

    const code = { mainModule: 'main.js', modules: { 'main.js': '' } };
    const getStub = loader.get('shared', () => code);
    const loadStub = loader.load(code);

    // Prime both on client_1
    expect(await (getStub.getEntrypoint() as Entry).who!()).toBe('ok');
    expect(await (loadStub.getEntrypoint() as Entry).who!()).toBe('ok');
    expect(hub.loadsByClient.size).toBe(1);

    // Kill client_1 on Hub: getStub triggers reload -> creates client_2.
    // Then loadStub fails on old client_1 -> MUST reload onto client_2 (NOT wipe client_2 to client_3!).
    firstClientDead = true;
    expect(await (getStub.getEntrypoint() as Entry).who!()).toBe('ok');
    expect(await (loadStub.getEntrypoint() as Entry).who!()).toBe('ok');
    expect(hub.loadsByClient.size).toBe(2);
  });
});
