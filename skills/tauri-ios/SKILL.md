---
name: tauri-ios
description: Build, run, and debug this repo's Tauri iOS apps and plugins — simulator and device builds, the generated Xcode project under gen/apple, Swift plugin bridges, and driving the running app with Agent Device. Use when a Tauri iOS app will not build or launch, when adding or changing a tauri-plugin-* package, when working with UIKit/PhotoKit/AVFoundation from a plugin, or when planning simulator versus hardware verification.
---

# Tauri on iOS

Everything here was observed directly in this repo. Each claim carries the
versions it was observed under, because these are empirical platform facts, not
documented contracts — they will drift.

ToneTempo, the app many observations below were made on, has since moved to
Native Shell (`recordless.tonetempo-app`, no Tauri); its Tauri files are in git
history. DJMC (`recordless.djmc-app`) is the Tauri app in the tree.

**Baseline:** Xcode 17B100 · iOS 26.1 simulator · Tauri CLI 2.11.4 · Bun 1.3.14
· observed 2026-08-06/07. Sections stamped *watchOS baseline* were established on Xcode 26.1.1 · paired iOS 26.1 / watchOS 26.1
simulators · 2026-08-07/09.

For device interaction, read the [Agent Device workflow](references/agent-device.md),
which keeps the CLI up to date and routes to its version-matched help. This guide owns the
Tauri-specific iOS workflow, not unverified cross-platform equivalence.

## Running an app on the simulator

**Default: let the Tauri CLI own the dev server and let Xcode own the build.**

```bash
cd packages/inkibra/<app>
bun run tauri ios dev "iPhone 16e" --open
```

That starts the frontend build, the dev server, and the `xcode-script` RPC, then
opens Xcode. Press Run. Xcode resolves the SDK **per target**, which is the
behaviour you want and the reason this is the default rather than a fallback.

**Know what a dev build IS before you keep one around** *(watchOS baseline)*: `ios dev`
compiles the Rust with the `dev` cfg, and on mobile that makes the webview
proxy **every** asset request — including the root document — to the dev
server (`PROXY_DEV_SERVER = cfg!(all(dev, mobile))`, tauri-2.9.3). The binary
is inseparable from its live dev server: install it and launch it later, or
run with `--no-dev-server`, and it dies before any JS executes, with the
misleading canned error `did you grant local network permissions?` (that is
Tauri's hint text for ANY reqwest builder error; there is no such simctl
service to grant). For a standalone/installable build, host the RPC with the
BUILD variant instead — `env -u CI bunx tauri ios build --open --no-sign` —
and drive `xcodebuild` yourself by destination. `env -u CI` matters: the CLI
treats a present-but-empty `CI` as a flag value and clap rejects it.

The hermetic complement, proven independently in earlier preview-verification
work: `tauri ios build --debug --target aarch64-sim` produces a simulator app
with the frontend **embedded** — no dev-server liveness variable at all. When
you need to prove "the installed binary contains and runs THIS code" (asset
set, new error strings), that is the build to install; verify by grepping the
binary/bundle, then exercise it. Anything observed through an `ios dev` install
is a claim about the dev server, not the app.

**Go through `bun run tauri`, not `bunx tauri` or `node_modules/.bin/tauri`.**
A package may wrap the CLI, and bypassing the wrapper produces a build that
looks fine and is stale. A Voltra consumer app routes its `tauri` script
through `tauri-plugin-voltra/generator/tauri-with-voltra-sync.ts`, which runs
`sync:voltra-apple` before `ios init | dev | build` — regenerating the Apple
sources from `VoltraConsumerConfig.json` and `project.base.yml`. Skip it and you
launch against whatever was generated last time, or fail outright after a
`clean`. The wrapper deliberately does *not* sync for `ios xcode-script`, so the
Xcode prebuild phase stays fast.

