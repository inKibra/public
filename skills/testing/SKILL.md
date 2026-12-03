---
name: testing
description: Author and maintain meaningful behavioral/regression tests using real owned machinery, canonical fixtures, deterministic isolation and contract-based colocation. Normal test authoring stays with the main agent.
---

# Testing

## Ownership and purpose

Main normally writes and runs tests directly. Independent test authoring, actual UX/product exploration or review is useful when a fresh perspective adds value, not a mandatory stage. Do not rotate through new reviewers while implementation changes.

A test should fail on a plausible bug in a nameable observable contract: behavior, boundary, state transition, precedence, error or invariant. Keep meaningful regression coverage by default for bug fixes. Correct or extend the existing owning test before adding duplicate coverage; demonstrate that the relevant assertion catches the bug and passes with the fix where practical. Never weaken an assertion simply to match the implementation.

A deliberate product change can require correcting an existing expectation. Establish the intended behavior first. Replace incidental implementation assertions rather than re-pin them.

Reject tautologies, source-text/deletion assertions, mock echoes, bare not-throw, mere nonempty/shape checks and field-forwarding assertions with no behavioral consequence. Don't pin incidental default literals; a consequential default can be covered through the behavior it promises. Do not re-prove unchanged framework primitives from every feature.

## Placement follows the contract

- One file owns the contract: colocate `name.test.ts` or `name.<aspect>.test.ts` beside `name.ts`; use `.test.tsx` beside React `.tsx`. Test/spec naming follows the package. A database, provider scenario or integration dependency does not move a single-owner test out of colocation.
- Cross-module/end-to-end contracts, reusable fixtures and test utilities live in **the owning package's** `__tests__/` directory, with useful subdirectories such as `fixtures/` or `integration/`. Do not create a nested subsystem `__tests__` or a new `tests/` dialect. A suite there must not share the stem/dot-prefix of the source file whose contract it should colocate with.
- Browser end-to-end suites already owned by a Playwright configuration use that configured `testDir`; do not move them merely to satisfy the default layout. Distinguish a real end-to-end user journey from a component test that happens to render several children.
- Type-only proof fixtures follow the package's compiler-included `*.typecheck.ts` convention; see `skill://type-system/references/type-tests.md`. They are not runtime tests.
- Colocate `name.story.tsx` with the real component or page `name.tsx` by default. Shared story fixtures belong in the package fixture owner, not embedded copies of domain objects. Respect an existing discovery exception (a package whose Storybook reads one `storybook/stories/` tree); do not create a second undiscovered story tree.

The existing `bun run lint:test-colocation` enforces placement. Database/process needs don't determine where a test belongs: a colocated test can use PGlite or a real transaction.

## Use real machinery

Exercise the repository's runnable implementations, including real dispatch when routing matters, real queries when selection matters, and real transactions when atomicity matters. Do not mock owned collaborators to make a test smaller while losing the contract.

Use real PGlite/driver machinery where appropriate. Container-backed suites use
`@inkibra/test-support/containers` and the owning package's integration launcher.
For example, the DAL launcher starts PostgreSQL, supplies
`DAL_POSTGRES_INTEGRATION_URL`, runs its suites, and stops resources. Its tests
skip when that endpoint is absent; a supplied invalid endpoint or failed
startup is an error, not a skip. Do not invent a generic availability helper
that the package does not export. Report skips rather than claim coverage.

Control true external boundaries for safe deterministic tests. A contract-true
fake stays tied to the owner's surface; don't build a second domain
implementation. No leaking module mocks or global patches.

## Test support and stubs

Import `stub` from `@inkibra/test-support` (also exported at `/stub`). This is the
canonical escape hatch for a partial **test collaborator**, not a way to make
invalid domain data valid. Never write `as unknown as T`, `as any`, `as never`,
or a local `Partial<T> as T` replacement in tests, fixtures or stories.

