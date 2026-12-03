# Type-proof decision rules and positive patterns

Use these concrete patterns when a type mismatch or assertion needs closer
inspection. Apply them directly; no specialist consultation is required.

## 2. Anti-pattern taxonomy and mechanical decision rules

This taxonomy converts the dossier's accepted/rejected calibrations into agent-checkable rules. Each rule includes a one-line test, a specimen it rejects, and the correct alternative it prescribes.

### Rule A: Producer-blessing test for casts

- **One-line test:** A cast is admissible only when the current module owns the target type, the immediately preceding code constructed the value to that target's declared spec, the cast is one direct hop (`expr as T`), and no `unknown`/`any`/`never` waypoint appears.
- **Rejects specimen:** #9 `(() => undefined as TRun)` and #1 `auth as never`.
- **Prescribes:** For #9, change the type representation/default so `undefined` is actually the type (`TRun = undefined`), or require a real producer. For #1, fix the union so the natural discriminant branch returns without a cast.
- **Accepted calibration:** `return ctxResult as THandlerContext` at the end of an owner function that just constructed the value to spec.
- **Reasoning:** This is the pragmatic resolution to zero-cast purism: TypeScript sometimes cannot express an owner-local construction proof, but only the producer is allowed to bless what it just built.

### Rule B: Predicates are casts; predicates must be truthful

- **One-line test:** For `function f(x): x is T`, every property promised by `T` must be established by the predicate body or by a called owner parser/classifier whose contract establishes it.
- **Rejects specimen:** #3 `isObjectRecord` proving only `object !== null` while claiming `Record<string, unknown>`.
- **Prescribes:** Narrow the predicate signature to what is actually proven (`value is object`) or strengthen the implementation to prove the promised record/indexing invariant.
- **Reasoning:** A type predicate changes the caller's type without the compiler checking the body against the predicate. It is therefore semantically a cast with runtime ceremony.

### Rule C: Never weaken to `unknown` after a typed boundary

- **One-line test:** If the caller's value already has a declared non-`unknown` type, a new helper/guard/parser may not accept it as `unknown` unless the value is crossing a true dynamic boundary.
- **Rejects specimens:** #4 and #6.
- **Prescribes:** Type the helper against the real owner union/member; if the helper cannot be written honestly, fix/export the owner type or classifier.
- **Reasoning:** `unknown` is a quarantine type for untrusted data, not a solvent for inconvenient internal types.

### Rule D: Helpers must beat direct code

- **One-line test:** A helper is allowed only if its parameter and return types preserve at least the precision of every intended direct callsite and reduce duplication without hiding discriminants/properties.
- **Rejects specimen:** #5 `authActionErrorMessage(response: { error: unknown })` replacing direct `.error.message`.
- **Prescribes:** Keep direct property access, or derive the helper parameter from the exact result type (`type AuthError = Extract<...>` / indexed access / `Parameters` / owner alias) so it proves at least what direct code proved.
- **Reasoning:** Abstraction that weakens types is worse than duplication; it creates a proof sink.

### Rule E: Owners export classifiers; consumers do not classify owner domains locally

- **One-line test:** If a type/union/brand/domain rule is declared in package P, any reusable constructor/classifier/parser for it must live in P or in P's schema/helper file, not in consumers.
- **Rejects specimens:** #2, #4, #16.
- **Prescribes:** Export owner classifiers typed against the real union; import them. Use typia/schema helpers in owner-adjacent `*.schemas.ts` for true runtime boundaries.
- **Reasoning:** Owner-local helpers preserve semantic authority and avoid divergent dialects.

### Rule F: Reference, don't restate

- **One-line test:** If a type/value relation can be expressed by referring to the source type/value (`Type['field']`, `typeof value`, `Pick`, `Omit`, `ReturnType`, `Parameters`, owner alias, namespace member, `satisfies`, `as const`), do not hand-write the same union/constant/generic arguments.
- **Rejects specimens:** #14 and #15.
- **Prescribes:** Use `ClientApiExecutionResult<R>` and a bound route-handler factory beside the run-context owner.
- **Reasoning:** Restatement converts a live relationship into dead text that drifts. TypeScript docs explicitly support indexed access and utility transformations; `satisfies` preserves specific inference while checking compatibility.

### Rule G: Fix the cause, not the diagnostic

