# Absence and defaults

A value that was never supplied is not the same fact as a value that was
supplied. Code that replaces the first with the second destroys information at
the boundary, and no consumer downstream can recover it.

**Preserve meaningful absence. A default is valid only when it expresses a real
domain rule, not when it invents a required fact to satisfy a type.**

```ts
// WRONG - the boundary decides, and "nobody configured this" is unrecoverable
return { responseEvalMode: partial.responseEvalMode ?? 'off' };

// RIGHT - absence survives; the consumer that knows what it means resolves it
const mode = options.responseEvalMode ?? 'off';
```

Both lines contain `?? 'off'`. The difference is *where*: the first runs once at
load and overwrites the fact; the second runs at the point of use, where the
meaning of "off" is actually known, and leaves the field `undefined` for every
other reader.

## Why this is a type-system rule, not a style preference

A fabricated default produces a misleading contract: callers can no longer
distinguish a supplied fact from a placeholder. A documented domain default
is different; its owner deliberately defines what omission means. Keep the
original absence when other consumers need that distinction.

It also converts a **configuration error into a runtime mystery**. `apiKey: ''`
boots cleanly and fails later as a 401 from a third party. `host: 'localhost'`
boots cleanly and quietly dials the wrong machine. Both had the information
"this was not configured" and threw it away.

## Three kinds of field

Sort every field before giving it a default:

1. **Required — nothing can stand in.** Credentials, provider identities,
   service addresses, model/voice selection. Absent is a hard failure at the
   boundary, naming the missing path. Never a placeholder, never `''`.
2. **Optional and meaningful — absence says something specific.** Feature
   toggles, optional subsystems, optional overrides. Keep `?:`, let `undefined`
   propagate, resolve at the point of use, and document what absence means in
   the field's doc comment.
3. **Genuinely defaultable — a bound nobody needs to know was chosen.** Rarer
   than it looks. Retry counts, buffer sizes, and safety caps qualify. Anything
   naming an external system, an identity, or a cost does not.

If you cannot say which of the three a field is, it is not (3).

## The type-level form: widening an owner

Re-declaring an owner's required field as optional is this bug expressed in the
type system, and it is what *creates* the obligation to fabricate downstream:

```ts
// Owner
type ProviderConfig = { provider: 'external'; model: string & tags.MinLength<1>; voice: string & tags.MinLength<1> };

// WRONG - grants permission to omit, forcing invention at every consumer
type AppProviderConfig = Pick<ProviderConfig, 'provider'> &
  Partial<Pick<ProviderConfig, 'model' | 'voice'>>;
```

Correct the boundary contract instead of fabricating values downstream. See
[connectedness](connectedness.md). A real partial update or unfinished form
is an intentional separate state, not a weakened required configuration.

The same applies to whole-shape laundering: a parallel `FooConfigEnv` type that
is `Partial<Omit<FooConfig, ...>>` exists *only* to make a merge layer
necessary. One type, carrying each field's real optionality, removes the merge
layer entirely. Where a specific field genuinely differs at the boundary,
express exactly that and say why:

```ts
/** The parsed payload. Same optionality as the resolved config, except
 *  `database`, which may instead arrive via DATABASE_URL. */
type ConfigInput = Omit<Config, 'database'> & { database?: DatabaseConfig };
```

## Normalizing is not defaulting

Trimming a string, prefixing a suffix with a dot, canonicalizing a model name —
all fine. They transform values that are **present** and leave `undefined`
alone. The test is whether the function can invent a value where there was
none.

## Review signals

- A function named `buildDefaults`, `withDefaults`, `mergeWithDefaults`, or
  `seedConfig` that returns a **complete** object.
- `?? ''`, `?? 0`, `?? 'localhost'`, or any `??` whose right side names an
  external system, credential, or identity.
- `Partial<>` wrapping a `Pick<>` of another module's type.
- Two types for the same concept, one "raw"/"env"/"input" and all-optional.
- A test pins an invented fallback without a product contract. Do not retain
  such an assertion just to get green; test the intended observable behavior.
  A meaningful default is not automatically a bug merely because it is tested.

## Worked example

An app's `config.ts` had `buildDefaults()` and `mergeWithDefaults()` supplying
`apiKey: ''`, a `localhost` cache address, and an invented provider model and
voice. Deleting both, collapsing the parallel `AppConfigEnv` into one type, and
letting `responseEvalMode` stay `undefined` required **zero consumer changes**:
the one reader already did `?? 'off'` at the point of use. The materialized
default had been pure loss the whole time.