**When `bun run` itself fails with `EBADF: /bin/bash: Bad file descriptor
(posix_spawn())`** — an intermittent agent/PTY-environment spawn failure, not
your mistake — the escape hatch that PRESERVES the wrapper's sync guarantee is
running the wrapper script directly:

```bash
bun packages/inkibra/tauri-plugin-voltra/generator/tauri-with-voltra-sync.ts ios dev ...
```

(For plain apps with no wrapper: `node_modules/.bin/tauri`. Never `bunx tauri`
in a package without `@tauri-apps/cli` — see below.)

Scripted equivalent, with the CLI left running in another process:

```bash
xcodebuild -workspace src-tauri/gen/apple/app.xcodeproj/project.xcworkspace \
  -scheme app_iOS -destination 'platform=iOS Simulator,id=<UDID>' \
  -configuration debug -allowProvisioningUpdates build
xcrun simctl install <UDID> "<DerivedData>/Build/Products/debug-iphonesimulator/<App>.app"
xcrun simctl launch  <UDID> <bundle-id>
```

Do not add `CODE_SIGNING_ALLOWED=NO` to that build if anything downstream
checks entitlements or exercises entitlement-gated APIs: an unsigned build
links **no entitlements DER at all**, so HealthKit/associated-domains/etc.
fail at runtime with "missing entitlement" even though the declaration is
correct, and capability checks read false-red. Default simulator ad-hoc
signing embeds them fine *(watchOS baseline; details in
`references/apple-config-and-capabilities.md`)*.

Verified against an app that embeds a watchOS companion and against
`tauri-plugin-example-app`.

### Letting the CLI drive the build instead

```bash
bun run tauri ios dev "iPhone 16e"
```

This works for a plain app and is quicker to type, but it hands `xcodebuild` a
`-sdk iphonesimulator` flag, which overrides `SDKROOT` for **every target in the
project**. Any app embedding a watchOS companion fails in two stages:

```text
error: The stickers icon set, app icon set, or icon stack named "AppIcon"
       did not have any applicable content.
```

then, once the icon is satisfied:

```text
error: Unable to find module dependency: 'WatchKit'
```

Neither is worth chasing — the watch target is being built against the iOS
simulator SDK, and no amount of asset or import fixing changes that. Use the
default recipe above.

### Watch apps and the simulator do work

To be explicit, because the failure above invites the wrong conclusion: **a
watchOS companion is fully testable on simulators.** The watchOS work
established both of its root causes by direct experiment on a paired
iOS 26.1 / watchOS 26.1 simulator pair, including that the simulator *enforces*
the HealthKit entitlement:

```text
sessionFailed … Code=4 "Missing com.apple.developer.healthkit entitlement."
```

What breaks is only the CLI-driven build path, and only because `-sdk`
flattens the SDK across targets. Build through Xcode, or by destination, and
each target gets its own SDK — iOS for the app, watchOS for the companion.

What the simulator still cannot prove for a watch app: background survival with
the screen off, real sensors, and Bluetooth range. Wrist-down behaviour and
genuine disconnection need hardware.

**For everything watch-specific** — the embed declaration and its loss history,
the standalone `-target … -sdk watchsimulator` fast loop (and why `-scheme`
breaks once the embed exists), install/pairing cascades, the
`simctl uninstall` consent wipe, HealthKit consent mechanics on simulators
(no CLI grant path exists; plan for a human tap), and the full
can/cannot-prove table including `transferUserInfo`'s sim-only delivery
failure — read `references/watch-companion.md` before touching a companion
app *(watchOS baseline)*.

### Running iOS mutates tracked files — run it deliberately

`tauri ios init | dev | build` regenerates parts of `gen/apple`, and on a Voltra
consumer the wrapper regenerates `apple/project.yml` first. Both are tracked, so
a build you ran only to *look* at something can leave the worktree dirty. A
single `bun run tauri ios dev` on a Voltra consumer here rewrote
`apple/project.yml` and modified
`gen/apple/app.xcodeproj/xcshareddata/xcschemes/app_iOS.xcscheme`.