`stub<T>()({ used, unused })` requires every public key exactly once, including
optional and unique-symbol members. Supply real required behavior in `used`;
mark deliberately unexercised members with `true` in `unused`. Interface growth
must force a new decision at each fixture. An inert collaborator still needs
an explicit exhaustive `unused` map. Prefer the real owned implementation;
never stub the operation whose behavior the test claims to verify.

The proxy rejects reads, writes, probes and mutations of unused members. If the
scenario expands, implement the newly exercised members or use the real
collaborator. An optional member whose absence is actually inspected belongs in
`used` as `undefined`, not `unused`. Do not spread a stub into another object:
that discards its guards. Put the final collaborator implementation in `used`.
Use real typed callbacks, complete indexed records and concrete union variants;
the helper rejects callable, indexed and union targets. Complete domain records,
rendered story data, composition roots and type-proof inputs need valid
owner-shaped values, not a stub that hides missing facts.

Sources: [stub implementation](../../packages/inkibra/test-support/stub.ts) and
[container helpers](../../packages/inkibra/test-support/containers.ts). General
stub policy lives here; frontend and AI references link back rather than
creating their own casting rules.

## Fixtures and isolation

Prefer existing sourced fixtures, owner constructors/Creation helpers, or deterministic owner-typed builders. Use seeded generated values where useful; spell out the fields whose values matter to the case. Negative cases should make the violated constraint clear, preferably as a named mutation of a valid base. Don't invent a parallel domain shape or force a new fixture-capture system just to write a test.

If real captured data is necessary, anonymize it before committing, retain meaningful shapes/edge cases, and validate it with the owner schema. Do not read production databases during ordinary tests or expose sensitive data in fixtures.

Tests must be deterministic, isolated and order-independent across the suite. Clean up temp resources and connections; restore any permitted environment changes. Prefer explicit signals/conditions over sleeps. Seed randomness and report its seed. Exact snapshots earn their place only when exact output is the contract, not to freeze volatile wording or layout accidentally.

## Use the existing domain testing tools

- **React components/hooks:** `@testing-library/react` with the package's DOM
  setup, real components/providers, accessible queries, meaningful interaction,
  and cleanup. See [React Testing Library](references/react-testing-library.md).
  A DOM assertion does not prove layout, visual polish or browser-only behavior.
- **AI flows:** deterministic provider scenarios while the real flow, stage and
  tool code executes, including strict turn consumption and failure/retry
  cases. Scenarios do not prove model quality.
- **Stories:** real component/page wrappers colocated with their owner by
  default. See [Storybook](../frontend/references/storybook.md) for discovery
  exceptions, providers and controls. Stories are not replacement test suites.
- **Type contracts:** positive and negative compiler proofs from
  [type tests](../type-system/references/type-tests.md); no fixture casts or
  runtime-only execution masquerading as type verification.
- **Workers runtime behavior:** run it in workerd through Miniflare, not a
  Bun approximation. Code that only a Durable Object can run (its SQLite
  storage, DAL branches) runs in a Durable Object host that returns facts for
  the Bun test to assert; code that executes scripts runs where a Worker
  Loader is available.

This repository's tiers and CI: [local/ci.md](local/ci.md), when present.

## Verification

Run the changed tests from their package using its actual scripts/preload. [Toolchain troubleshooting](../../packages/inkibra/build-pack/docs/toolchain-troubleshooting.md) owns checker/preparation failures; don't weaken a schema because its prepared module was not loaded.

Test useful behavior through the public surface. Add a new permanent test only when it protects a real contract or plausible regression; documentation edits need no product tests. A direct experiment/smoke check can answer one-off uncertainty without permanent test load.

For UI changes, inspect and interact with the actual surface. Storybook can prove isolated component behavior, not substituted persistence/app wiring. For CLI, run the actual command; for data access, exercise representative queries/transitions. Compilation isn't behavioral proof.

Report the exercised contracts, actual results and skipped/unavailable checks. Reuse evidence until relevant inputs change; no automatic repeated full-suite run or formal evidence packet.
