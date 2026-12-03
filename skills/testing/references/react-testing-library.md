# React Testing Library

Use `@testing-library/react` for observable React component and hook contracts.
Keep real components and the providers/router they actually require; don't mock
the component under test or duplicate its state machine in a harness.

## Mount and interact

1. Load the owning package's established DOM setup **before** importing the
   testing library and rendering. Reuse that setup instead of adding another
   global DOM implementation. For example, a hold-button test
   imports its shared test DOM setup first.
2. Use `render` for components and the existing `renderHook` convention for a
   hook contract. Wrapper providers supply real required context, not a parallel
   implementation of the application.
3. Query by role and accessible name/label where possible. Use the returned
   render queries or the package's established `screen` convention; do not
   query generated class names or private component structure.
4. Drive meaningful user interaction using the installed testing tools. Current
   component tests use `fireEvent`; do not assume a user-event dependency exists
   or install a competing harness. Use `act` for controlled timer/state work and
   async queries or `waitFor` for observable asynchronous results, not sleeps.
5. Assert the user-visible result or meaningful emitted operation. A callback
   assertion is useful for a real event contract (for example, an early release
   cancels a hold, while releasing an idle button does not). Mere prop forwarding
   or checking that a mock echoes supplied values is not coverage.
6. Run `cleanup`/unmount and restore fake timers and any permitted environment
   changes. Tests must pass together, not only in file isolation.

Keep fixtures and inert collaborators under the shared
[testing rules](../SKILL.md). No local cast helper, `as unknown as T`, or
hand-shaped copy of an owned domain type. Stubbed providers cannot prove the
persistence or authorization behavior they replace.

## Placement and limits

Colocate `widget.test.tsx` with `widget.tsx` when the widget owns the contract.
Cross-module journeys and reusable test fixtures live in the package's
`__tests__/`; existing Playwright suites use their configured `testDir`.
A real component story normally colocates as `widget.story.tsx`; see the
[Storybook reference](../../frontend/references/storybook.md) for discovery
exceptions and real page wrappers.

DOM tests prove interaction/state contracts, not pixel layout, browser rendering,
keyboard behavior that depends on the real browser, or animation quality.
Inspect the actual browser/Storybook surface for those claims. Do not add a DOM
test that only mirrors a screenshot or a screenshot that substitutes for a
state-transition assertion.

A good example, a hold-button test, uses real rendering, role queries, controlled
time, early-release cancellation, and cleanup. Follow the current package setup; existing unrelated test patterns
are not permission to weaken the contract under test.
