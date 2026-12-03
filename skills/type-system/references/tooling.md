# Type connectedness tooling spike

Research date: 2026-07-10.

## Conclusion

No mature off-the-shelf tool covers the full problem: repeated TypeScript object/interface shapes, semantic alias/utility ancestry, canonical package ownership, and external SDK shadow interfaces.

Use the included scanner when it helps a concrete ownership question. Existing
optional tools below are research references, not installation requirements.
Confirm candidates through symbols, imports, callsites and domain meaning.
Do not build a new semantic analyzer as a prerequisite to ordinary work.

## Confirmed tools

### similarity-ts

- Source: https://github.com/mizchi/similarity
- Article: https://zenn.dev/mizchi/articles/introduce-ts-similarity?locale=en
- Package: https://crates.io/crates/similarity-ts
- Status observed: repository describes TypeScript/JavaScript support as production-ready; type comparison remains an experimental mode.
- Relevant command:

  ```bash
  similarity-ts <path> --no-functions --experimental-types --cross-file --print
  ```

- Model: oxc AST extraction plus Tree Structure Edit Distance and size penalties.
- Good at: renamed/reordered or near-duplicate interface/type syntax.
- Does not prove: TypeScript assignability, alias ancestry, mapped/conditional type equivalence, canonical package ownership, or whether similar domain types should merge.


### TypeHunt

- Source: https://github.com/CihanBir7/typehunt
- Package: https://www.npmjs.com/package/typehunt
- Status observed: new, low-adoption project (repository release line 0.1.x at research time).
- Model: TypeScript parser plus source normalization. It strips comments/whitespace, substitutes declaration names, and normalizes interface/type syntax.
- Good at: exact repeated declaration text/shape with different names.
- Limitations: member order and semantically equivalent aliases/utilities can differ; no type-checker ownership or SDK provenance; intentional DTOs create false positives.
- Verified CLI in 0.1.2: `typehunt --tsconfig <package>/tsconfig.json --json`.

### jscpd

- Source: https://github.com/kucherenko/jscpd
- Docs: https://jscpd.dev/
- Status observed: mature, widely used, active v5 Rust engine with AI/SARIF/JSON reporters.
- Model: Rabin-Karp token clone detection.
- Good at: copied blocks, including large copied type literals.
- Limitations: not a type analyzer; small/reordered/renamed or source-derived shapes are missed.

### Fallow duplication analysis

- Source: https://github.com/fallow-rs/fallow
- Docs: https://docs.fallow.tools/analysis/duplication
- Model: token/clone analysis with strict through semantic-normalization modes.
- Good at: broad TypeScript/JavaScript clone hygiene and changed-since/baseline workflows.
- Limitations: its semantic mode is clone normalization, not TypeScript type identity or ownership.

### Slopo

- Source: https://github.com/rafal-qa/slopo
- Discussion: https://news.ycombinator.com/item?id=48762038
- Status observed: recent embedding-oriented code similarity project, posted 2026-07-02.
- Model: embeddings, nearest-neighbor pairs, and source-grounded clusters.
- Good at: fuzzy implementation similarity and agent-assisted triage.
- Limitations: function/method units rather than TypeScript type declarations; similarity is intentionally human-reviewed and can be noisy.


### ts-dedupe

- Source: https://github.com/Roaders/ts-dedupe
- Package: https://www.npmjs.com/package/ts-dedupe
- Model: ts-morph-based duplicate type/interface consolidation and import organization.
- Good at: prior art for moving exact duplicate declarations to a common owner.
- Limitations: small/stale-looking project; editing tool rather than conservative reviewer; no verified fuzzy semantic or SDK-boundary model.

### ast-grep and Semgrep

- ast-grep rule docs: https://ast-grep.github.io/guide/rule-config.html
- ast-grep comparison: https://ast-grep.github.io/advanced/tool-comparison.html
- Semgrep typed metavariables: https://semgrep.dev/docs/writing-rules/pattern-syntax#typed-metavariables

