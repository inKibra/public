# @inkibra/test-support

Internal test collaborators, DOM setup and isolated service fixtures.

## Exhaustive collaborators

Prefer real owned implementations and owner-shaped domain fixtures. When a test
must control a collaborator, import `stub` from `@inkibra/test-support` or
`@inkibra/test-support/stub`:

```ts
const port = stub<Port>()({
  used: { read: async (key) => contents.get(key) },
  unused: { write: true, close: true },
});
```

Every public key must appear exactly once, including optional, numeric and
unique-symbol keys. Interface growth therefore invalidates existing stubs until
the test explicitly supplies or excludes the new member. `used` implementations
retain the owner's callback parameter and result types. A `Partial<Port>` cannot
stand in for a complete `used` implementation.

Reading, writing, probing with `in`, defining or deleting an `unused` member
throws a diagnostic naming that member. Do not mark a property unused if the
code must inspect it: model meaningful optional absence as `used: { key:
undefined }`. Descriptors and the supplied prototype are preserved without
invoking getters during construction.

Keep the returned collaborator intact: spreading it into another object drops
its access guards. Supply the final implementation in `used` instead. Do not use
stubs to forge domain records or composition roots. Use real typed functions for
callbacks, complete records for index-signature types, and a concrete owner
variant or real fixture for unions. These unsupported surfaces are rejected by
the helper rather than claiming vacuous exhaustiveness.

`stub.typecheck.ts` contains positive and negative compiler proofs; `stub.test.ts`
exercises runtime failures and descriptor behavior. Run both forms of evidence:

```sh
bun run --cwd packages/inkibra/test-support check:tsc
bun run --cwd packages/inkibra/test-support test
```

## Shared DOM and timers

Import `@inkibra/test-support/dom` before rendering DOM tests. It registers one
shared Happy DOM window, installs deterministic animation/font support, and
retains the runner's native timers so fake-clock restoration cannot strand
Happy DOM's batched zero-delay callbacks.

Use `setTestDocumentUrl` to change the test URL. Clean up rendered roots, not the
shared window: registering or unregistering Happy DOM inside individual suites
invalidates globals and scheduler references held by other tests. Server render
and hydration tests can use `renderToString` without destroying that window.

The DOM module also uses `@napi-rs/canvas` for real HTML/OffscreenCanvas 2D
text measurement. This does not implement browser layout or prove visual
geometry; use the owning Playwright tier for those contracts.

## Isolated services

`@inkibra/test-support/containers` owns PostgreSQL lifecycle helpers.
Use the owning integration launchers, which supply ephemeral connection details,
print service logs on failure, and clean up their containers:

```sh
bun run test:integration   # all owning launchers, as CI's container tier runs them
bun run --cwd packages/inkibra/test-support test:integration
bun run --cwd packages/inkibra/dal-connection test:integration
bun run --cwd packages/inkibra/recordless.web-cells test:integration
```

These commands require a reachable Docker daemon and access to the declared
container images. Do not replace a failed startup with a passing availability
check or reuse production endpoints. The shared fixture smoke test proves
PostgreSQL connectivity, not coverage of downstream concurrency.

Launchers set `process.exitCode = 1` before starting anything, so a launcher
that exits before its suite settles fails instead of passing silently. CI's
container tier runs inside a job container and sets
`TESTCONTAINERS_RYUK_DISABLED=true`: from there Bun exits while Testcontainers
connects its unreferenced Ryuk socket. Launchers stop their own containers, so
Ryuk is only a crash safety net for local runs. A container tier log with no
test counts means no tests ran.

## License

MIT
