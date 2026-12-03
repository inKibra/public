import { describe, expect, test } from 'bun:test';
import { createDevServer } from './dev-server';

describe('createDevServer', () => {
  test('completes a silent request beyond Bun’s default idle timeout when configured', async () => {
    // An explicit loopback address: `localhost` may resolve to a different
    // address family for the client than the one the server bound.
    const dev = createDevServer({
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: 12,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10_500));
        return new Response('completed');
      },
    });

    try {
      const response = await fetch(`${dev.url}/slow`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('completed');
    } finally {
      await dev.stop(true);
    }
  }, 20_000);
});
