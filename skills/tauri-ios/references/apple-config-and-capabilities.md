# Apple config, entitlements, and the capability checker

Everything here was established on the watchOS baseline
(Xcode 26.1.1 · iOS 26.1 / watchOS 26.1 simulators · observed 2026-08-07/09)
and is enforced by a checked-in script. Read this before editing anything under
`src-tauri/apple/` or debugging "capability declared but not working".

## Who writes which file (and why generated files are not sources of intent)

| Writer | Runs at | Writes | Can it delete? |
| --- | --- | --- | --- |
| XcodeGen (from `project.yml` `entitlements.properties` / `info.properties`) | generation | `gen/apple/**` incl. `app_iOS/{Info.plist,app_iOS.entitlements}` | replaces wholesale |
| Tauri plugin `build.rs` via `tauri_plugin::mobile::update_entitlements` / `update_info_plist` | **every cargo build, after generation** | the SAME generated files | **yes, conditionally** |
| Hand edits to `gen/apple/**` | never legitimate | — | reverted by the next generation |

The second writer is the trap. `tauri-plugin-deep-link-2.4.5/build.rs:107-135`
removes `com.apple.developer.associated-domains` when it computes zero app-link
domains, and **deletes `CFBundleURLTypes` entirely** when it computes zero
non-app-link domains — observed live deleting an app's custom
URL scheme that `project.base.yml` had just declared and XcodeGen had just
written. The build byproduct then sits in `git status` looking like a change
someone made on purpose.

Two rules fall out:

1. **`gen/apple/{Info.plist, *.entitlements}` are output, never intent.**
   Deriving expectations (or checker baselines) from them silently encodes
   whatever the last `build.rs` run deleted. Intent lives in the owned template
   (`project.base.yml` on a Voltra consumer) and in the checker's hardcoded
   expected sets.
2. **After any cargo/tauri build, audit `git status` on `gen/apple` and revert
   only the build byproducts you identified as unintended**:
   inspect with `git status --short -- src-tauri/gen/apple/`, then restore
   individual paths with `git restore --patch -- src-tauri/gen/apple/<path>`.
   Committing a build byproduct that deletes a declared capability is how the
   URL scheme above would have shipped dead.

## The checker: `check:apple-capabilities`

An app's `check:apple-capabilities` script (a checker the app owns, as
recommended here) is the canonical drift detector. Run it
after touching anything Apple-config. It asserts **built output**, never YAML:

- Watch target: builds it standalone, decodes the signed product's entitlements
  DER and the built `Info.plist` against a hardcoded expected set.
- `app_iOS`: locates an existing built product (never builds one — that needs
  the Tauri RPC host), asserts its `Info.plist` (including
  `CFBundleURLTypes` schemes) always, and its entitlements when the build is
  genuinely signed; unsigned builds are reported **loudly as NOT VERIFIED**,
  never silently passed.
- Packaging: Tier 1 structurally parses the generated pbxproj for the
  `Embed Watch Content` phase (resolved to the watch target's own
  `productReference`, owned by `app_iOS`'s `buildPhases`); Tier 2 asserts the
  built `<App>.app` actually contains `Watch/<companion>.app`.

Discipline that has already paid for itself twice: when you add an assertion,
**prove it fails on the regression it exists to catch** (remove the key in a
scratch copy of built output and watch it go red). A checker only ever seen
green is decoration — this exact script shipped a `\b`-regex prefix collision
that returned green with the primary HealthKit key stripped, caught only by a
red-proof demand at review.

## DER vs XML entitlements — the high-value gotcha

On this toolchain (Xcode 26.1.1), `codesign -d --entitlements -` prints an
**empty `<dict/>` regardless of what is actually signed into the binary**.
Verified across many clean builds and independently reproduced by three
reviewers. The truthful source is the linker-embedded `__TEXT,__ents_der`
section — which is also what `SecTaskCopyValueForEntitlement` and the simulator
HealthKit daemon actually consult:

```bash
otool -arch arm64 -s __TEXT __ents_der <binary>   # hex dump of the DER
# reassemble the hex, then:
openssl asn1parse -inform DER -in ents.der
```

Two sub-traps inside that:

- **`otool -s` output format differs per architecture slice**: x86_64 slices
  print one byte per token; arm64 slices print 4-byte little-endian words —
  naive concatenation of an arm64 dump yields garbage DER that
  `asn1parse` rejects at offset 0. Un-reverse each 8-hex-char token first. The
  checker's `parseEntitlementEntries` does this; if you hand-roll, expect this.
- **Fat binaries**: `otool` without `-arch` silently picks a default slice
  (empirically x86_64 here). A watch app built with `SYMROOT`/`OBJROOT` and no
  `-destination` builds fat; always pass `-arch`.

Related: `CODE_SIGNING_ALLOWED=NO` builds never run the signing step, so **no
entitlements DER is linked at all** — every entitlement-dependent runtime call
fails (`Missing com.apple.developer.healthkit entitlement`) even though the
declaration is correct. Simulator default ad-hoc signing (just omit the flag,
or `-allowProvisioningUpdates`) embeds them fine. A capability check against an
unsigned build must report *unverified*, not red.

## Never run bare `xcodegen generate`

Regenerate only through the app's documented pipeline (the Voltra sync wrapper
on a consumer; `tauri ios init` on a plain app). A bare `xcodegen generate`
against `gen/apple` was measured (tauri-plugin-example-app testbed, 2026-08-09)
to silently discard: `StoreKit.framework` (build phase + file ref), the product
name, the `aps-environment` entitlement, every `NS*UsageDescription`,
`CFBundleURLTypes`, and version strings. Same failure shape as the build.rs
deletions — drift you will not notice until runtime.

Also: remove `src-tauri/gen/apple/Externals/` (or run the package `clean`)
**before** any regeneration. It is machine-local Rust build output that
XcodeGen scans into nondeterministic `TEMP_<uuid>` PBXGroups in the tracked
pbxproj — and `check:voltra-ios-regen` structurally cannot catch this, because
it moves `gen/apple` aside and therefore always regenerates from a tree with no
`Externals` present.