Consequences worth planning around:

- `git status` after an iOS run is **not** a list of your changes. Check it
  before committing, and revert regenerated noise you did not intend.
- If a regenerated `project.yml` is wrong or lost, **recreate it rather than
  hand-editing it back** — rerun the generator (`bun run sync:voltra-apple` on a
  Voltra consumer) so the output matches its declared source.
- Prefer reading the project files to running a build when you only need a fact.
  Most questions here — which settings apply, which target owns what — are
  answerable from `project.yml` and `tauri.conf.json` without launching Xcode.

Also use the package's own CLI binary rather than `bunx tauri` in a package
without `@tauri-apps/cli`: that installs an **unrelated** npm package named
`tauri`, whose install script builds `sharp` and dies with
`fatal error: 'vips/vips8' file not found`.

### The project cannot be built standalone

The `Build Rust Code` phase shells `npm run -- tauri ios xcode-script`, which
calls back to the **running** Tauri CLI over local JSON-RPC. Without the CLI
alive:

```text
failed to read CLI options: Context("failed to build WebSocket client",
  Io(Os { code: 61, kind: ConnectionRefused }))
```

That is why the destination-based recipe above starts the CLI first.

### Simulator destinations that will not resolve

Tauri's generated project ships arch settings that make
`xcodebuild` report `Unable to find a destination matching the provided
destination specifier` and list only placeholders:

| Setting | Effect | Fix |
| --- | --- | --- |
| `EXCLUDED_ARCHS[sdk=iphonesimulator*] = arm64` | leaves only `arm64-sim`, which is not a real destination arch | drop it **in the debug config** |
| missing `SUPPORTED_PLATFORMS` | simulator destinations never enumerate | `SUPPORTED_PLATFORMS = "iphoneos iphonesimulator"` |
| `ARCHS` / `VALID_ARCHS` containing `arm64-sim` | archive dies with `clang: error: version '-sim' in target triple 'arm64-apple-ios13.0-simulator-sim' is invalid` | set both to `arm64` **for debug** (`VALID_ARCHS` is deprecated, but Tauri's generator still emits it — keep the row) |

**Debug and release must differ — do NOT comment the whole arch block out**
(PR #1082 established this by A/B on the testbed, 2026-08-09). Release keeps
Tauri's synthetic `arm64-sim` arch on purpose: a simulator *release* build
resolves `LIBRARY_SEARCH_PATHS[arch=arm64-sim]` →
`Externals/arm64-sim/$(CONFIGURATION)`, which is where the Rust build script
drops `libapp.a`. Deleting those keys as "stale" was tried and measured:
`tauri ios dev` then fails its archive step with `ld: library 'app' not
found`. Debug pins plain `arm64` and must NOT exclude arm64 on the simulator
SDK, or the scheme exposes no buildable simulator destination. The correct
shape is explicit per-config settings under `settings.configs` — a
commented-out block describes *neither* configuration and only looks
neutralized. (An earlier version of this skill said to copy
an app's commented-out block; that was the anti-pattern.)

**Edit the input, not the generated output** — and know which is which, because
the two app shapes here have different regeneration topologies.

A Voltra consumer app: one owned file feeds three
generated ones:

```text
src-tauri/apple/project.base.yml        OWNED
  → sync-apple.ts merges VoltraConsumerConfig.json
    → src-tauri/apple/project.yml       generated
      → (tauri.conf.json bundle.iOS.template points here)
        → src-tauri/gen/apple/project.yml    generated, byte-identical
          → gen/apple/app.xcodeproj          generated by XcodeGen
```

`tauri-plugin-example-app` is a plain Tauri app. It has **no** `src-tauri/apple/`
and no `template` key, so Tauri's built-in template generates
`gen/apple/project.yml` on `ios init`, and XcodeGen generates the `.xcodeproj`
from that:

```text
(tauri built-in template)
  → src-tauri/gen/apple/project.yml    generated on `ios init`, but tracked
    → gen/apple/app.xcodeproj          generated by XcodeGen
```

| App shape | Edit here | Never edit |
| --- | --- | --- |
| Voltra consumer | `src-tauri/apple/project.base.yml` | `apple/project.yml`, all of `gen/apple` |
| plain Tauri app | `src-tauri/gen/apple/project.yml` | `gen/apple/app.xcodeproj` |

A plain app therefore has **no fully durable home** for an arbitrary Xcode
setting: `gen/apple/project.yml` is the effective XcodeGen source and it is
tracked, but `tauri ios init` regenerates it. The genuinely owned inputs are the
ones `tauri.conf.json` supports — `Info.ios.plist` for plist entries,
`bundle.iOS.frameworks`, `developmentTeam`. Prefer those when the setting is
expressible there.

Editing the `.pbxproj` directly always *appears* to work, because `gen/apple` is
tracked and nothing regenerates on a normal build. It reverts the next time
someone runs generation, and the failure returns with no obvious cause.

### There is a third writer to generated Apple files

Beyond XcodeGen and the Voltra sync, **Tauri plugin build scripts mutate
`gen/apple/app_iOS/{app_iOS.entitlements, Info.plist}` on every cargo build and
can remove keys** — see `tauri-plugin-2.6.3/src/build/mobile.rs:17-31` and
`tauri-plugin-deep-link-2.4.5/build.rs:107-135`. Not hypothetical, twice over:
this repo lost the watch `com.apple.developer.healthkit` entitlement that way
(runtime `Code=4 "Missing … entitlement"`), and later watched the deep-link
build script delete a declared `CFBundleURLTypes` URL scheme live *(watchOS baseline)*.

Consequences: declare intent as XcodeGen `entitlements.properties` /
`info.properties` in the OWNED template so generation re-derives it; treat the
generated files as output, never as a source of expectations; audit
`git status` on `gen/apple` after any cargo build and revert what you did not
intend; and run the app's `check:apple-capabilities` script (see
`references/apple-config-and-capabilities.md`) after
touching anything Apple-config — it asserts BUILT, SIGNED output, not YAML.

If an entitlement disappears without anyone editing it, suspect a plugin
`build.rs` before suspecting yourself. Full mechanics — the writer table, the
DER-vs-XML `codesign` gotcha (`codesign -d --entitlements -` prints an empty
dict on this toolchain; only the `__TEXT,__ents_der` blob is truthful), the
per-arch `otool` dump quirk, the never-bare-`xcodegen` loss list — in
`references/apple-config-and-capabilities.md`.

### Frontend changes need a restart, not a rebuild

`tauri ios dev` embeds `frontendDist` into the app bundle at build time and the
watcher only watches `src-tauri`. Rebuilding the frontend alone changes nothing
on the device; restart the Tauri process to re-embed.

`-c '{"build":{"beforeDevCommand":""}}'` skips a broken frontend build step
without editing `tauri.conf.json`.

### Native shell boot traps: the webview loads, the app dies silently *(watchOS baseline)*

Three distinct failures produce the same symptom — splash renders, then
nothing — and none of them surfaces in any log you can reach (webview JS
`console.*` does not appear in the unified log; use an on-screen DOM error
overlay + screenshots to diagnose):

1. **Dev-cfg proxy** — the `ios dev` binary requires its live dev server; see
   "Know what a dev build IS" above.
2. **Bundle env is inlined at BUILD time.** The client bundle's `process.env`
   is whatever the bundler baked in; the host shell's env at runtime is
   irrelevant. `createClientBuildRunner`'s `envDefines` contract is
   `Record<envVarName, value>` — passing raw `Bun.build`-style `define` keys
   (`global`, `'process.env'`) forwards nothing, and `JSON.stringify` drops
   undefined-valued keys, so the miss is invisible in the bundle. A config
   loader that (correctly) throws on a missing blob then kills the app at
   module top level. Render the blob from the environment configuration with the repository's
   env tooling — never hand-set it, and
   never add a default to the config loader.
3. **`@inkibra/router` mount metadata.** Hydration reads the
   `inkibra-app-mount` meta tag emitted by SSR. `start()` instead requires its
   caller to provide the mount path explicitly, so a native shell must call
   `start({ mountPath: '/app', ... })`; it does not need to add the meta tag.
   Keep the two contracts distinct: `mountPath` is a required `StartOptions`
   field, while the meta tag is for `hydrate`.

### Rust workspace membership

A crate under `packages/inkibra/**/src-tauri` that no workspace member depends
on fails before compiling:

```text
error: current package believes it's in a workspace when it's not
```

Path dependencies of members are implicit members; an orphan needs adding to
the root `Cargo.toml` `members`, or its own empty `[workspace]` table.

## What the simulator can and cannot prove

| Capability | Simulator | Notes |
| --- | --- | --- |
| Camera permission prompt | yes | |
| System camera sheet presentation | yes | iOS 26 exposes mock capture devices |
| Actual photo capture | **no** | the sheet presents, the shutter yields no image |
| Video recording | **no** | `availableMediaTypes(for: .camera)` offers stills only |
| `getUserMedia` in the webview | yes | two mock devices, front/back via `facingMode` |
| `getUserMedia` in simulator Safari | **no** | `OverconstrainedError`, zero devices |
| `PHPickerViewController` | yes | seed media with `xcrun simctl addmedia` |
| Writing to the photo library | yes | including the add-permission prompt |

The Safari row is the trap: **do not generalize simulator media capability from
Safari to an app.** The mock devices are visible to apps and not to Safari, so a
Safari probe reports no camera on a machine where the app has two.

Permission states are drivable with
`xcrun simctl privacy <UDID> grant|revoke|reset <service> <bundle-id>`, and the
app's reported state tracks it immediately — but **there is no `camera`
service** in that list. Camera denial can only be simulated with `revoke all`,
which also kills Local Network and therefore the dev server. Permission changes
terminate the app; relaunch before asserting anything.

### Ask for a physical device last, not first

Physical-device requests are a terminal gate item, not a debugging step.
Assume the answer to "can you plug in a device" is no until shipping is
imminent. Exhaust the simulator first — it proves more than intuition
suggests: entitlement enforcement, wake paths, consent flows, and per the
table above even camera work (the fake capture stream proves permission flow,
sheet presentation, and the capture round-trip; only real optics and video
recording need hardware). Accumulate device-only claims — background survival,
real sensors, Bluetooth range, `transferUserInfo` delivery, first-install
behavior — into ONE batched device session at the end of the work, with a
prepared checklist, rather than interrupting a human per claim. A mid-phase
device request usually means the evidence plan is misordered, not that
hardware is required.

## Writing a Swift plugin bridge

Failure modes that cost real time here, all with `tauri-plugin-camera` as the
worked example:

- **`UIImagePickerController` holds its delegate weakly.** A delegate referenced
  only by a local is deallocated before the user taps anything, and the
  callbacks never arrive. The presenter must retain itself for the flow.
- **Assigning an unsupported `mediaTypes` raises an uncatchable ObjC
  exception.** `SIGABRT`, app gone, guest promise never settles. Intersect
  against `availableMediaTypes(for: .camera)` first. The same shape applies to
  any UIKit property with an availability query beside it.
- **Serialize presentations, and key the gate on the presented controller.**
  UIKit refuses a `present` overlapping a running transition and the refused
  controller never calls its delegate. A boolean gate cleared only by delegate
  callbacks turns one stuck promise into a permanently dead feature; a weak
  reference to the controller lets a stale claim be reclaimed.
- **`Optional` does not serialize to JSON `null`.** `["asset": value as Any]`
  boxes `Optional.none`; the guest sees `undefined`. Use `?? NSNull()`. The
  `as Any` that silences the compiler warning here is silencing the warning
  *about this bug*.
- **A Rust `Option<T>` on a response model serializes as an explicit `null`,**
  which defeats `=== undefined` checks. Use
  `#[serde(skip_serializing_if = "Option::is_none")]` when the guest type
  declares the field optional.
- **`cfg(mobile)` includes Android.** A `mobile.rs` that only defines its handle
  under `target_os = "ios"` does not compile for Android. Split on
  `target_os = "ios"` when the plugin is iOS-only.
- **Do heavy work off the main thread.** Encoding a still or copying a recording
  inside a dismissal completion blocks the main thread and freezes the webview.
- **`loadFileRepresentation` deletes its temp file when the completion
  returns.** Copy synchronously inside the closure.
- **PHPicker reports cancellation as an empty results array,** not a distinct
  delegate call.

See `references/crash-forensics.md` for turning a `SIGABRT` into a symbolized
frame list without opening Xcode.

## Driving the app with Agent Device

Read the [Agent Device workflow](references/agent-device.md) first. Specific to Tauri apps here:

- The webview's accessibility tree is large and slow; snapshots warn at
  `p95 ~2.7s` once the simulator is loaded. Noise, not failure.
- **System UI has duplicate labels.** The camera sheet exposes both a disabled
  `[other] "Take Picture"` and the real `[button] "Take Picture"`. Prefer the
  `@eN` ref from a fresh snapshot when a label is ambiguous.
- Reinstalling the app changes its **data container UUID**. A hardcoded path
  into `tmp/` from a previous run silently becomes "no such file", which can
  read as a passing rejection test. Re-derive with
  `xcrun simctl get_app_container <UDID> <bundle-id> data`.
- `xcrun simctl io <UDID> recordVideo --codec h264 out.mp4` captures evidence;
  `SIGINT` finalizes the file. Simulator audio routes to the host output and is
  **not** in the capture.

## Guest package conventions

- Plugin `tsconfig.json` extends `../../../tsconfig.json` — three levels up from
  `packages/inkibra/<pkg>`, not two. Ten packages had this wrong and were fixed;
  copy an existing plugin rather than hand-writing it.
- Parcel 2.16 is broken under Bun's `node_modules` layout
  (`options.packageManager.resolve is not a function`). Use
  `bun build ./index.html ./app.tsx --outdir ./dist --target browser`, which
  handles the HTML entry and rewrites the script tag.
- Changesets only considers **git-tracked** files. A new changeset that is
  written but not `git add`ed leaves `changeset status` failing with the
  identical "no changesets were found" error, which reads as a malformed
  changeset.

## Verification posture

Decide early which claims the simulator can carry. It covers permission flows,
sheet presentation and cancellation, PHPicker, library writes, and anything
above the capture boundary. **Actual capture needs hardware** — and so does any
claim that depends on a real camera pipeline, including HEIC-from-capture.

For a format-transcode claim, seed the input rather than trusting the stock
library: the simulator's seeded photos are all JPEG, so a HEIC transcode path is
never exercised by default. Build a real HEIC on the host and add it to the
library:

```bash
sips -z 1600 1600 -s format heic input.jpg --out /tmp/probe.heic
xxd -p -l 12 /tmp/probe.heic          # expect …ftypheic, confirming a real HEIC
xcrun simctl addmedia <UDID> /tmp/probe.heic
```

Any JPEG or PNG works as the `sips` input; resizing up front just makes the
result large enough to be obviously a photo rather than a thumbnail.

`tauri-plugin-camera` always returns `image/jpeg` for stills, so the expected
output signature is `ffd8ffe0` (SOI + APP0/JFIF). Confirm with both the magic
bytes and `file`, never the extension the plugin chose — the extension is what
the code under test decided, so trusting it assumes the answer:

```bash
xxd -p -l 4 out.jpg     # expect ffd8ffe0
file -b out.jpg         # expect "JPEG image data, JFIF standard …"
```

A HEIC source is recognizable the same way: `ftypheic` at offset 4
(`00000024 66747970 68656963`).