ast-grep is useful for fast syntactic prefilters:

- local `*Sdk`, `*Options`, `*Response`, or `*Event` declarations near external imports;
- copied dynamic-import module facades;
- broad index signatures or whole-object casts/spreads at provider calls;
- inline object type arguments repeated in schema factories.

It cannot aggregate and compare arbitrary declarations across files or resolve TypeScript semantic identity. Official comparison docs explicitly distinguish its syntactic AST matching from type/control/data-flow analysis. Use it to find smells, not to decide equivalence.

Semgrep offers shallow typed metavariables for some TypeScript patterns, but it is also not a ready-made cross-file type-shape clustering solution.

### TypeScript compiler API and ts-morph

- Compiler API: https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API
- Type compatibility: https://www.typescriptlang.org/docs/handbook/type-compatibility.html
- ts-morph types: https://ts-morph.com/details/types
- ts-morph interfaces: https://ts-morph.com/details/interfaces

Compiler APIs can resolve aliases, declarations and generic relationships that
a syntax-only scanner cannot. Use existing symbol-aware tools for the current
question; this reference does not commission a new detector.

TypeScript is structurally typed. `A` assignable to `B` does not imply they represent the same domain concept; assignability must be supporting evidence only.

## Included scanner design

`scripts/audit.ts` deliberately stays conservative and dependency-light:

- parses named interfaces and object-literal type aliases;
- normalizes member order, whitespace, optionality, readonly, property/method/call/index signatures;
- groups exact member signatures;
- narrows non-exact comparisons through a shared-member inverted index instead of comparing every declaration pair;
- scores member-name and exact member-signature overlap and reports both name and signature differences;
- reports proper signature subset/projection candidates independently of the fuzzy threshold;
- suppresses direct alias/extends/utility references and the canonical `@type-connectedness intentional-boundary` annotation;
- suppresses same-file discriminated-union siblings (direct arms, property payloads of inline literal arms, and members reached through nested same-file union aliases) and reports the count as `summary.unionSiblingsSuppressed`; unions assembled in another file or through re-exports are not resolved;
- flags SDK-named declarations in files with related bare-package imports as advisory candidates;
- excludes `.d.ts`, `*.generated.*`, `*.gen.*`, build/vendor directories, and test/fixture paths by default;
- caps each shared-member bucket at 200 declarations; shapes composed only of ubiquitous member names can therefore be missed;
- never fails CI or applies edits.

It is not a full TypeChecker analyzer. It cannot resolve path aliases, generic instantiations, conditional/mapped types, declaration merging, external SDK member sets, or domain intent. Review output must say this.

## Repository examples that motivated the rule

Research found several high-signal patterns in the current workspace:

- policy and view types repeated across the live and lab layers of one agent runtime.
- steer/compact/undo input, effect, and harness command types manually repeat the same lifecycle fields with optional-to-required IDs.
- `TypedObjectBase` and `ITypedCouchbaseObject` repeat persistence metadata in `dal-connection`.
- `ClientBuildPlugins` is declared twice in `build-pack`.
- `LoadEnvOptions` is owned by `@inkibra/environment` but repeated in the CLI launcher.
- `OhMyPi*` SDK/session/module types locally shadow the dynamically imported coding-agent package.
- repeated React flow/config/item prop families differ only by their block type and are candidates for a source-connected generic.

These are candidate examples, not automatically approved refactors. Dependency direction and domain ownership still require review.

## False-positive policy

Never gate or auto-fix from shape similarity alone. Common intentional cases:

- independent bounded contexts;
- wire/storage/view projections;
- stable anti-corruption layers around volatile providers;
- discriminated-union variants;
- generated declarations;
- branded/nominal types;
- request/response DTOs that happen to match today;
- tiny shapes such as `{ id: string }`.

A high-confidence finding requires a canonical owner, shared semantics, no existing derivation edge, and a concrete silent-drift failure mode.
