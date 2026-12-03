---
name: type-system
description: Treat TypeScript as a proof engine: preserve connected owner contracts, inference, brands, unions, constraints, validation and typed failures. Use for ALL TypeScript work, especially type errors, assertions, predicates, generics, type tests, schema and API changes. Apply the rules directly; no specialist delegation is required.
---

# Type system

## The type checker is a proof engine

Types are not annotations added to JavaScript to make it compile. A declared
union rules out invalid states; a brand distinguishes identities; a generic
connects input evidence to output; a validated boundary carries proof into
trusted code. Every caller gets to rely on those facts. Preserve that proof
through every helper, callback, factory, adapter and stored representation.

Compilation proves only what the declarations actually express. It cannot
prove business behavior hidden behind casts, lying predicates, no-op
implementations or unexecuted validators. Runtime tests and validation
complement type proofs; neither replaces them.

Prefer `type` over `interface`, inference over redundant annotations, and
existing owner helpers over manual reconstruction. Never use `any`, suppression,
widening or casts to make a mismatch disappear.

**Avoid forwarding helpers.** If a function merely calls another function, call
that function directly. Extract meaningful behavior—not a shorter name or a
way to avoid repeating arguments. This includes helpers that pin some arguments
of one call: `const denied = (reason) => X.create('…', { kind: 'denied', reason })`
is still one call with a shorter name. `bun run lint:wrappers` rejects new ones.

## Find the actual mismatch

A type error is a diagnosis, not a disease. Before changing the code, read the
owner declaration and direct callsites and trace where their relationship
became false or lost precision. Correct a wrong caller; correct a wrong
declaration at its owner; simplify a representation generic code cannot
honestly construct. Natural-looking code does not automatically prove that
the declaration is wrong. Never replace a rejected line with one the checker
cannot see through.

Do not widen a callback parameter to `unknown`, change function-property
syntax to exploit method bivariance, insert shape probes, or introduce an
unrelated result generic as a repair. Fix the actual relationship, then remove
the compensating casts/guards/helpers. Apply the
[proof rules](references/type-proof-rules.md) when reasoning about the seam;
no panic protocol or mandatory oracle is needed.

Existing code/comments are not permission to extend an unsound pattern. Check claims against the owning contract when relying on them. Fix an owned capability when needed for the task, without creating a parallel consumer implementation or redesigning unrelated systems.

## Connected types and inference

- Import the canonical type or derive with indexed access, namespace members, Pick/Omit, Parameters, typeof or owner aliases. Don't repeat domain unions, DTOs, SDK options or result envelopes by hand.
- Prefer named owner-exported contracts for public APIs, not ReturnType of an implementation factory. Deriving from an external SDK function is appropriate when that is its only exported contract; generic utilities may derive from their function input.
- Tie consumer generics to an actual owner value: a caller-selected `read<T>(codec: AnyCodec): T` is a cast in disguise. Preserve exact keys/literals through factories instead of widening to Record<string, ...>.
- Inference needs evidence in the right direction. Don't repair contravariant/conditional inference loss with downstream casts. Use an owner alias, covariant schema member or simpler constructible representation.
- Do not pass a server runtime object into a browser merely to recover its type. Use typed portable contracts/clients or serializable descriptors at real runtime boundaries.
- Bound factory helpers can remove repeated package-owned type arguments; they must preserve per-call information, not introduce a layer with no purpose.
- Generic code must be able to construct the representation honestly. Deferred conditional types and uninhabitable mapped shapes are not a reason to force a cast; choose a total representation that preserves the intended relationship.
- A factory returning an owner object should return that actual contract, not a wrapper that recopies selected fields merely to keep a compatibility layer alive.

## IDs, constraints and valid states

Use branded IDs throughout records, arguments and results, including local helpers. Derive `Entity['id']` when appropriate and construct IDs with the owner/Brand helper, not a cast or consumer-local brand. Use exported typename/content-type constants and existing entity constructors.

Use discriminated unions for distinct states rather than optional bags that allow invalid combinations. Branch on the declared type/kind/tag, positively and exhaustively. An actually optional field is fine; absence is not a substitute for modeling a state transition.
Never classify a declared closed union by missing keys (`!('code' in value)`)
or resemblance to the success case. Use the positive discriminant and a
`never` exhaustiveness check where needed. If a new variant becomes possible,
the compiler should identify the consumers that must handle it.

Typia tags encode real constraints at the owner: formatted/nonempty strings, bounded integral numbers and other recurring invariants. Preserve them through consumers. Don't invent restrictions merely to look precise or mechanically brand generic primitives. Serialized timestamps use the canonical ISO date-time string contract, not in-memory Date; parse only where arithmetic needs it.

## Assertions, guards and boundaries

An assertion is admissible only at an owning producer that just constructed the value to its declared spec, in one direct hop. No `as unknown as T`, `as any`, `as never`, or casting a received object to manufacture indexing access. Delete useless assertions.
`as const` for literal preservation and `satisfies` for compatibility checking
are not permission to assert an unrelated domain type; prefer them where they
let the checker retain and verify the value's actual evidence.

A predicate must prove every property it claims, or classify a value already validated against its declared union. Checking a typename on unknown is not proof of a whole entity. Owners own reusable constructors/classifiers; consumers don't fork them. A helper must preserve type information and beat direct code; remove redundant guards that cannot narrow anything.