- **One-line test:** Inspect intended behavior, the caller and the declaration chain before inserting a guard, cast, helper or widened parameter.
- **Rejects:** Treating a cast as a repair, or assuming natural-looking caller code proves the declaration wrong.
- **Prescribes:** Correct the caller when its assumption is wrong; repair the owner signature or generic representation when that loses information. For a genuinely optional run context, choose a representation generic code can actually construct.
- **Reasoning:** Both callers and declarations can be wrong. Local laundering preserves the mismatch instead of resolving it.

### Rule H: Positive discriminants and exhaustiveness over absence probes

- **One-line test:** A closed union must be classified by its declared discriminant and handled exhaustively; `!('k' in x)` is not a valid primary classifier for a declared union.
- **Rejects specimens:** #1 and #7; secondary for #2.
- **Prescribes:** Use `r.type === 'Err'`, `r.error.type === 'TransportError'`, or exhaustive `switch` plus `never` check.
- **Reasoning:** TypeScript's narrowing is built to understand discriminated unions; absence probes are brittle, especially when absence is used to identify error by "not success."

### Rule I: Negative type tests are proof artifacts

- **One-line test:** If an `@ts-expect-error` becomes unused in a negative test, treat it as a possible widening regression until the forbidden assignment is again rejected or the invariant is explicitly removed by design.
- **Rejects specimen:** #10.
- **Prescribes:** Restore the negative test and repair the erased/widened type.
- **Reasoning:** A negative test becoming legal is not cleanup; it is evidence that an illegal state became representable.

Use positive consumer examples alongside these negative proofs. Preserve exact
keys, brands and input/output relationships through the real exported factory;
a copied test type or an `any` result can make a positive-only check meaningless.
Run the actual compiler with the fixture included. See [type tests](type-tests.md)
for diagnostic checks and placement; no new testing framework is required.

### Rule J: Seam parameters preserve variance-carrying information

- **One-line test:** Public/application seam callbacks may not replace specific parameter types with `unknown` or method syntax to exploit bivariance; variance problems must be solved in the API type.
- **Rejects specimen:** #11.
- **Prescribes:** Keep function-property signatures with specific `RouteHandlerArgs<R>` / `RouteContextType<R>` and introduce an owner alias/factory that makes assignability true without erasure.
- **Reasoning:** Function parameters are where caller/callee contracts meet. Erasing them makes the seam compile by hiding the contract.

### Rule K: No guard sediment

- **One-line test:** Every guard must either narrow a currently possible declared variant or parse a dynamic boundary value; otherwise delete it.
- **Rejects specimen:** #12.
- **Prescribes:** Remove redundant/dead checks; make unreachable branches unrepresentable and use exhaustive handling.
- **Reasoning:** Stacked guards are often residue from trying random checks until the error disappears.

### Rule L: No useless assertions

- **One-line test:** If removing an assertion leaves the same type and no error, delete it. A producer boundary is not a reason to retain an assertion that proves nothing.
- **Rejects specimen:** #13.
- **Prescribes:** Delete the assertion.
- **Reasoning:** Useless assertions train future agents to distrust exact types.

### Rule M: Consumer results must be owner-derived

- **One-line test:** For a consumer function returning contract data, changing the owner value argument must mechanically change the return type; callers may not select the result type independently.
- **Rejects specimen:** `readContext<T>(codec: AnyContextCodec): T` and hooks that accept a server route object only to infer event types.
- **Prescribes:** Generic over the owner value (`C extends AnyContextCodec`) and derive `ContextCodecDataType<C>`; expose a typed client, handler, or serializable descriptor at runtime boundaries.
- **Reasoning:** An unrelated result generic is a caller-controlled cast without `as`; transporting the owner object for type identity also couples runtime layers that should share only a contract.

### Rule N: Inference evidence must be covariant

- **One-line test:** If a generic is inferred only from validator/callback input positions, do not trust the inferred type to preserve the concrete contract.
- **Rejects specimen:** `defineSchema<T>(validate: (input: unknown) => ValidationResult<T>)` when `T` is recovered only through an invariant/contravariant validator and widens to its constraint.
- **Prescribes:** Infer a schema/validator value type `S` from a covariant position and derive `ValidatedType<S>`, or expose the payload type as a covariant owner member; pin exactness with positive and negative type tests.
- **Reasoning:** Callback inputs describe what a function can accept, so inference can choose a supertype. The schema value is the stable evidence for the produced type.

