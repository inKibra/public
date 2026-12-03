import { expect, test } from 'bun:test';
import { postgresIndexName } from './postgres-identifier';

test('long index names sharing a 63-byte prefix stay distinct within the limit', () => {
  const prefix = 'zerbly_imessage_invitations_ZERBLY_IMESSAGE_INVITATION_';
  const status = postgresIndexName(`${prefix}byConstructStatus`);
  const endpoint = postgresIndexName(`${prefix}byConstructEndpointStatus`);
  expect(status).not.toBe(endpoint);
  expect(new TextEncoder().encode(status).length).toBeLessThanOrEqual(63);
  expect(new TextEncoder().encode(endpoint).length).toBeLessThanOrEqual(63);
  expect(postgresIndexName(`${prefix}byConstructStatus`)).toBe(status);
});

test('names within the limit are unchanged', () => {
  expect(postgresIndexName('tempo-api_type_idx')).toBe('tempo-api_type_idx');
});
