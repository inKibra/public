// The `egress` Worker as a Cell deployment, built three ways by the drill
// (`__OUTBOUND__`): its handlers may send to the hosts named, anywhere, or
// (declaring nothing) nowhere. Its objects are in two namespaces: one names
// the same hosts, one may send anywhere.

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Sender } from './egress.worker';

/** `{ hosts: [...] }`, `'any'`, or `null` for a Worker that declares no outbound. */
declare const __OUTBOUND__: { hosts: string[] } | 'any' | null;
/** The hosts the first namespace names. */
declare const __HOSTS__: string[];

const named = namespace('named', {
  outbound: { hosts: __HOSTS__ },
  callers: ['app'],
});
const anywhere = namespace('anywhere', { outbound: 'any', callers: ['app'] });

worker(module, {
  ...(__OUTBOUND__ === null ? {} : { outbound: __OUTBOUND__ }),
  bindings: {
    NAMED: { $binding: 'durable-object-namespace', cell: 'named', prefix: '' },
    ANYWHERE: {
      $binding: 'durable-object-namespace',
      cell: 'anywhere',
      prefix: '',
    },
  },
  durableObjects: {
    named: { class: Sender, options: { namespace: named } },
    anywhere: { class: Sender, options: { namespace: anywhere } },
  },
});
