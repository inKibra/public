# @inkibra/tauri-plugin-alarm-kit

AlarmKit alarms for Tauri iOS apps: authorization, scheduling, cancelling and
listing alert and countdown alarms, plus a reconcile that brings AlarmKit to a
desired set. Requires iOS 26; there is no fallback for earlier systems (every
command answers `unsupportedOs` there and on desktop). The plugin has no
domain vocabulary: apps map their own records to `AlarmSpec`.

## Install

- Rust: `tauri-plugin-alarm-kit = { path = "../../tauri-plugin-alarm-kit" }` and
  `.plugin(tauri_plugin_alarm_kit::init())`.
- Guest: `"@inkibra/tauri-plugin-alarm-kit": "workspace:*"`.
- Capabilities: `alarm-kit:default` (all five commands).
- Info.plist: `NSAlarmKitUsageDescription`.
- Countdowns: AlarmKit shows countdown, paused and snoozed alarms as a Live
  Activity of `AlarmAttributes<AlarmKitPluginMetadata>`, drawn by a widget
  extension. The ringing alert itself is drawn by iOS.
  - `ios/Shared` defines `AlarmKitPluginMetadata` and the Pause, Resume and
    Stop `LiveActivityIntent`s. Compile it into both the app target (intents
    run in the app's process) and the widget extension; the types match the
    plugin's by name.
  - Draw the activity either with `widget/` (`AlarmKitLiveActivityWidget`, a
    plain SwiftUI view with the buttons; list it in your `@main`
    `WidgetBundle`), or with Voltra: `@inkibra/tauri-plugin-voltra`'s
    `alarmKit` consumer config generates the widget and wires `ios/Shared`
    (ToneTempo does this).
  - `AlarmSpec.presentation` is an opaque string stored as
    `AlarmKitPluginMetadata.presentation` for your widget to read (Voltra
    layouts, for example). It is part of the fingerprint, so a new design
    reaches alarms already on the phone at the next reconcile.

## API

Every call returns a neverthrow `Result<_, AlarmKitError>`. Errors carry fixed,
package-owned messages; native messages are never surfaced.

```ts
import {
  getAuthorizationStatus, // 'notDetermined' | 'authorized' | 'denied'
  requestAuthorization,   // prompts only when notDetermined
  scheduleAlarm,          // replaces an alarm with the same id
  cancelAlarm,
  listAlarms,             // { id, state, fingerprint? }[]
  reconcileAlarms,        // AlarmSpec[] → per-alarm outcomes
} from '@inkibra/tauri-plugin-alarm-kit';

await scheduleAlarm({
  id: '6f9619ff-8b86-4d01-b42d-00cf4fc964ff', // AlarmKit keys alarms by UUID; derive it from your own id
  kind: 'alert',
  title: 'Wake up',
  stopLabel: 'Stop',
  snooze: { label: 'Snooze', seconds: 540 },
  schedule: { type: 'relative', hour: 6, minute: 30, weekdays: ['monday'] },
});
```

- `schedule.type: 'fixed'` fires at an instant; `'relative'` is wall-clock in
  the device's current time zone, repeating weekly on `weekdays` (empty = once).
- `kind: 'countdown'` adds `durationSeconds` and `countdown` labels. With a
  schedule, the countdown starts `durationSeconds` before it fires; without
  one it starts now.
- Error codes: `unsupportedOs`, `notAuthorized`, `invalidSpec`, `unknownId`,
  `nativeFailure`, `invalidResponse`.

### Reconcile

AlarmKit does not return an alarm's presentation, so `scheduleAlarm` stores a
fingerprint of the spec beside each alarm (in the app's own `UserDefaults`,
which iOS removes with the app and its alarms). `reconcileAlarms(desired)`:

- schedules desired alarms AlarmKit lacks;
- replaces held alarms whose fingerprint differs, or that have none;
- cancels held alarms that are not desired.

Pass `{ retain }` (the third argument) for alarms the caller still wants but must not schedule again, such as a one-off whose fire time has passed. If AlarmKit still holds one (it may be ringing, snoozed or counting down), it is left as it is instead of being cancelled.

It fails as a whole only when listing fails or `desired` repeats an id.
Individual schedule and cancel failures are reported per alarm.

## Server-to-device delivery

This plugin schedules locally. An app whose alarms live on a server has two
ways to get them onto the phone:

1. **A background (silent) push that wakes the app to schedule.**
2. **Reconciling to the server's list whenever the app runs.**

**Decision: reconcile on open, foreground and while visible. No background push.**

- iOS throttles silent pushes, does not deliver them after the user
  force-quits the app, and gives a woken app only a short budget. A Tauri app
  would also have to start its WebView in the background to run the
  reconcile. That is too unreliable to be the delivery path for an alarm.
- Alarms set from inside the app (ToneTempo's trainer chat) are created while
  the app is already in the foreground, so the next reconcile places them.
- iOS deletes an app's alarms on uninstall. A server-held stable UUID per alarm
  plus reconcile means the first open after a reinstall (signed in and
  authorized) rebuilds exactly the server's set, and cancels anything the
  server no longer lists.
- Limitation: a change made elsewhere (another device, the web) reaches a
  phone the next time the app runs. A background push can be added later as
  an extra trigger of the same reconcile, with no change to this contract.

## Tests

```bash
bun test                          # guest wire contract and reconcile
cargo test                        # Rust forwarding (macOS; Linux needs GTK dev libraries)
swift test --package-path ios     # spec decoding and fingerprint store (macOS)
```
