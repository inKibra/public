import Foundation

public enum AlarmAuthorizationName: String, Encodable, Sendable {
  case notDetermined, authorized, denied
}

public enum AlarmStateName: String, Encodable, Sendable {
  case scheduled, countdown, paused, alerting
}

public struct NativeErrorBody: Error, Encodable, Equatable, Sendable {
  public let code: String
  public let minimumIosVersion: String?
  public let id: String?

  public static let unsupportedOs = NativeErrorBody(code: "unsupportedOs", minimumIosVersion: "26.0", id: nil)
  public static let notAuthorized = NativeErrorBody(code: "notAuthorized", minimumIosVersion: nil, id: nil)
  public static let invalidSpec = NativeErrorBody(code: "invalidSpec", minimumIosVersion: nil, id: nil)
  public static let nativeFailure = NativeErrorBody(code: "nativeFailure", minimumIosVersion: nil, id: nil)
  public static func unknownId(_ id: String) -> NativeErrorBody {
    NativeErrorBody(code: "unknownId", minimumIosVersion: nil, id: id)
  }
}

public struct NativeFailureResponse: Encodable, Sendable {
  public let status = "error"
  public let error: NativeErrorBody

  public init(error: NativeErrorBody) { self.error = error }
}

public struct AuthorizationResponse: Encodable, Sendable {
  public let status = "ok"
  public let authorization: AlarmAuthorizationName

  public init(authorization: AlarmAuthorizationName) { self.authorization = authorization }
}

public struct AlarmIdResponse: Encodable, Sendable {
  public let status = "ok"
  public let id: String

  public init(id: String) { self.id = id }
}

public struct ScheduledAlarmEntry: Encodable, Equatable, Sendable {
  public let id: String
  public let state: AlarmStateName
  public let fingerprint: String?

  public init(id: String, state: AlarmStateName, fingerprint: String?) {
    self.id = id
    self.state = state
    self.fingerprint = fingerprint
  }
}

public struct ListAlarmsResponse: Encodable, Sendable {
  public let status = "ok"
  public let alarms: [ScheduledAlarmEntry]

  public init(alarms: [ScheduledAlarmEntry]) { self.alarms = alarms }
}

/// Per-alarm spec fingerprints. AlarmKit does not return an alarm's
/// presentation, so reconciliation compares these to detect changed specs.
/// Stored in the app's own defaults, which iOS removes with the app and its alarms.
public final class AlarmFingerprintStore: @unchecked Sendable {
  private let defaults: UserDefaults
  private let key: String
  private let lock = NSLock()

  public init(defaults: UserDefaults = .standard, key: String = "tauri-plugin-alarm-kit.fingerprints") {
    self.defaults = defaults
    self.key = key
  }

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  private var all: [String: String] {
    get { defaults.dictionary(forKey: key) as? [String: String] ?? [:] }
    set { defaults.set(newValue, forKey: key) }
  }

  public func fingerprint(for id: UUID) -> String? {
    locked { all[id.alarmId] }
  }

  public func set(_ fingerprint: String, for id: UUID) {
    locked { all[id.alarmId] = fingerprint }
  }

  public func remove(_ id: UUID) {
    locked { all[id.alarmId] = nil }
  }

  /// Drops fingerprints for alarms AlarmKit no longer holds (fired one-offs, system removals).
  public func prune(keeping ids: Set<UUID>) {
    locked {
      let kept = Set(ids.map(\.alarmId))
      all = all.filter { kept.contains($0.key) }
    }
  }
}
