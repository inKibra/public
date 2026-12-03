# watchOS companions: embedding, building, consent, and simulator truth

All facts observed on Xcode 26.1.1 · iOS 26.1 / watchOS 26.1 paired simulators
(2026-08-07/09) unless stamped otherwise, with an iOS app and its companion
watch app (`<App> Companion Watch App` below); the mechanics are Tauri-generic.

## Embedding is a declared dependency, and nothing re-injects it for you

The iOS app bundles the watch app only if the project declares it:

```yaml
# project.base.yml — app_iOS dependencies
- target: <App> Companion Watch App
  embed: true          # → XcodeGen emits the "Embed Watch Content" phase
```

History to respect: the Voltra generator owns re-injecting the *LiveActivity*
embed on every generation, but the watch embed has no such owner — it lives
only in the owned base template. It was silently lost once in a
hand-maintained→generated migration (`1467ae070`), shipping an iOS app with **no
watch payload at all** for 2.5 weeks. `check:apple-capabilities` now asserts
both the pbxproj phase and the built `Watch/…app` payload; keep it that way.

## Build recipes (each one exists because the obvious one fails)

**Full app with embedded watch — the only working path:**

```bash
# 1. RPC host only (Build Rust Code phase calls back into it). BUILD variant —
#    see the dev-cfg trap in SKILL.md. env -u CI: the CLI parses a present-but-
#    empty CI as a flag value and clap rejects it.
env -u CI bunx tauri ios build --open --no-sign   # leave running
# 2. Build by DESTINATION, never -sdk:
cd src-tauri/gen/apple
xcodebuild -project app.xcodeproj -scheme app_iOS -configuration debug \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro Max' \
  -allowProvisioningUpdates build
```

`tauri ios build`/`dev`'s own xcodebuild hardcodes `-sdk iphonesimulator`,
which overrides SDKROOT for **every target in the graph** — the embedded
watchOS target gets compiled as iOS code. The first symptom is the AppIcon
"no applicable content" actool error; suppress that and the Swift itself fails
(`'HKWorkoutSession' is only available in iOS 17.0`). No asset or import fix
helps: **the CLI-driven build path and an embedded watch target are mutually
exclusive.** This predates every recent change (verified at the embed's
original 2024 commit) — the embed's earlier removal is what made the CLI path
*appear* to work.

**Standalone watch app (fast loop, ~10-20s, no Rust):**

```bash
xcodebuild -project app.xcodeproj -target "<App> Companion Watch App" \
  -sdk watchsimulator -configuration debug \
  SYMROOT=/tmp/watch-build OBJROOT=/tmp/watch-build build
```

- **Never `-scheme` for the watch**: with the embed declared, Xcode's
  autocreated watch scheme transitively builds `app_iOS`'s Rust prebuild and
  fails without the RPC host.
- **`-sdk watchsimulator` is mandatory with `-target`**: given only
  `-destination`, a `-target` build silently resolves to the watchos *device*
  SDK and produces a signed product with **zero entitlements linked** — which
  reads as a false RED in any capability check.

## Install and pairing

- Installing the phone app propagates the embedded companion to the paired
  watch sim, but asynchronously — `isWatchAppInstalled` reads false for ~10s
  after install on the same session. Don't hard-gate on it.
- A standalone watch `.app` installs via `simctl install` only if its
  Info.plist carries `WKApplication` (or legacy `WKWatchKitApp`) = true.
- If the phone reports `WCErrorCodeWatchAppNotInstalled` after a watch-side
  reinstall despite `simctl list pairs` showing active: a plain `simctl
  install` of the **phone** app re-cascades the pairing record. No uninstall
  needed.
- **NEVER `simctl uninstall` the phone app.** It IX-cascade-uninstalls the
  paired companion (runningboardd: "IX terminating bundleIDs for
  uninstallation" targeting the watchkitapp), and the reinstalled watch app
  comes back with HealthKit consent reset to `notDetermined` — fresh-install
  semantics. Observed twice; each recovery needed a human. Install-over-existing
  (same bundle id, no uninstall) is proven to preserve grants.

## HealthKit consent on simulators — no automation path exists

- `xcrun simctl privacy` has **no health service** (errors identically to a
  garbage service name). There is nothing to grant from the CLI.
- The consent sheet renders **only on a foreground launch while
  `notDetermined`**. Background launches (e.g. the phone waking the watch via
  `startWatchApp`) run `requestAuthorization` with no UI, ever — four staged
  reproductions, zero renders.
- The sheet's per-type toggles default **off**, and Allow-with-toggles-off (or
  the ✕) records **denied** — after which no sheet ever re-appears; the only
  recovery is the watch's Settings app (Privacy & Security → Health, or
  Health → Apps). This trap has bitten a real user mid-session.
- The sheet is hardened against ALL synthetic input — AppleScript (TCC-denied),
  XCUITest (`hittable:false`), and even HID-level `CGEventPost`, which works on
  ordinary UI but is provably inert on the consent sheet (WindowServer-level
  filtering). `healthdb_secure.sqlite` is not seedable either (auth tables
  empty, schema undocumented). **Plan for a human tap.**
- Device-world implication worth testing on hardware: if the uninstall cascade
  behaves the same there, an App Store update/reinstall silently resets watch
  HealthKit consent — "metrics stopped after update" would be a real production
  failure mode. Surface `watchAuthState` and re-prompt instead of assuming.

## What the paired simulators can and cannot prove (watch edition)

| Claim | Sim | Notes |
| --- | --- | --- |
| HealthKit available, entitlement ENFORCED | yes | missing entitlement fails `startActivity` with Code=4, exactly like device |
| Live workout metrics | yes | synthesized heart rate / energy / distance flow through `HKLiveWorkoutBuilder` |
| `HKHealthStore.startWatchApp` wake | yes | proven sim-to-sim: not-running watch app launches via `watchkit:///workout` handoff |
| `sendMessage`, `updateApplicationContext` | yes | both directions |
| `transferUserInfo` daemon→app delivery | **no** | sender's `outstandingUserInfoTransfers` clears, receiver's `didReceiveUserInfo` never fires — all conditions, both directions. Device re-probe required before building on it |
| `isReachable` as a liveness signal | **no** | sticks true after counterpart death; trust only actual message receipt |
| Session survival across watch-app kill | n/a fact | watchOS does NOT resurrect a killed watch app's `HKWorkoutSession` on relaunch — do not design for watch-side recovery |
| Background survival (wrist-down), sensors, BT range | **no** | hardware only |

## Capturing evidence

App `print()`/`Logger` and webview JS `console.*` are **invisible** to bare
host `log show` and unreliable under `simctl launch --console-pty`. What works:

- `xcrun simctl spawn <udid> log show --last 2m --predicate 'process == "…"'`
  over exact wall-clock windows — framework-level lines (HealthKit state
  transitions, WCSession traffic) are the authoritative evidence anyway.
- For webview JS, an on-screen DOM overlay (a fixed-position div fed by a
  `window.addEventListener('error', …)` handler) plus screenshots was the only
  reliable channel found. Screenshot with `xcrun simctl io <udid> screenshot`.

## Serving OTA bundles from a local workspace

An app whose dev picker can boot a bundle from a local dev server documents
that setup in its own package (its OTA manifest URL, how the server is started
and how a session is minted). Two gotchas are general: a server may bind IPv6
loopback (`[::1]`) only, so probe `*.localhost` rather than `127.0.0.1`; and the
first manifest request after boot can outlive a 10 s idle timeout while the
bundle builds, so retry before concluding it is dead.
