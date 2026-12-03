# @inkibra/streams-api

Portable contracts and cell client for ordered streams.

## Package boundaries

- `@inkibra/streams-api`: stream families, events, cursors, wire contracts, and the platform-neutral client
- `@inkibra/streams-runtime`: SQLite-backed implementation installed inside a hosted cell

The API package depends on `@inkibra/cell`; it does not depend on Worker or Durable Object types.

## Who may call the routes

Streams are server-side infrastructure. Browsers and native or CLI clients
never call the streams routes; they read a stream through the owning domain's
own routes (for example ToneTempo's generation status stream or DJMC's room
streams), which check the viewer first. A host that serves the streams routes
on a reachable address must admit only its own trusted callers: the
recordless cells front door refuses every request without this deployment's
signed admission token with `STREAM_ADMISSION_REFUSED` (401), which the client
surfaces as `StreamAdmissionRefusedError`.

## Cursor model

- A cursor is the last observed sequence for one stream key.
- Consumers pass it back to resume strictly after that event.
- Replay and live delivery use the same ordered cursor contract.

## Install

```bash
bun add @inkibra/streams-api
```

## License

MIT