`unknown` belongs at actual external boundaries, not as a way to weaken typed internal input. If an owned API returns unknown despite knowing the type, fix that signature rather than reconstructing its proof at every caller.

Validate external input with the owner's generated schema and pass validated data inward. Validation failures remain explicit failures; don't drop malformed events and acknowledge their cursor. Validate once per real ingress, not repeatedly between typed functions.
The host must execute the owner's relevant path/body/query/event/completion
validators, not merely store them as metadata. Use the validated `.data`,
not the original raw input. A void validator cannot serve as the default
for a non-void contract; require the real schema. Preserve absent, invalid,
rejected and failed as distinct states when the owner distinguishes them.

## Schema sources

Adjacent `*.schemas.ts` files contain only generated Typia/type-macro value declarations, necessary imports and exports. Types, projections, parsing/normalization policy, compositions and error mapping remain in the adjacent owner module. Use the existing prepared schema mechanism; no generated sibling .schemas.js artifacts.

Import Typia from `typia/lib/module`. Let factory signatures be inferred. Prefer createValidate over createValidateEquals unless rejecting every extra property is a real boundary invariant. Validation is not sanitization: where canonical output must exclude unknown fields, use the generated plain clone/prune helpers; prune mutates, so clone when you don't own the input. Do not use throwing assert variants on expected dynamic input.

See [toolchain troubleshooting](../../packages/inkibra/build-pack/docs/toolchain-troubleshooting.md) for preparation/preload/checker mechanics.

## Errors are owned data

- Define Inkibra-owned expected errors with `@inkibra/error-base` defineError beside their contract; derive instances with ErrorDescriptorType. Do not create parallel string-code taxonomies, bare Error unions or lookalikes. When the message is fixed, define it with `.message('Text')` so every call is `X.create(data, cause)`; use `.message<Template>()` only when each instance supplies its own text.
- Construct errors inline at the failure site. No error-constructor helpers (`const unavailable = (cause) => X.create(…)`, `failure(reason)`, `billingUnavailable`) and no lossy converters that take `cause: unknown` and return one generic error (`organizationStorageFailure`). Both collapse distinct failures, hide the variant from the reader and get copied by every later caller.
- Transport them through neverthrow Result/ResultAsync. Expected failures include invalid input, missing records, conflicts, authorization rejection, timeout/cancellation and provider/storage failures—even when the current function cannot resolve them.
- Compose existing Results with map/mapErr/andThen/orElse/match. Never throw an Err to move it through catch/fromPromise. Prefer ResultAsync over Promise<Result> unless the owner interface requires otherwise.
- Contain foreign throwing APIs at the smallest owning adapter, mapping into an appropriate owned error or preserving the foreign owner's precise contract. Do not catch/rethrow the same error at each layer.
- Map meaningful variants at the boundary owning HTTP/UI/workflow/retry policy, exhaustively where the union is closed. Don't collapse distinct failures into success-shaped defaults or an indiscriminate generic 500. Inside the boundary, propagate the owner's typed error unchanged (`err(response.error)`); add the owner's error to your union instead of rewrapping it. A converter from one error type to another exists only at that owning boundary and keeps every variant.
- Typia keeps IValidation; the consuming owner maps validation failure into its error contract. Don't wrap infallible helpers in Result.
- Throws are for broken established invariants, impossible branches, missing required transforms or unrecoverable bootstrap—not normal product outcomes. Isolate foreign transaction APIs that mechanically need an exception for rollback inside their adapter.

## Absence and cutovers

Required facts must be supplied or fail at their boundary. Meaningfully optional facts remain optional and are interpreted where their meaning lives. A default is valid when it is a real domain rule, not an empty-string/zero seed to fake a complete object. Do not use blanket Partial over a required owner merely to justify a merge/default layer. An unfinished form or patch is a distinct intentional state, not a weakened stored entity.

Cut callers over to the intended contract and remove obsolete declarations,
aliases and reachable compatibility paths. Do not replace a required writer,
codec, shutdown operation or other capability with a no-op just because its
signature compiles. Data conversion follows `skill://data-access`; domain
types don't carry old storage variants forever.

## Type tests are executable proof obligations

Keep positive and negative compile-time tests for contracts whose precision can
regress: brand separation, literal/key preservation, correlated generics,
required dependencies, and invalid union states. Exercise the public factory
or consumer boundary, not a copied type invented in the test.

A positive assignment alone does not detect widening to `any` or a broad
constraint. Pair it with a relevant forbidden assignment/call. An unused
`@ts-expect-error` means the forbidden program now compiles: investigate the
lost proof, never delete the directive merely to get green. Intentional
contract changes require an explicit revision of the invariant.

Use the package's existing `*.typecheck.ts`/type-test convention and actual
compiler check. `bun test` transpilation is not a type-test run. See
[type tests](references/type-tests.md) for placement, exactness and diagnostic
checks; general fixture/isolation rules remain in `skill://testing`.

## References

- [Connectedness](references/connectedness.md): source derivation, SDK boundaries and advisory scanner.
- [Proof rules](references/type-proof-rules.md): concrete assertion, variance and representation patterns.
- [Type tests](references/type-tests.md): positive/negative compile-time contracts and inference regressions.
- [Absence and defaults](references/absence-and-defaults.md): required, optional and genuinely defaultable facts.
- [Review questions](references/review-rubric.md): optional focused ownership review, not a gate.
- [Tooling](references/tooling.md): existing mechanical signals and limitations; no new framework prerequisite.
