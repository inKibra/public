# Type connectedness

Ownership reference of the `type-system` skill (absorbed from the former
`type-connectedness` skill). Keep every non-local type connected to the
contract that owns its meaning.

A type is **connected** when a change to its canonical source either updates it automatically or produces a compile-time failure at an explicit mapping boundary. Structural assignability alone is not connectedness: two independently declared shapes can compile today and drift tomorrow.

## Contract

- Find the canonical owner before declaring a new type.
- Import or derive from that owner whenever the new type represents the same concept or a mechanical projection of it.
- Preserve source identity for fields, parameters, returns, events, schemas, brands, and SDK contracts.
- Use an explicit mapper plus validation when a boundary intentionally decouples its wire/storage model.
- Never copy an external package's request, response, event, session, options, or module interface merely to make a dynamic import or adapter compile.
- Treat detector output as triage. A similar shape is evidence to investigate, not proof that two domain concepts should be merged.

## Trigger boundary

Apply this reference when work touches:

- exported `type`, `interface`, class-instance contract, or namespace type;
- API/route request, response, query, path, or entity Creation/Modification type;
- schema input/output or generated contract source type;
- adapter, provider, external SDK, dynamic-import, or callback contract;
- construct deps/config/binding/effect types;
- cross-stage AI flow context/output/tool types;
- React props, Storybook fixtures, or test fixtures that mirror domain/API/entity data;
- repeated object shapes within a package or across workspace packages.

Do not force a connectedness pass for a purely local helper **type
declaration** with no source counterpart, visual-only component props,
CSS/style objects, or local state that does not mirror a boundary contract.
Local **function signatures** are not exempt: a local helper that transports
an owned domain concept follows the signature-precision rule in the
constitution (`SKILL.md`) — connection follows the value through the complete
call chain, not merely across package or API boundaries.

## Implementation workflow

### 1. Locate the owner

Before writing a declaration:

1. Search for the concept, field names, producer, and consumer.
2. Use LSP definition/references for existing symbols; do not infer ownership from a similar name.
3. Check package exports, entity namespaces, route namespaces, schema source types, generated clients, and the dependency's own `.d.ts` exports.
4. Identify the system that can authoritatively change the data: domain/entity package, API contract, schema, producer function, storage record, or external SDK.

If no owner exists, create one only at the narrowest package/domain boundary that actually owns the concept. Do not create a generic shared type merely because two small shapes happen to match.

Schema transform files are not contract owners. A `*.schemas.ts` file should
compile validators from imported owner types, not declare domain types,
projections, parsers, normalizers, or runtime helpers. Put those beside the
canonical owner and keep the schema file transform-only.


### 2. Choose the strongest connection

Prefer these options, in order:

| Need | Connected form |
| --- | --- |
| Same contract under another local name | `type Local = Canonical` or import `Canonical` directly |
| One field's exact type | `Canonical['field']` |
| Nested field | `Canonical['parent']['field']` |
| Entity lifecycle shape | `Entity.Creation`, `Entity.Modification`, `Entity.Id`, or existing namespace member |
| Subset | `Pick<Canonical, 'a' | 'b'>` |
| Superset | `Canonical & { extra: Extra }` or an interface extending the canonical object type |
| Remove fields | `Omit<Canonical, 'internal'>` |
| Optional/required lifecycle variant | `Partial`, `Required`, or a narrow mapped helper over the canonical type |
| Function input/output | `Parameters<typeof fn>[N]`, `ReturnType<typeof fn>`, `Awaited<ReturnType<typeof fn>>` |
| Dynamically loaded SDK | top-level `import type` for SDK exports; keep only the runtime value import dynamic |
| Component contract | `ComponentProps<typeof Component>` or exported component props |
| Schema-owned contract | generated/inferred source type; compile the validator from that type |
| Stable external boundary | explicit local DTO plus SDK-to-domain mapper, validation, and contract test |

Use a project helper or namespace type when one already exists. Do not replace a well-named source abstraction with clever nested utility types solely to avoid an import.

### 3. Preserve intentional boundaries explicitly

A copied shape is not an anti-corruption layer. An intentional local DTO must have:

- a distinct domain purpose and owner;
- an explicit conversion function at the boundary;
- validation of untrusted external/wire input where applicable;
- `satisfies` or focused contract tests against the provider/generated contract when compile-time connection is possible;
- a comment or `@type-connectedness intentional-boundary` annotation stating why direct reuse is wrong;
- no broad cast or whole-object spread that hides unmapped provider fields.

Prefer field-by-field mapping. It makes provider additions, removals, and semantic changes visible.

### 4. Handle external SDKs and dynamic imports

The dependency owns its public input, output, callback, event, and module shapes.

```typescript
// Good: this type-only import emits no runtime import.
import type { createAgentSession } from '@oh-my-pi/pi-coding-agent';

type CreateSession = typeof createAgentSession;
type CreateSessionOptions = Parameters<CreateSession>[0];
type Session = Awaited<ReturnType<CreateSession>>;
```

The type-only import above supplies compile-time types. Load the runtime value separately when startup or bundle boundaries require a dynamic import:

```typescript
async function startSession(options: CreateSessionOptions): Promise<Session> {
  const { createAgentSession } = await import('@oh-my-pi/pi-coding-agent');
  return createAgentSession(options);
}
```

