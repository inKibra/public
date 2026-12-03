# @inkibra/tauri-plugin-voltra

Reusable native Voltra integration for Tauri apps. This package is the authority for the RN-free Voltra Apple source, the Tauri guest API, the iOS Swift plugin, ActivityKit token relay, WidgetKit generation, and the XcodeGen merge rules. A consumer app owns only its identity/config, renderer module, app-specific controllers, and generated output.

Observed precedent: ToneTempo's former Tauri app configured ToneTempo through `src-tauri/apple/VoltraConsumerConfig.json` (its NSH app keeps the generated output in `recordless.tonetempo-app/apple/`), app-specific renderer code, and `src-tauri/apple/project.base.yml`; generated Apple output is not hand-maintained.

## What this supports

| Surface | Observed support | Runtime path | Minimum |
| --- | --- | --- | --- |
| iPhone Lock Screen Live Activity | Supported | App-driven `startLiveActivity`, `updateLiveActivity`, `endLiveActivity`; APNS token relay retained for server push support | iOS 17.2 |
| Dynamic Island | Supported through the generated `VoltraWidget()` live activity widget from the pinned Voltra renderer | Same ActivityKit state as Lock Screen | iOS 17.2 on supported devices |
| Home Screen widget | Supported through generated `StaticConfiguration` widgets and `setWidgetState` App Group storage | WidgetFamily JSON stored in App Group `UserDefaults` | Native command gates at iOS 14.0; generated widget targets use 26.0 |
| Watch Smart Stack | Not supported by this package | No generated watchOS target or API | Out of scope |
| Interactive controls | Not supported by this Tauri plugin | Upstream Voltra files contain interaction/event types, but this package exposes no guest API that subscribes to or routes widget interactions | Out of scope |

Do not infer additional surfaces from upstream Voltra documentation. This plugin exposes only the Tauri commands and generated Apple integration documented here.

## Architecture and ownership

Plugin-owned authority:

- `packages/inkibra/tauri-plugin-voltra/index.ts` - JS guest types, parser helpers, and Tauri `invoke` wrappers.
- `packages/inkibra/tauri-plugin-voltra/src` - Rust Tauri plugin (`Builder::new("voltra")`), command models, desktop unsupported-OS behavior, and iOS mobile bridge.
- `packages/inkibra/tauri-plugin-voltra/ios` - Swift plugin, ActivityKit commands, WidgetKit storage command, token relay, and Swift package tests.
- `packages/inkibra/tauri-plugin-voltra/apple-extension/upstream` - pinned RN-free `@use-voltra/ios-client` 2.1.1 Swift renderer source and `VoltraSourceManifest.json` integrity metadata.
- `packages/inkibra/tauri-plugin-voltra/generator` - schema validation, Apple source sync, generated extension files, generated host mirror/storage contracts, and XcodeGen merge/check scripts.
- `packages/inkibra/tauri-plugin-voltra/bundle.iOS.template` - Tauri iOS bundle hook that runs `syncVoltraApple`.
- `packages/inkibra/tauri-plugin-voltra/permissions` - Tauri permission defaults for all five commands.

Consumer-owned inputs:

- `src-tauri/apple/VoltraConsumerConfig.json` - app identity, App Group, generated target names, renderer module, home widget declarations, initial-state renderer names, and token-relay deep-link identity.
- `src-tauri/apple/project.base.yml` - non-Voltra XcodeGen targets/settings. The generator reads this and writes `src-tauri/apple/project.yml`.
- The renderer module named by `rendererModule`; it must export every renderer named in `initialStates` and each renderer must return a JSON string containing all supported WidgetFamily keys for that widget.
- App runtime controllers that decide when to call the guest APIs and how to handle typed failures.

Generated/disposable output:

- `src-tauri/apple/voltra` - copied from plugin-pinned upstream source on each sync.
- `src-tauri/apple/VoltraSourceManifest.json` - copied integrity manifest.
- `src-tauri/apple/<extensionTargetName>/VoltraWidgetBundle.swift` - generated bundle with one upstream `VoltraWidget()` plus one generated home widget per `homeScreenWidgets[]` entry.
- `src-tauri/apple/<extensionTargetName>/VoltraAlarmWidget.swift` - copied from `apple-extension/alarm-kit` when `alarmKit` is set; listed in the bundle as `VoltraAlarmWidget()`.
- `src-tauri/apple/<extensionTargetName>/VoltraWidgetInitialStates.swift` - generated base64 initial WidgetFamily JSON.
- `src-tauri/apple/<extensionTargetName>/Info.plist` - generated widget extension Info.plist with `Voltra_AppGroupIdentifier`.
- `src-tauri/apple/<extensionTargetName>/<extensionTargetName>.entitlements` - generated App Group entitlement.
- `src-tauri/apple/HostVoltraCompileProbe/VoltraAttributes.swift` - generated host-side ActivityKit mirror (`name`, optional `deepLinkUrl`, `ContentState.uiJsonData`).
- `src-tauri/apple/HostVoltraCompileProbe/VoltraWidgetStorageContract.swift` - generated host-side App Group storage key mirror and widget allow-list.
- `src-tauri/apple/project.yml` - generated XcodeGen template merged from `project.base.yml`.
- `src-tauri/gen/apple` - disposable Tauri/XcodeGen output. Regenerate it; never repair `project.pbxproj` manually.

## Prerequisites and floors

- Tauri v2 app with the Rust plugin dependency `tauri-plugin-voltra` and guest dependency `@inkibra/tauri-plugin-voltra`.
- Bun for generator scripts (`bun ...`) and the consumer renderer module import.
- XcodeGen available when checking or regenerating `src-tauri/gen/apple` (`xcodegen generate` is invoked by the regen checker).
- Host app deployment floor is `26.0`; the schema and generator enforce exactly `26.0`, and the generator fails if the base template's `options.deploymentTarget.iOS` differs from `hostDeploymentTarget`.
- Generated `VoltraWidget` static framework and widget extension deployment floor is `26.0`; schema/generator reject any other `widgetDeploymentTarget`.
- Live Activity commands require iOS 17.2 and ActivityKit authorization. The native wire contract still reports `minimumIosVersion: '17.2'` (and `'14.0'` for widget storage) from desktop builds; on the iOS 26 floor those `#available` fallbacks never run on iOS.
- Mutable widget storage command returns unsupported OS below iOS 14.0, but the generated widget extension targets iOS 26.0.
- The Swift package declares Swift tools 5.9 and iOS platform `26.0` for the plugin package; generated XcodeGen targets set Swift 5.9.

## Install in a second Tauri iOS app

1. Add package dependencies using the same workspace/package-manager mechanism as the app uses. ToneTempo has:
   - `package.json` dependency: `"@inkibra/tauri-plugin-voltra": "workspace:*"`
   - `src-tauri/Cargo.toml` dependency: `tauri-plugin-voltra = { path = "../../tauri-plugin-voltra" }`

2. Register the Rust plugin in the Tauri builder:

   ```rust
   .plugin(tauri_plugin_voltra::init())
   ```

3. Ensure the app capabilities include the default Voltra permissions, or equivalent command permissions:

   - `voltra:allow-get-live-activity-availability`
   - `voltra:allow-start-live-activity`
   - `voltra:allow-update-live-activity`
   - `voltra:allow-end-live-activity`
   - `voltra:allow-set-widget-state`

4. Add `src-tauri/apple/VoltraConsumerConfig.json` and keep non-Voltra XcodeGen settings in `src-tauri/apple/project.base.yml`.

5. Wire iOS bundling to `packages/inkibra/tauri-plugin-voltra/bundle.iOS.template` or to an equivalent app script that calls `sync-apple.ts` before Tauri iOS generation. The template resolves:

   - `TAURI_PLUGIN_VOLTRA_CONSUMER_ROOT`, defaulting to `process.cwd()`.
   - `TAURI_PLUGIN_VOLTRA_CONFIG`, defaulting to `<consumerRoot>/src-tauri/apple/VoltraConsumerConfig.json`.

6. Generate Voltra Apple output from the consumer package root:

   ```bash
   bun ../tauri-plugin-voltra/generator/sync-apple.ts . src-tauri/apple/VoltraConsumerConfig.json
   ```

7. Regenerate Tauri iOS output; the checker observes this command:

   ```bash
   bunx tauri ios init --ci --skip-targets-install
   ```

Do not manually edit generated `project.yml`, generated extension Swift files, or `src-tauri/gen/apple/app.xcodeproj/project.pbxproj` to make Voltra compile. Change config/base template/renderer inputs, rerun generation, then rerun checks.

## Consumer config fields

`generator/voltra-consumer-config.schema.json` requires this exact object shape with no additional top-level properties:

