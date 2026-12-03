// AlarmKit itself, apart from Tauri: the plugin calls it, and an app that
// embeds no Tauri compiles this folder (with `AlarmKitCore` and `Shared`) into
// its own target and answers the same commands (ToneTempo's Native Shell app).
// In a package build the wire types and the metadata are modules; compiled
// into an app target they are that target's own.

#if canImport(AlarmKitCore)
import AlarmKitCore
#endif
#if canImport(AlarmKitShared)
import AlarmKitShared
#endif
import Foundation

#if canImport(AlarmKit)
import AlarmKit
import SwiftUI

@available(iOS 26.0, *)
public enum AlarmKitRuntime {
  private static var manager: AlarmManager { AlarmManager.shared }

  public static func authorization() -> AlarmAuthorizationName {
    name(manager.authorizationState)
  }

  public static func requestAuthorization() async -> Result<AuthorizationResponse, NativeErrorBody> {
    if manager.authorizationState != .notDetermined {
      return .success(AuthorizationResponse(authorization: authorization()))
    }
    do {
      return .success(AuthorizationResponse(authorization: name(try await manager.requestAuthorization())))
    } catch {
      NSLog("AlarmKitPlugin: authorization request failed")
      return .failure(.nativeFailure)
    }
  }

  public static func schedule(_ args: ScheduleAlarmArgs, store: AlarmFingerprintStore) async -> Result<AlarmIdResponse, NativeErrorBody> {
    guard manager.authorizationState == .authorized else { return .failure(.notAuthorized) }
    let spec = args.spec
    do {
      if try manager.alarms.contains(where: { $0.id == spec.id }) {
        try manager.cancel(id: spec.id)
        store.remove(spec.id)
      }
      _ = try await manager.schedule(id: spec.id, configuration: configuration(for: spec))
    } catch {
      NSLog("AlarmKitPlugin: schedule failed")
      return .failure(.nativeFailure)
    }
    store.set(args.fingerprint, for: spec.id)
    return .success(AlarmIdResponse(id: spec.id.alarmId))
  }

  public static func cancel(_ id: UUID, store: AlarmFingerprintStore) -> Result<AlarmIdResponse, NativeErrorBody> {
    do {
      guard try manager.alarms.contains(where: { $0.id == id }) else {
        store.remove(id)
        return .failure(.unknownId(id.alarmId))
      }
      try manager.cancel(id: id)
    } catch {
      NSLog("AlarmKitPlugin: cancel failed")
      return .failure(.nativeFailure)
    }
    store.remove(id)
    return .success(AlarmIdResponse(id: id.alarmId))
  }

  public static func list(store: AlarmFingerprintStore) -> Result<ListAlarmsResponse, NativeErrorBody> {
    do {
      let alarms = try manager.alarms
      store.prune(keeping: Set(alarms.map(\.id)))
      return .success(ListAlarmsResponse(alarms: alarms.map { alarm in
        ScheduledAlarmEntry(id: alarm.id.alarmId, state: name(alarm.state), fingerprint: store.fingerprint(for: alarm.id))
      }))
    } catch {
      NSLog("AlarmKitPlugin: list failed")
      return .failure(.nativeFailure)
    }
  }

  private static func name(_ state: AlarmManager.AuthorizationState) -> AlarmAuthorizationName {
    switch state {
    case .authorized: return .authorized
    case .denied: return .denied
    case .notDetermined: return .notDetermined
    @unknown default: return .denied
    }
  }

  private static func name(_ state: Alarm.State) -> AlarmStateName {
    switch state {
    case .scheduled: return .scheduled
    case .countdown: return .countdown
    case .paused: return .paused
    case .alerting: return .alerting
    @unknown default: return .scheduled
    }
  }

  private static func text(_ value: String) -> LocalizedStringResource {
    LocalizedStringResource(String.LocalizationValue(value))
  }

  private static func schedule(_ spec: AlarmScheduleSpec) -> Alarm.Schedule {
    switch spec {
    case .fixed(let date):
      return .fixed(date)
    case .relative(let hour, let minute, let weekdays):
      return .relative(Alarm.Schedule.Relative(
        time: Alarm.Schedule.Relative.Time(hour: hour, minute: minute),
        repeats: weekdays.isEmpty ? .never : .weekly(weekdays.map(localeWeekday))
      ))
    }
  }

  private static func localeWeekday(_ day: AlarmWeekdayName) -> Locale.Weekday {
    switch day {
    case .sunday: return .sunday
    case .monday: return .monday
    case .tuesday: return .tuesday
    case .wednesday: return .wednesday
    case .thursday: return .thursday
    case .friday: return .friday
    case .saturday: return .saturday
    }
  }

  static func configuration(for spec: AlarmSpecPayload) -> AlarmManager.AlarmConfiguration<AlarmKitPluginMetadata> {
    let stopButton = AlarmButton(text: text(spec.stopLabel), textColor: .white, systemImageName: "stop.fill")
    let alert: AlarmPresentation.Alert
    if let snooze = spec.snooze {
      alert = AlarmPresentation.Alert(
        title: text(spec.title),
        stopButton: stopButton,
        secondaryButton: AlarmButton(text: text(snooze.label), textColor: .white, systemImageName: "repeat"),
        secondaryButtonBehavior: .countdown
      )
    } else {
      alert = AlarmPresentation.Alert(title: text(spec.title), stopButton: stopButton)
    }

    let tint = spec.tint.map { Color(red: $0.red, green: $0.green, blue: $0.blue) } ?? Color.accentColor
    let postAlert = spec.snooze.map { TimeInterval($0.seconds) }

    switch spec.kind {
    case .alert(let alarmSchedule):
      let attributes = AlarmAttributes<AlarmKitPluginMetadata>(
        presentation: AlarmPresentation(alert: alert),
        metadata: AlarmKitPluginMetadata(presentation: spec.presentation),
        tintColor: tint
      )
      return AlarmManager.AlarmConfiguration(
        countdownDuration: postAlert.map { Alarm.CountdownDuration(preAlert: nil, postAlert: $0) },
        schedule: schedule(alarmSchedule),
        attributes: attributes
      )
    case .countdown(let durationSeconds, let presentation, let alarmSchedule):
      let attributes = AlarmAttributes<AlarmKitPluginMetadata>(
        presentation: AlarmPresentation(
          alert: alert,
          countdown: AlarmPresentation.Countdown(
            title: text(presentation.title),
            pauseButton: AlarmButton(text: text(presentation.pauseLabel), textColor: .white, systemImageName: "pause.fill")
          ),
          paused: AlarmPresentation.Paused(
            title: text(presentation.pausedTitle),
            resumeButton: AlarmButton(text: text(presentation.resumeLabel), textColor: .white, systemImageName: "play.fill")
          )
        ),
        metadata: AlarmKitPluginMetadata(presentation: spec.presentation),
        tintColor: tint
      )
      return AlarmManager.AlarmConfiguration(
        countdownDuration: Alarm.CountdownDuration(preAlert: TimeInterval(durationSeconds), postAlert: postAlert),
        schedule: alarmSchedule.map(schedule),
        attributes: attributes
      )
    }
  }
}
#endif
