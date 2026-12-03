// The services drill's `web` deployment: an `agent` cell that calls the
// `billing` deployment's cells and app. Which environment of `billing` it
// reaches is its own environment's to say (docs/environments.md).

import { cell, namespace, service } from '../../../../cell/index';

export const billing = service('billing', { deployment: 'billing' });
const agents = namespace('agents', {
  outbound: 'none',
  callers: ['ingress', 'app'],
  services: ['billing'],
  limits: { inFlight: 32 },
});

export const agent = cell(
  () => ({
    async charge(id: number, amount: number) {
      return billing
        .cell<{ charge(id: number, amount: number): { id: number } }>('account')
        .get('main')
        .charge(id, amount);
    },
    async ask(path: string) {
      const response = await billing.fetch(`https://billing.internal${path}`);
      return { status: response.status, body: await response.json() };
    },
  }),
  { id: 'agent', namespace: agents },
);
