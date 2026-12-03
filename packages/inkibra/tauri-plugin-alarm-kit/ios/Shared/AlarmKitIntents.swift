// Live Activity buttons for a counting-down or paused alarm. A
// `LiveActivityIntent` runs in the app's process, so this file must be compiled
// into the host app target as well as the widget extension (see
// AlarmKitPluginMetadata.swift).

#if canImport(AlarmKit)
import AlarmKit
import AppIntents
import Foundation

@available(iOS 26.0, *)
public struct AlarmKitPauseIntent: LiveActivityIntent {
  public static let title: LocalizedStringResource = "Pause alarm"

  @Parameter(title: "Alarm")
  public var alarmID: String

  public init() {}
  public init(alarmID: String) { self.alarmID = alarmID }

  public func perform() async throws -> some IntentResult {
    if let id = UUID(uuidString: alarmID) { try AlarmManager.shared.pause(id: id) }
    return .result()
  }
}

@available(iOS 26.0, *)
public struct AlarmKitResumeIntent: LiveActivityIntent {
  public static let title: LocalizedStringResource = "Resume alarm"

  @Parameter(title: "Alarm")
  public var alarmID: String

  public init() {}
  public init(alarmID: String) { self.alarmID = alarmID }

  public func perform() async throws -> some IntentResult {
    if let id = UUID(uuidString: alarmID) { try AlarmManager.shared.resume(id: id) }
    return .result()
  }
}

@available(iOS 26.0, *)
public struct AlarmKitStopIntent: LiveActivityIntent {
  public static let title: LocalizedStringResource = "Stop alarm"

  @Parameter(title: "Alarm")
  public var alarmID: String

  public init() {}
  public init(alarmID: String) { self.alarmID = alarmID }

  public func perform() async throws -> some IntentResult {
    if let id = UUID(uuidString: alarmID) { try AlarmManager.shared.stop(id: id) }
    return .result()
  }
}
#endif
