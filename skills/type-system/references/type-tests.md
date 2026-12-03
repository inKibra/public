# Type tests: prove accepted and rejected programs

A type test compiles a small consumer of the real contract. Its result is the
compiler accepting intended usage and rejecting forbidden usage. Runtime tests
cannot prove that a factory preserved an exact key union or that a missing
capability is impossible to call.

## What deserves a proof

- A factory preserves literal names and ties each key to its own payload/result.
- A branded identifier cannot substitute for another identity domain.
- A discriminated union forbids a success value with failure-only fields, or
  forces handling of a newly introduced state.
- A flow's required dependencies survive tool-map composition; erasing one
  tool's evidence cannot make the flow callable without those dependencies.
- A schema/codec's input value determines the output type; callers cannot choose
  an unrelated generic to manufacture a result.

Use the real exported factory, schema or owner type. A hand-copied test-only
interface can keep passing while the production contract widens. Do not fill
fixtures with `as unknown as`, `as any`, `as never` or `stub<T>()` to manufacture
the property being tested. Owner constructors and typed input parameters give
honest values; compile-only `declare` bindings are appropriate when testing
assignability without constructing a runtime instance.

## Positive and negative checks belong together

A successful assignment to a broad target proves only assignability. It does
not prove the inferred type stayed exact: `any` can pass it too. Assert the
specific inferred member/key/result where that matters, using the package's
existing type assertion convention, and pair it with a forbidden call or
assignment that would become legal if the relationship widened. Do not invent
an assertion framework for one test.

Use `@ts-expect-error` on the exact intentionally invalid expression, with a
reason naming the invariant. Never use `@ts-ignore`, a file-wide suppression,
or a cast to make the negative case compile. Keep each invalid expression
small: an unrelated missing property or misspelled method must not accidentally
satisfy the expected-error directive. When establishing a regression, inspect
the unsuppressed diagnostic to confirm it fails for the intended reason.

An unused directive is a failed proof obligation. Trace the owner/generic that
lost precision; do not remove the test to restore a green check. If product
requirements intentionally make the usage legal, update both the contract and
its positive/negative cases explicitly.

## Placement and execution

Follow the package's established `*.typecheck.ts` or type-test naming and compiler
inclusion. Colocate a single-owner proof beside that owner; put cross-module
proofs and reusable fixtures in the package's `__tests__/` tree. Keep compile-only
fixtures out of runtime test discovery. Do not put intentionally invalid runtime
calls in a `*.test.ts` just because `@ts-expect-error` silences the compiler.

Run the actual package compiler check, including the fixture in its TypeScript
program. `bun test` transpiles TypeScript; it does not establish these proofs.
Do not dot-prefix fixtures: the checker ignores leading-dot files. Use the existing
[toolchain workflow](../../../packages/inkibra/build-pack/docs/toolchain-troubleshooting.md),
not an improvised compiler invocation that skips package configuration.

## Repository examples

- [`router/lib/api-route.execution-result.typecheck.ts`](../../../packages/inkibra/router/lib/api-route.execution-result.typecheck.ts):
  what a route's handler may return and what its caller receives, context
  codecs included. Read the positive calls alongside each rejection.
- [`router/lib/create-mutation.typecheck.ts`](../../../packages/inkibra/router/lib/create-mutation.typecheck.ts):
  a mutation keeps the entity type its route returns.
- [`query-cache/__tests__/query-cache.typecheck.ts`](../../../packages/inkibra/query-cache/__tests__/query-cache.typecheck.ts):
  cached entities stay immutable and keyed by `type` and `id`.

These are examples of real contracts, not permission to copy their fixture
placement or legacy patterns without checking the current testing convention.
General placement, real machinery and fixture rules belong to `skill://testing`.