### Rule O: Runtime hosts execute owner validators

- **One-line test:** Every `unknown` value crossing wire/storage/IPC must be validated by the contract owner's executable schema before user code observes it, and the validated `.data` must replace the raw input.
- **Rejects specimen:** A host that stores body/path/query validators on route metadata but calls handlers with raw values; an event stream that validates JSON syntax but not event/completion payloads; a malformed payload that is silently dropped.
- **Prescribes:** Validate path, query, body, event, and completion at the owner-controlled ingress; return structured failures and require explicit schemas for non-void contracts.
- **Reasoning:** A declared validator that the host does not execute is type theater. Silent fallback turns corrupt dynamic input into plausible application state.

### Rule P: Generated factories own their result signature

- **One-line test:** If removing a declaration's annotation leaves the same inferred type, remove the annotation.
- **Rejects specimen:** `export const validateFoo: (input: unknown) => IValidation<Foo> = typia.createValidate<Foo>();`
- **Prescribes:** `export const validateFoo = typia.createValidate<Foo>();` — the factory's inferred signature is the contract. Same for `createValidateEquals`, `json.createValidateParse`, and the `plain` clone/prune factories.
- **Reasoning:** Restating a factory's generated signature converts a live owner relationship into dead text that can drift, and forces an otherwise unnecessary `IValidation` import.

### Rule Q: Recoverable failures are values

- **One-line test:** If any caller could reasonably handle, map, retry, or report the failure, return it as `Result`/`ResultAsync`; throw only when continuing would violate an already-established trusted invariant.
- **Rejects specimen:** `if (result.isErr()) throw result.error;` inside a `ResultAsync.fromPromise` body; `throw new Error('not found')` for a missing record; catch-and-return-`undefined` where absence and failure differ.
- **Prescribes:** Owner-defined discriminated error unions composed through neverthrow (`andThen`/`mapErr`/`match`); foreign exceptions converted once at the smallest owning adapter; `assertNever` retained for impossible closed-union variants.
- **Reasoning:** Exceptions erase the declared failure channel the checker could otherwise prove exhaustive; throwing an existing `Err` launders a typed failure into an untyped one and back.

### Rule R: Preserve semantic types in every function signature

- **One-line test:** If any function signature — exported or local: functions, methods, constructors, callbacks, closures — or any contract position (record field, payload, durable record) holds an identifier, timestamp, or constrained value, its type is the owner's branded/tagged type — not raw `string`/`number`.
- **Rejects specimen:** `function scheduleDunning(sessionId: string, dueAt: number, bills: BillingRecord[])`; a private helper `function loadSession(sessionId: string)` where `Session['id']` exists; a durable record declaring `requestId: string` when the owner exports a branded id; `retryCount: number` where the domain requires a non-negative integer.
- **Prescribes:** Owner branded ids (`Brand<'…'>` via `Brand.createId2()`, or indexed access like `Session['id']`), `IsoDateTime` for time, typia tags for constraints (`string & tags.MinLength<1>`, `number & tags.Type<'uint32'> & tags.Minimum<1>`, `tags.Pattern`, template-literal shapes). Precision lives at the owner; never mint a consumer-local brand for an owned concept, and never tag a value with a constraint it does not honor. Genuinely generic primitives (free-form text, unconstrained counts) stay raw — the trigger is an existing owner type or a real recurring invariant created at the owner.
- **Reasoning:** Tags flow into every generated validator, so precision declared once becomes runtime enforcement at every boundary; a raw-primitive parameter erases the caller's proof exactly like an `unknown` parameter, only silently — and function visibility does not change what the widening destroys downstream.

## 3. Positive pattern language

The positive language is intentionally phrased as actions an implementation agent can choose instead of laundering.

### Pattern 1: Parse boundary data into proof-carrying domain data

Use when input is truly outside the type system: JSON, env, storage, wire, IPC, user-provided plugin data.

- Put schema validators in owner-adjacent `*.schemas.ts` files.
- Return a domain type, branded primitive, or discriminated result union.
- Do not return `void` from validation when the caller needs the proof.
- Do not keep `unknown` after successful parsing.

Lineage: King's `parseNonEmpty :: [a] -> IO (NonEmpty a)` preserves the non-empty proof, unlike `validateNonEmpty :: [a] -> IO ()` which throws it away: https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/.

### Pattern 2: Classify closed unions by positive discriminants

