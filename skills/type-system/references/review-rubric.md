# Focused type review

Use these questions when reviewing a changed type boundary or diagnosing a suspected loss of information. Main can apply them directly; no specialist, scorecard or review gate is required. If the request is review-only, report findings without editing.

## Inspect the actual boundary

Start with changed declarations and direct callers. Use LSP references/definitions for existing symbols, then inspect the canonical owner, package exports and relevant SDK declarations. Compilation proves assignability, not common ownership.

Ask:

1. What system owns this concept? Is the new shape the same concept or only structurally similar?
2. Does it import/derive from that owner, or does an intentional different representation have an explicit mapper?
3. Are branded IDs, tagged fields, discriminants, literal keys and callback correlations preserved through both local and exported signatures?
4. Does absence retain its meaning, or has a fallback/blanket Partial invented a fact?
5. Does a real external boundary execute its generated validator and use the validated data?
6. Are expected errors carried as the owner's typed results rather than thrown, swallowed or converted into false success?
7. Does an assertion/predicate prove its claim? Are generics constructible without caller-controlled casts or widened unknown parameters?
8. Have affected callers and meaningful type/regression tests moved to the intended contract?

A type error does not automatically mean the declaration is wrong. Establish intended behavior and fix the caller, owner signature or representation responsible for the mismatch.

## Supporting tools

For suspected duplicates, use the existing report-only scanner on the smallest relevant scope:

```sh
bun skills/type-system/scripts/audit.ts <paths...> --json
```

[Connectedness](connectedness.md) and [tooling](tooling.md) explain its options and blind spots. A similarity result is a candidate, not a reason to merge independent domains or add a shared package. Do not install another analyzer or build a checker as a prerequisite to an ordinary review.

## Findings that matter

Report a concrete source owner, disconnected/weakened declaration, plausible failure and precise repair. Examples include copied SDK options, schema-shadow DTOs, an entity ID widened to string, an optional-bag state allowing contradictory payloads, a generic result unconnected to its input, or a default hiding missing required data.

Intentional wire/view/form/storage projections are legitimate when their purpose and mapping are clear. Similar `{ id, name }` fields across distinct domains, generated declarations and related union variants are not automatically duplicates. Do not demand wrappers, private classes, brands or tests solely to improve a numerical type-design score.

Keep findings concise and evidence-backed. Reuse still-valid inspection/check results. No mandatory output template, per-type rating or full-workspace audit.