Prefer direct exported SDK types when available. If the package exports only a function, derive from the function. If the SDK exposes no stable type, isolate the minimum unknown value at one adapter boundary, validate it, and map it into an Inkibra-owned domain type. Never reproduce the dependency's whole module as a local index-signature facade.

### 5. Check repeated shapes

When repeated shapes warrant investigation, run the included advisory scanner over the relevant package or directories:

```bash
bun skills/type-system/scripts/audit.ts packages/inkibra/<package>
```

Useful options:

```bash
bun skills/type-system/scripts/audit.ts <paths...> --threshold 0.82 --min-members 3
bun skills/type-system/scripts/audit.ts <paths...> --json
bun skills/type-system/scripts/audit.ts <paths...> --include-tests
```

`--threshold` applies to non-subset member-overlap candidates. Exact shapes and proper signature subsets are reported independently of that threshold.

The scanner reports:

- exact object/interface signatures after member-order normalization;
- member-overlap candidates scored by member-name and member-signature Jaccard similarity;
- proper member-signature subset/projection candidates;
- SDK-named declarations in files that import related external packages (advisory candidates only);
- suppressions marked with the canonical `@type-connectedness intentional-boundary` annotation;
- suppressed same-file discriminated-union siblings, counted in `summary.unionSiblingsSuppressed`: pairs named together — directly, as property payloads of inline literal arms, or through nested same-file union aliases — in one union type alias are designed variants, not shadows;
- `.d.ts`, `*.generated.*`, `*.gen.*`, build/vendor directories, and—unless requested—test/fixture paths are excluded.

To bound pair expansion, the scanner skips a member-name bucket shared by more than 200 declarations. A type composed only of such ubiquitous names can be missed; manual ownership review remains required.

It exits successfully because findings require semantic review. Confirm each candidate through symbol ownership, definitions, imports, and callsites before changing code.

When `similarity-ts` is installed, its experimental type mode is a useful independent AST signal:

```bash
similarity-ts <path> --no-functions --experimental-types --cross-file --print
```

See [tooling](tooling.md) for capabilities and limitations.

### 6. Cut over every caller

When consolidation is correct:

1. Export the canonical type if it is not already public.
2. Replace every shadow declaration and manual field type.
3. Update imports and all direct callers; use LSP references for exported symbols.
4. Delete obsolete declarations, casts, aliases that only preserve the old path, and duplicate schema types.
5. Prepare/check the existing Typia cache when source contracts change; preload/build consumers use that output. Do not generate or commit sibling schema artifacts.
6. Run the package typecheck and focused behavioral/contract tests.

Do not leave a compatibility alias unless the public API explicitly requires one. Internal code should clean-cut to the canonical owner.

## High-confidence smells

- Same exported type name and shape appears twice in one package.
- Two types share at least three domain-specific fields and differ only in order or comments.
- A local `*Options`, `*Event`, `*Session`, `*Response`, `*Request`, `*Sdk`, `*Module`, `*Client`, `*Config`, `*Payload`, or `*Result` type sits in a file that imports the package it appears to model.
- A type repeats a producer function's parameter or return shape.
- Route body/response types repeat entity fields instead of using entity namespace types.
- A schema file declares a fresh object type instead of importing the type it validates.
- Optional-to-required or branded-to-string drift is manually repeated across lifecycle stages.
- A function signature widens an owner's branded/tagged type to its primitive representation (see the constitution's signature-precision rule).
- Component props or story fixtures reconstruct a domain entity instead of using a source type/builder.
- A fixture recreates a domain instance despite an available sourced fixture or owner builder, or casts a literal with `as EntityType`. See skill://testing for fixture fidelity; do not build a new capture system just to satisfy a ceremony.
- A derived type re-declares an owner's required field as optional merely to enable a defaults layer. An intentional patch or unfinished form is a different state, not a replacement for the entity. See [absence and defaults](absence-and-defaults.md).
- A parallel `*Env`/`*Input`/`*Raw` type is a blanket `Partial<Omit<Config, …>>` of a type it mirrors — an all-optional twin exists only to make a merge/defaults layer necessary.

## False-positive controls

Do not consolidate solely because:

- two bounded contexts independently use `{ id, name }`;
- request and response DTOs intentionally have the same current fields;
- a wire/storage projection deliberately converts branded IDs or dates to strings;
- discriminated-union variants share envelope fields;
- generated files mirror a schema source;
- unique-symbol brands or private/protected members encode intentional nominal separation;
- a public compatibility layer must remain stable across provider versions.

For these cases, keep the boundary explicit and connect it through a mapper, source-derived field types, validation, or contract tests.

## Completion checklist

- [ ] Canonical owner identified for every new boundary-facing type.
- [ ] Existing imported/namespace/generated/SDK type reused where semantically identical.
- [ ] Mechanical variants use indexed access or utility types rather than copied fields.
- [ ] Dynamically loaded SDK shapes use top-level `import type`, `Parameters`, `ReturnType`, and `Awaited`; only the runtime value import remains dynamic.
- [ ] Intentional DTO boundaries have explicit mapping and validation.
- [ ] No broad cast, index signature, or object spread hides type drift.
- [ ] Any advisory scanner candidates used as evidence were confirmed against actual owners.
- [ ] Function signatures preserve owner semantic types through the whole call chain.
- [ ] Exported-symbol references and callers migrated.
- [ ] Relevant typecheck, prepared-schema and behavioral checks pass.