```json
{
  "extensionTargetName": "ExampleLiveActivity",
  "extensionBundleIdentifier": "com.example.app.liveactivity",
  "hostBundleIdentifier": "com.example.app",
  "appGroupIdentifier": "group.com.example.app",
  "hostDeploymentTarget": "26.0",
  "widgetDeploymentTarget": "26.0",
  "voltraModuleName": "VoltraWidget",
  "rendererModule": "voltra/renderer.tsx",
  "baseXcodeGenTemplate": "src-tauri/apple/project.base.yml",
  "generatedXcodeGenTemplate": "src-tauri/apple/project.yml",
  "extensionMarketingVersion": "1.0.0",
  "extensionBuildVersion": "1.0.0",
  "tokenRelay": {
    "deepLinkScheme": "example-app",
    "deepLinkHost": "voltra-live-activity-proof"
  },
  "homeScreenWidgets": [
    {
      "id": "example-status",
      "swiftTypeName": "ExampleStatusWidget",
      "displayName": "Example",
      "description": "Voltra-rendered status",
      "supportedFamilies": ["systemSmall", "systemMedium", "systemLarge"]
    }
  ],
  "initialStates": {
    "example-status": {
      "renderer": "renderExampleStatusWidgetState"
    }
  }
}
```

Field rules enforced by the schema and generator:

- `extensionTargetName`: non-empty; the generator enforces the Xcode target pattern `^[A-Za-z][A-Za-z0-9_ ]*$`.
- `extensionBundleIdentifier`, `hostBundleIdentifier`: non-empty; the generator enforces `^[A-Za-z0-9.-]+$`.
- `appGroupIdentifier`: must start with `group.`; the schema pattern is `^group\.[A-Za-z0-9.-]+$`.
- `hostDeploymentTarget`: must be exactly `26.0`.
- `widgetDeploymentTarget`: must be exactly `26.0`.
- `voltraModuleName`: must be exactly `VoltraWidget`. Do not rename or alias the module.
- `rendererModule`: consumer-root-relative import path to the JS/TS module exporting initial-state renderer functions.
- `baseXcodeGenTemplate`: consumer-root-relative path to the owned base XcodeGen YAML.
- `generatedXcodeGenTemplate`: consumer-root-relative path where the generator writes merged XcodeGen YAML.
- `extensionMarketingVersion`, `extensionBuildVersion`: dotted numeric strings.
- `tokenRelay.deepLinkScheme`: URL scheme matching `^[A-Za-z][A-Za-z0-9+.-]*$`.
- `tokenRelay.deepLinkHost`: DNS-like host matching the schema pattern.
- `homeScreenWidgets`: at least one widget. Each widget needs:
  - `id`: stable non-empty widget ID used in storage keys and the generated allow-list.
  - `swiftTypeName`: Swift type name matching `^[A-Z][A-Za-z0-9_]*$`.
  - `displayName`, `description`: non-empty strings used in WidgetKit configuration.
  - `supportedFamilies`: one or more of `systemSmall`, `systemMedium`, `systemLarge`, `systemExtraLarge`, `accessoryCircular`, `accessoryRectangular`, `accessoryInline`.
