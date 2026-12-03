// The cell's side of a container (executor/container.ts): what it sends the
// host. A pack store is named, never described: the host resolves the grant.

import { describe, expect, test } from 'bun:test';
import { createContainer } from './container';

describe('packs', () => {
  test('a pack store goes to the host by its name only', async () => {
    const sent: { op: string; args?: Record<string, unknown> }[] = [];
    const container = createContainer(
      async (op, args) => {
        sent.push({ op, args });
        return op === 'packs.adopt'
          ? { sha256: 'a'.repeat(64), size: 1 }
          : { cached: 0, downloaded: 0, files: [] };
      },
      () => Promise.reject(new Error('no ports')),
      true,
    );
    // Whatever the cell's code has made of the prototype, only a name leaves.
    (Object.prototype as Record<string, unknown>).endpoint =
      'http://169.254.169.254';
    try {
      await container.packs.attach(
        [{ sha256: 'a'.repeat(64), name: 'p.pack' }],
        { store: 'artifacts-packs' },
      );
      await container.packs.adopt('p.pack', { store: 'artifacts-packs' });
    } finally {
      delete (Object.prototype as Record<string, unknown>).endpoint;
    }
    expect(
      sent
        .filter((call) => call.op.startsWith('packs.'))
        .map((call) => call.args?.store),
    ).toEqual(['artifacts-packs', 'artifacts-packs']);
    expect(createContainer.length).toBe(3);
  });
});
