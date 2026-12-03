// The `relay` Worker as a Cell deployment. The same class is four cell
// types, each under a namespace that says where its sessions may connect
// and what a release does to a connection that is open.

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Session } from './relay.worker';

/** The peers the drill runs (`bun build --define`): `host:port` each. */
declare const __PEERS__: string[];

const policy = {
  outbound: { hosts: __PEERS__ },
  callers: ['app'],
  limits: { inFlight: 16 },
} as const;
// A release ends an open connection (the default).
const sessions = namespace('sessions', policy);
// A release waits for an open connection: for a minute, and for six seconds.
const held = namespace('held', {
  ...policy,
  sockets: { onRelease: 'hold', holdMs: 60_000 },
});
const brief = namespace('brief', {
  ...policy,
  sockets: { onRelease: 'hold', holdMs: 6000 },
});
// These sessions may connect nowhere.
const sealed = namespace('sealed', { ...policy, outbound: 'none' });

const binding = (cell: string) =>
  ({
    $binding: 'durable-object-namespace',
    cell,
    prefix: '',
    deadlineMs: 60_000,
  }) as const;
worker(module, {
  // The Worker's own handler connects to the same peers.
  outbound: { hosts: __PEERS__ },
  bindings: {
    SESSION: binding('session'),
    HELD: binding('held'),
    BRIEF: binding('brief'),
    SEALED: binding('sealed'),
  },
  durableObjects: {
    session: { class: Session, options: { namespace: sessions } },
    held: { class: Session, options: { namespace: held } },
    brief: { class: Session, options: { namespace: brief } },
    sealed: { class: Session, options: { namespace: sealed } },
  },
});