- `alarmKit` (optional): `{ "sharedSourcesPath": "<consumer-relative path to @inkibra/tauri-plugin-alarm-kit/ios/Shared>" }`. Renders AlarmKit alarm Live Activities with Voltra; see [AlarmKit alarms](#alarmkit-alarms).
- `initialStates`: object keyed by every `homeScreenWidgets[].id`; each value needs `renderer`, and that renderer export must return a JSON string containing every family listed by the matching widget.

Generator constraints to preserve:

- Do not create nested plugin aliases or rename `VoltraWidget`; the generated extension imports `VoltraWidget` and emits a `VoltraWidget()` entry.
- Do not add duplicate renderer names, duplicate widget providers, duplicate `VoltraAttributes`, duplicate `@main`, or hand-written duplicates of generated bundle entries. The generator is responsible for one bundle and one provider per `homeScreenWidgets[]` entry.
- Do not add Voltra targets directly to `project.base.yml`. The generator adds `VoltraWidget`, `<extensionTargetName>`, the host embed dependency, `ActivityKit.framework`, App Group entitlement, `NSSupportsLiveActivities`, `Voltra_WidgetIds`, and token-relay Info.plist keys to `project.yml`.

## AlarmKit alarms

With `alarmKit` set, the generator copies `apple-extension/alarm-kit/VoltraAlarmWidget.swift` into the extension, lists `VoltraAlarmWidget()` in the bundle, and adds `sharedSourcesPath` to the sources of both `app_iOS` and the extension. The widget is an `ActivityConfiguration(for: AlarmAttributes<AlarmKitPluginMetadata>)` for alarms scheduled by `@inkibra/tauri-plugin-alarm-kit`; that plugin stays Voltra-agnostic.

The alarm carries its layouts in `AlarmSpec.presentation`. Render a countdown and an optional paused layout with `@use-voltra/ios` and encode them with `encodeVoltraAlarmPresentation({ countdown, paused })`. AlarmKit owns the live times, so the layouts use placeholders the widget fills in: `VOLTRA_ALARM_FIRE_AT_MS` as a `Voltra.Timer` `endAtMs` (the current fire time, also during a snooze) and `VOLTRA_ALARM_REMAINING_TEXT` in text (the remaining time while paused). The widget adds native Pause/Resume and Stop buttons beside the layout (they must call AlarmKit directly, so they are native, not Voltra nodes) and uses a plain view when the presentation is missing or cannot be decoded. The ringing alert is drawn by iOS.

The buttons are configured from the layouts, not the plugin: `controls: { placement, diameter, primaryStyle, stopTint }` (`VoltraAlarmControls`). `placement` (`'leading' | 'trailing'`, default trailing) is the side they take on the Lock Screen and in the expanded island, where they replace that side's region, so put the countdown on the other side. `diameter` is 32–60 points (default 48), `primaryStyle` is `'tinted'` (translucent tint circle, the default) or `'filled'`, and `stopTint` is a `#RRGGBB` for Stop (default white). Pause/Resume use the alarm's tint (`AlarmSpec.tintHex`). Unknown or out-of-range values fall back to the defaults. Because the settings travel in the presentation, which is part of the alarm's fingerprint, a JavaScript (OTA) change reaches alarms already scheduled at the next reconcile; a new kind of setting needs a native release.

## `bundle.iOS.template` integration

`bundle.iOS.template` is a Bun script:

- resolves `consumerRoot` from `TAURI_PLUGIN_VOLTRA_CONSUMER_ROOT` or `process.cwd()`;
- resolves `configPath` from `TAURI_PLUGIN_VOLTRA_CONFIG` or `src-tauri/apple/VoltraConsumerConfig.json` under that consumer root;
- calls `syncVoltraApple({ consumerRoot, configPath })`.

Use it as the pre-iOS-bundle/generation hook for apps that support Tauri plugin bundle templates. If an app already wraps the Tauri CLI, make the wrapper run the same generator command before invoking Tauri iOS generation. The wrapper is plugin-owned at `generator/tauri-with-voltra-sync.ts`; consumers alias it as their `tauri` script.

## Generated XcodeGen integration

`syncVoltraApple` reads `baseXcodeGenTemplate`, merges Voltra settings, and writes `generatedXcodeGenTemplate`.

Generated host target mutations:

- Adds source path `../../apple/HostVoltraCompileProbe`.
- Sets `NSSupportsLiveActivities: true`.
- Sets `Voltra_AppGroupIdentifier` to the configured App Group.
- Sets sorted `Voltra_WidgetIds` from `homeScreenWidgets[].id`.
- Sets `Voltra_TokenRelayDeepLinkScheme` and `Voltra_TokenRelayDeepLinkHost` from `tokenRelay`.
- Adds App Group entitlement `com.apple.security.application-groups`.
- Embeds `<extensionTargetName>` into `app_iOS`.
- Adds `ActivityKit.framework` to `app_iOS` dependencies.
- With `alarmKit`, adds `sharedSourcesPath` to `app_iOS` sources (and to the extension's).

Generated targets:

- `VoltraWidget`: static iOS framework compiling all 98 podspec-selected renderer files from `../../apple/voltra/ios/ui`, `../../apple/voltra/ios/shared`, and `../../apple/voltra/ios/target`; depends on `ActivityKit.framework`, `Compression.framework`, `SwiftUI.framework`, and `WidgetKit.framework`.
- `<extensionTargetName>`: app extension using `../../apple/<extensionTargetName>`; depends on `VoltraWidget`, `ActivityKit.framework`, `SwiftUI.framework`, and `WidgetKit.framework`; uses generated `Info.plist` and generated entitlements by build setting.

## JS guest APIs

Import from `@inkibra/tauri-plugin-voltra`.

### Availability

```ts
const availability = await getLiveActivityAvailability({ type: 'training-session' });
```

Input type:

```ts
type LiveActivityAvailabilityOwner = { readonly type: string };
```

Result:

```ts
type LiveActivityAvailability<O> =
  | { readonly owner: O; readonly available: true }
  | {
      readonly owner: O;
      readonly available: false;
      readonly unavailableReason:
        | { readonly code: 'unsupportedOs'; readonly message: string; readonly minimumIosVersion: '17.2' }
        | { readonly code: 'deniedAuthorization'; readonly message: string };
    };
```

The Swift runtime currently reads the owner type only to validate/consume the request shape; it does not implement owner-specific policy.

### Live Activity commands

```ts
const started = await startLiveActivity({
  activityName: 'example-session',
  state: { uiJsonData: brotliBase64VoltraLiveActivityJson },
  deepLinkUrl: 'example-app://session/123',
  staleDateMillis: Date.now() + 60_000,
  relevanceScore: 0.5,
});

await updateLiveActivity({
  activityId: started.activityId,
  state: { uiJsonData: brotliBase64VoltraLiveActivityJson },
});

await endLiveActivity({
  activityId: started.activityId,
  state: { uiJsonData: brotliBase64VoltraLiveActivityJson },
  dismissalPolicy: 'default',
});
```

Payload types:

```ts
type VoltraUiState = { uiJsonData: string };
type StartLiveActivityRequest = {
  activityName: string;
  state: VoltraUiState;
  deepLinkUrl?: string;
  staleDateMillis?: number;
  relevanceScore?: number;
};
type UpdateLiveActivityRequest<I extends string = string> = {
  activityId: I;
  state: VoltraUiState;
  staleDateMillis?: number;
  relevanceScore?: number;
};
type LiveActivityDismissalPolicy = 'default' | 'immediate' | { afterDateMillis: number };
type EndLiveActivityRequest<I extends string = string> = {
  activityId: I;
  state: VoltraUiState;
  dismissalPolicy?: LiveActivityDismissalPolicy;
  staleDateMillis?: number;
  relevanceScore?: number;
};
type LiveActivityCommandResult<I extends string = string> = { activityId: I };
```

Live Activity `state.uiJsonData` must be a UTF-8 string containing base64-encoded Brotli data. The decoded payload must be UTF-8 JSON with an object or array root and is capped by native validation at 64 KiB encoded / 512 KiB decoded. This is the ActivityKit format used by the generated `VoltraAttributes.ContentState.uiJsonData` and upstream Voltra live activity renderer.

Do not pass WidgetFamily JSON to ActivityKit. ActivityKit receives Brotli/base64 Voltra live-state JSON, not the home-widget state object.

### Owner-keyed lifecycle manager

`createVoltraLiveActivityManager` is the application-facing lifecycle authority. Callers render plain Live Activity JSON and plain WidgetFamily JSON, then submit an owner-keyed intent. The manager serializes each owner independently, invokes `encodeLiveActivityState`, selects the unchanged low-level start/update/end command, retains the native ActivityKit ID until a successful terminal command, and reports widget results separately.

```ts
const created = await createVoltraLiveActivityManager({
  availabilityOwner: { type: 'example-app' },
});
if (created.status !== 'ready') return;

const result = await created.manager.sync({
  owner: { namespace: 'example.session', id: '123' },
  lifecycle: 'active',
  activityName: 'Example session',
  state: {
    type: 'voltraPlainLiveActivityJson',
    uiJsonData: plainVoltraLiveActivityJson,
  },
  widgets: [
    {
      widgetId: 'example-status',
      state: {
        type: 'voltraWidgetFamilyJson',
        uiJsonData: plainWidgetFamilyJson,
      },
    },
  ],
});
```

Successful `start`, `update`, and `end` activity outcomes contain the native `activityId`, a SHA-256 of the caller's plain rendered JSON, and a separate SHA-256 of the encoded Brotli/base64 state. Neither payload is returned. `ignored-terminal` and `superseded` outcomes contain no ActivityKit identity or state hashes. `widgets` contains independent typed `ok`/`error` outcomes; a widget failure never rewrites a successful activity outcome. Per-owner queues recover after start/update/end failures, retain failed terminal commands for retry, ignore terminal repeats only after a successful end, and allow queued active intents with the same `replacementKey` to be coalesced explicitly.

### Home widget command

```ts
const result = await setWidgetState({
  widgetId: 'example-status',
  state: {
    uiJsonData: JSON.stringify({
      systemSmall: smallWidgetTree,
      systemMedium: mediumWidgetTree,
      systemLarge: largeWidgetTree,
    }),
  },
  deepLinkUrl: 'example-app://widget/example-status',
});
```

Payload/result types:

```ts
type SetWidgetStateRequest<I extends string = string> = {
  widgetId: I;
  state: VoltraUiState;
  deepLinkUrl?: string;
};
type SetWidgetStateResult<I extends string = string> = {
  widgetId: I;
  storageKeys: { widgetJson: string; widgetDeepLinkUrl: string };
  appGroupIdentifier: string;
  reloadedKind: string;
};
```

Home widget `state.uiJsonData` must be plain JSON text. The root must be an object containing at least one WidgetFamily key among `systemSmall`, `systemMedium`, `systemLarge`, `systemExtraLarge`, `accessoryRectangular`, `accessoryCircular`, or `accessoryInline`. Native validation caps this string at 512 KiB.

Do not pass Brotli live-state JSON to `setWidgetState`; widget storage receives separate WidgetFamily JSON. The command writes to App Group `UserDefaults` keys `Voltra_Widget_JSON_<widgetId>` and `Voltra_Widget_DeepLinkURL_<widgetId>`, then reloads WidgetKit timelines of kind `Voltra_Widget_<widgetId>`.

### Errors and parser helpers

Native errors have these observed codes:

- Live Activity errors: `unsupportedOs` (`minimumIosVersion: '17.2'`), `deniedAuthorization`, `malformedState`, `unknownId` (`activityId`), `nativeFailure`.
- Widget errors: `unsupportedOs` (`minimumIosVersion: '14.0'`), `malformedState`, `unknownWidget` (`widgetId`), `missingAppGroup`, `storageFailure`, `nativeFailure`.

Their `message` values are package-owned fixed safe descriptions. Native error messages and native codes are validated privately but never returned through the guest SDK.

Guest helpers:

- `parseVoltraNativeError(value)`
- `parseVoltraLiveActivityNativeError(value)`
- `parseVoltraWidgetNativeError(value)`
- `isVoltraLiveActivityNativeError(value)`
- `isVoltraWidgetNativeError(value)`
- `parseLiveActivityAvailabilityResponse(value, owner)`
- `parseLiveActivityCommandResponse(value, expectedActivityId?)`

`VoltraLiveActivityUnexpectedError` is thrown when native command responses or error payloads do not match the expected wire contract. It has `code` values `invalidCommandResponse`, `mismatchedActivityId`, `mismatchedWidgetId`, or `unrecognizedNativeError`, plus a fixed safe `message`; it never exposes a raw native response.

## Native availability and behavior

- Desktop builds initialize, but Live Activity availability resolves unavailable with `unsupportedOs` / `17.2`; Live Activity commands reject with `unsupportedOs` / `17.2`; widget state rejects with `unsupportedOs` / `14.0`.
- Non-iOS mobile setup succeeds without a native handle; commands return unsupported behavior through Rust.
- iOS registers `init_plugin_voltra` and calls Swift methods `getLiveActivityAvailability`, `startLiveActivity`, `updateLiveActivity`, `endLiveActivity`, and `setWidgetState`.
- `startLiveActivity` requests ActivityKit with `pushType: .token` on device and `pushType: nil` on simulator.
- `updateLiveActivity` and `endLiveActivity` search `Activity<VoltraAttributes>.activities` by `activityId` and return `unknownId` if not found.
- `dismissalPolicy` maps to ActivityKit `.default`, `.immediate`, or `.after(Date)` from `afterDateMillis`.

## App Group and widget storage

The generator writes both host and extension App Group configuration:

- Host Info.plist key: `Voltra_AppGroupIdentifier`.
- Extension Info.plist key: `Voltra_AppGroupIdentifier`.
- Host and extension entitlements include `com.apple.security.application-groups` with `appGroupIdentifier`.
- Host generated storage contract includes an `allowedWidgetIds` set from config.
- Swift command runtime reads widget IDs from host Info.plist `Voltra_WidgetIds` and rejects unknown IDs with `unknownWidget`.
- Widget JSON and deep links are written into App Group `UserDefaults`; `storageFailure` means the suite could not open or synchronize.

## App-driven ActivityKit

The app-driven path is the supported in-app control surface:

1. App controller checks `getLiveActivityAvailability(owner)`.
2. App generates Brotli/base64 Voltra live-state `uiJsonData`.
3. App calls `startLiveActivity` and stores the returned ActivityKit `activityId` in its own session state.
4. App calls `updateLiveActivity` with the same `activityId` while the session is active.
5. App calls `endLiveActivity` exactly once for the terminal session state.

Keep each domain owner responsible for one native activity ID until its terminal event. Native plugin failures should be handled as typed diagnostics and should not mutate unrelated workout/playback/auth/persistence state unless the consumer deliberately owns that policy.

## Regeneration, build, and test commands

From `packages/inkibra/tauri-plugin-voltra`:

```bash
bun run check:voltra-source
bun run check:voltra-generated
bun run check:voltra-ios-regen
bun test index.test.ts
cargo test
swift test --package-path ios
```

For a consumer app from its package root, use direct generator commands with that app’s config:

```bash
bun ../tauri-plugin-voltra/generator/sync-apple.ts . src-tauri/apple/VoltraConsumerConfig.json
bun ../tauri-plugin-voltra/generator/check-voltra-source.ts .
bun ../tauri-plugin-voltra/generator/check-voltra-generated.ts . src-tauri/apple/VoltraConsumerConfig.json
bun ../tauri-plugin-voltra/generator/check-voltra-ios-regen.ts . src-tauri/apple/VoltraConsumerConfig.json
bunx tauri ios init --ci --skip-targets-install
```

ToneTempo's former Tauri app defined app-owned convenience scripts for these (`sync:voltra-apple`, `check:voltra-*`); they left with it.

## Security and redaction rules

- Never log raw APNS tokens, bearer secrets, raw deep links containing proof run IDs, raw payload JSON, or raw native plugin messages in reusable/plugin-level diagnostics.
- Token relay core intentionally prints `NonLoggableToken` as `<redacted-token>` and logs token hashes.
- Proof evidence should retain correlation IDs, state names, payload hashes, command acknowledgements, status codes, and token hashes only.
- Proof/APNS validation tooling must not persist bearer secrets in generated Apple files, and proof endpoints must not include credentials, query, or fragments.
- App Group storage is shared between app and widget extension; store only the widget JSON/deep-link values needed for rendering/reload.

## Common failure modes

- `voltraModuleName` is not `VoltraWidget`: generator rejects it or generated Swift imports fail.
- `hostDeploymentTarget` or `widgetDeploymentTarget` is not `26.0`: schema/generator rejects it.
- Renderer export is missing or not a function: `sync-apple.ts` fails with `Renderer <name> is not exported by <rendererModule>`.
- Renderer does not return a string or returns invalid JSON: generation fails during render/parse.
- Initial-state renderer omits a configured family: generation fails with `<renderer> output missing <family>`.
- Hand-editing generated `project.yml` or `project.pbxproj`: changes are overwritten and regen checks will disagree with the canonical template.
- Duplicate `@main`, duplicate providers, duplicate `VoltraAttributes`, or hand-written Voltra target definitions: extension/build checks fail or Swift build becomes ambiguous.
- App target depends directly on `VoltraWidget`: forbidden by the regen checker; only the extension depends on `VoltraWidget`.
- Passing WidgetFamily JSON to ActivityKit: native live-activity validator expects base64 Brotli data and returns `malformedState`.
- Passing Brotli/base64 live-state JSON to `setWidgetState`: native widget validator expects plain WidgetFamily JSON object and returns `malformedState`.
- Unknown widget ID in `setWidgetState`: native returns `unknownWidget` based on generated `Voltra_WidgetIds`.
- Missing/mismatched App Group: widget storage returns `missingAppGroup` or `storageFailure`, or the widget extension cannot read the app’s state.
- ActivityKit disabled in Settings: availability returns `deniedAuthorization`; start returns `deniedAuthorization`.
- Running Live Activity commands below iOS 17.2 or outside iOS: returns `unsupportedOs` with `minimumIosVersion: '17.2'`.
- Updating/ending an ID not found in `Activity<VoltraAttributes>.activities`: returns `unknownId`.
