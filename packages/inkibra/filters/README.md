# @inkibra/filters

Canonical filter expression vocabulary shared by every Recordless filter consumer: operator
constants, per-value-type filter unions, in-memory `matchesFilter`/`matchesFilters` evaluation, and
the `parseFilter`/`serializeFilter`/`toURLSearchParams`/`fromURLSearchParams` URL DSL. Dependency-free
so it can be evaluated identically on the client, the client cache matcher, and (transitively,
through the same operator vocabulary) the SQL driver.

## Install

```bash
bun add @inkibra/filters
```

## Missing and null values

`{ operator: Operators.IS_NULL }` matches an absent field or an explicit `null`.
It does not match `false`, `0`, or an empty string. Its URL DSL spelling is
`isNull:` with no operand; the bare string `isNull` remains an equality value.
Other scalar predicates exclude absent/null values, including negative predicates.

## License

SEE LICENSE
