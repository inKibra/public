// The line-delimited JSON protocol between the Rust host and its Bun
// processes (cell executors and app processes). One socket per process: the
// host creates it before the process starts, so the channel itself
// identifies the caller.
//
// The protocol is defined once, in Rust (`src/protocol.rs`); these types are
// generated from it (`protocol.gen.ts`, by `gen-protocol.ts`), so the two
// sides cannot drift (inKibra/core#1479). Nothing here may define a message.

import type { HostEnvelope, ProcessEnvelope } from './protocol.gen';

export type {
  AlarmOutcome,
  AlarmSnapshot,
  CellRef,
  Chain,
  ErrorCode,
  LiveValues,
  ResolvedObjectStore,
  Ticket,
  WireError,
  WireRequest,
  WireResponse,
} from './protocol.gen';
export { PROTOCOL_VERSION } from './protocol.gen';

/** A message from the host (with the slot it is about, if any). */
export type HostMessage = HostEnvelope;
/** A message to the host (with the slot it is about, if any). */
export type ProcessMessage = ProcessEnvelope;

export const toBase64 = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString('base64');
export const fromBase64 = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(text, 'base64'));