Use when the type already declares a `type`, `kind`, `tag`, or equivalent literal field.

```ts
if (auth.type === 'Err') return auth;

switch (result.error.type) {
  case 'TransportError':
    return handleTransport(result.error);
  case 'ValidationError':
    return handleValidation(result.error);
  default: {
    const exhaustive: never = result.error;
    return exhaustive;
  }
}
```

TypeScript documents discriminated unions and `never` exhaustiveness in the Narrowing handbook: https://www.typescriptlang.org/docs/handbook/2/narrowing.html.

### Pattern 3: Export owner classifiers and smart constructors

Use when multiple consumers need the same classification or construction rule.

- Put `isClientTransportFailure`, `isAuthenticated`, `hasRole`, `createSessionId`, etc. beside the owner type/package.
- Type parameters against the real union/domain type, not `unknown`, unless the owner helper is itself a boundary parser.
- Re-export public helpers rather than cloning private ones.

Good classifier shape:

```ts
export function isClientTransportFailure(
  error: ClientApiExecutionResult<Route>['error'],
): error is ClientTransportFailure {
  return error.type === 'TransportError';
}
```

[INFERENCE] Exact local type names may differ; the rule is to derive the parameter from the owner result/error type rather than restating it.

### Pattern 4: Derive related types from source types

Use when a form, helper, route, API result, or UI state mirrors part of an existing contract.

Tools:

- `Type['field']` and `Type['field']['nested']` for field references. Source: https://www.typescriptlang.org/docs/handbook/2/indexed-access-types.html.
- `Pick<T, K>` / `Omit<T, K>` for structural subsets. Source: https://www.typescriptlang.org/docs/handbook/utility-types.html.
- `ReturnType<typeof fn>` and `Parameters<typeof fn>` for function-derived types. Source: https://www.typescriptlang.org/docs/handbook/utility-types.html.
- `typeof value` plus `as const` for value-to-type derivation; TS 3.4 says const assertions let TypeScript take the most specific type of an expression. Source: https://www.typescriptlang.org/docs/handbook/release-notes/typescript-3-4.html.
- `satisfies` for compatibility checks without widening; TS 4.9 says it validates matching a type without changing the expression's resulting type. Source: https://www.typescriptlang.org/docs/handbook/release-notes/typescript-4-9.html.

Good shape:

```ts
type ProfileFormFields = {
  sex?: ProfileType['sex'];
  activityLevel?: ProfileType.ActivityLevel;
};

const routeConfig = {
  mode: 'authenticated',
  method: 'POST',
} as const satisfies RouteConfig;
```

### Pattern 5: Bind repeated generic constants once

Use when the same type/value arguments appear per callsite.

Bad shape:

```ts
createApiRouteHandler<typeof Route, WebHandlerRunContext>({...})
```

repeated everywhere.

Good shape:

```ts
export const createWebRouteHandler = bindApiRouteHandler<WebHandlerRunContext>();
```

Then call:

```ts
createWebRouteHandler(Route, {...})
```

[INFERENCE] Function names are illustrative; the owner-adjacent bound factory is the required pattern.

### Pattern 6: Strengthen arguments instead of weakening returns

When a function cannot honestly work for all values of an input type, either:

- strengthen the argument type to the representation that makes the function total; or
- return a discriminated result that forces callers to handle failure.

Do not accept `unknown` and throw/probe internally if all callers already have stronger types. King's `NonEmpty` example is the canonical source: https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/.

### Pattern 7: Repair root declarations at the pressure source

Use when direct code is semantically correct but the checker rejects it.

Procedure:

1. Trace the declared type backward to the first place precision becomes `unknown`, `any`, `never`, overly conditional, or restated.
2. Repair that owner declaration or generic representation.
3. Revert local guards/casts/helpers that were only compensating for the bad declaration.
4. Preserve negative type tests that prove the bad shape remains illegal.

### Pattern 8: Producer-blessing only at owner construction boundary

Use sparingly when TypeScript cannot express a construction proof but the owner module just built the value.

Allowed shape:

```ts
const ctxResult = {
  // all fields constructed from owner-owned inputs
};
return ctxResult as THandlerContext;
```

Forbidden shapes:

```ts
return value as unknown as T;
return value as any;
return value as never;
return undefined as TRun;
```

Resolution: this is not a loophole; it is a local proof annotation for the producer. Consumers never producer-bless values they received.
