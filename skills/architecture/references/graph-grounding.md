# Reference queries and maintained design docs

## Query when the claim needs it

Use compiler-resolved reference/dependency evidence when a claim depends on who calls a symbol, what implements it, or which owner is imported. LSP references/definitions are useful for focused symbols; the graph CLI (tsrs checker and language service) answers package-program questions. Do not require a Grounding section for every plan or re-run unchanged queries merely because review began.

```sh
bun run graph:dump <package-dir> --callers-of <name>
bun run graph:dump <package-dir> --callees-of <name>
bun run graph:dump <package-dir> --declares <name>
bun run graph:dump <package-dir> --implements <name>
```

The package argument is required. A query covers one program, not every consumer in the repository. Callers/callees results include every reference kind, not only invocations (imports, type references, property access); read the reported syntax kind. Module-scope references report `(module scope)` with their line. Same-named declarations are queried together, so disambiguate before making an exhaustive claim. implements queries concern implements/extends heritage. Source: `scripts/graph-dump.ts`.

On toolchain changes, use the script's known-answer smoke before assuming old semantics.

A graph describes current code relationships, not whether they are architecturally appropriate, and not whether runtime behavior works. Reuse evidence until its relevant source/config inputs change.

## Documentation lifecycle

Keep running task notes, evolving designs, experiments and evidence in local://. At review or PR preparation, consider promoting the settled description when the user agrees that the system merits maintained documentation. Do not automatically create a design doc for every task.

An existing design doc describes the current system: ownership, interfaces, behavior, consequential decisions and invariants. Update it when those facts change rather than append a history of implementation phases. READMEs explain package ownership/usage; runbooks own commands/recovery. Task journals and review verdicts are not durable design obligations.

## @evidence links

Use meaningful links to help keep a maintained design doc and its implementation synchronized. They support maintenance; they do not prove runtime behavior, guarantee all prose is true, or justify fake tags/exclusions to silence warnings.

No checker currently enforces `@evidence` tags.

- Tags are unchecked prose. Do not imply they have compiler-backed coverage.
- A tag's reason must explain a real relationship. Exclusions must reflect genuinely non-obligational content, not a shortcut around an unmet claim.
- Stable meaningful headings help maintain links; changing a heading can invalidate citations and warrants attention.
- New maintained systems and any checked enforcement require the user's decision that the documentation is important. Don't create a new enforcement framework on your own.

Keep task evidence in workspace artifacts, not source @evidence tags. When a real documented invariant changes, update the description and the meaningful implementation linkage together, then exercise the behavior separately.
