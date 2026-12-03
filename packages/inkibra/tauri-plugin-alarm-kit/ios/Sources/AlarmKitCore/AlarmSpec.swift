import Foundation

// Native mirror of `alarm-spec.ts` / `native-wire.ts`. The guest SDK validates
// specs before invoking; this decoder re-checks the same constraints so a
// malformed payload resolves `invalidSpec` instead of reaching AlarmKit.

public enum AlarmWeekdayName: String, Codable, CaseIterable, Sendable {
  case sunday, monday, tuesday, wednesday, thursday, friday, saturday
}

public enum AlarmScheduleSpec: Equatable, Sendable {
  case fixed(Date)
  /// Wall-clock time in the device's current time zone. Empty weekdays fire once.
  case relative(hour: Int, minute: Int, weekdays: [AlarmWeekdayName])
}

public struct AlarmSnoozeSpec: Decodable, Equatable, Sendable {
  public let label: String
  public let seconds: Int
}

public struct AlarmCountdownPresentationSpec: Decodable, Equatable, Sendable {
  public let title: String
  public let pauseLabel: String
  public let pausedTitle: String
  public let resumeLabel: String
}

public enum AlarmKindSpec: Equatable, Sendable {
  case alert(schedule: AlarmScheduleSpec)
  case countdown(durationSeconds: Int, presentation: AlarmCountdownPresentationSpec, schedule: AlarmScheduleSpec?)
}

public struct AlarmSpecPayload: Equatable, Sendable {
  public let id: UUID
  public let title: String
  public let stopLabel: String
  public let snooze: AlarmSnoozeSpec?
  /// Red, green, blue in 0...1.
  public let tint: AlarmTint?
  /// Opaque Live Activity presentation, passed through to the alarm's metadata.
  public let presentation: String?
  public let kind: AlarmKindSpec
}

public struct AlarmTint: Equatable, Sendable {
  public let red: Double
  public let green: Double
  public let blue: Double

  public init?(hex: String) {
    guard hex.count == 7, hex.first == "#", let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
    red = Double((value >> 16) & 0xFF) / 255
    green = Double((value >> 8) & 0xFF) / 255
    blue = Double(value & 0xFF) / 255
  }
}

public struct AlarmSpecDecodingError: Error, Equatable {
  public let reason: String
}

private let labelLimit = 1...64
private let durationLimit = 1...86_400
private let presentationLimit = 16_384

private func label(_ value: String, _ field: String) throws -> String {
  guard labelLimit.contains(value.count) else { throw AlarmSpecDecodingError(reason: "\(field) length") }
  return value
}

private func parseInstant(_ value: String) -> Date? {
  let fractional = ISO8601DateFormatter()
  fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  if let date = fractional.date(from: value) { return date }
  let whole = ISO8601DateFormatter()
  whole.formatOptions = [.withInternetDateTime]
  return whole.date(from: value)
}

extension AlarmScheduleSpec: Decodable {
  private enum CodingKeys: String, CodingKey { case type, at, hour, minute, weekdays }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    switch try container.decode(String.self, forKey: .type) {
    case "fixed":
      guard let date = parseInstant(try container.decode(String.self, forKey: .at)) else {
        throw AlarmSpecDecodingError(reason: "schedule.at")
      }
      self = .fixed(date)
    case "relative":
      let hour = try container.decode(Int.self, forKey: .hour)
      let minute = try container.decode(Int.self, forKey: .minute)
      guard (0...23).contains(hour), (0...59).contains(minute) else {
        throw AlarmSpecDecodingError(reason: "schedule time")
      }
      let weekdays = try container.decode([AlarmWeekdayName].self, forKey: .weekdays)
      let ordered = AlarmWeekdayName.allCases.filter { weekdays.contains($0) }
      self = .relative(hour: hour, minute: minute, weekdays: ordered)
    default:
      throw AlarmSpecDecodingError(reason: "schedule.type")
    }
  }
}

extension AlarmSpecPayload: Decodable {
  private enum CodingKeys: String, CodingKey {
    case id, title, stopLabel, snooze, tintHex, kind, schedule, durationSeconds, countdown, presentation
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let rawId = try container.decode(String.self, forKey: .id)
    guard let id = UUID(uuidString: rawId), id.uuidString.lowercased() == rawId else {
      throw AlarmSpecDecodingError(reason: "id")
    }
    self.id = id
    title = try label(try container.decode(String.self, forKey: .title), "title")
    stopLabel = try label(try container.decode(String.self, forKey: .stopLabel), "stopLabel")
    let snooze = try container.decodeIfPresent(AlarmSnoozeSpec.self, forKey: .snooze)
    if let snooze {
      _ = try label(snooze.label, "snooze.label")
      guard durationLimit.contains(snooze.seconds) else { throw AlarmSpecDecodingError(reason: "snooze.seconds") }
    }
    self.snooze = snooze
    if let hex = try container.decodeIfPresent(String.self, forKey: .tintHex) {
      guard let tint = AlarmTint(hex: hex) else { throw AlarmSpecDecodingError(reason: "tintHex") }
      self.tint = tint
    } else {
      tint = nil
    }
    let presentation = try container.decodeIfPresent(String.self, forKey: .presentation)
    if let presentation, presentation.isEmpty || presentation.count > presentationLimit {
      throw AlarmSpecDecodingError(reason: "presentation length")
    }
    self.presentation = presentation
    switch try container.decode(String.self, forKey: .kind) {
    case "alert":
      kind = .alert(schedule: try container.decode(AlarmScheduleSpec.self, forKey: .schedule))
    case "countdown":
      let duration = try container.decode(Int.self, forKey: .durationSeconds)
      guard durationLimit.contains(duration) else { throw AlarmSpecDecodingError(reason: "durationSeconds") }
      let presentation = try container.decode(AlarmCountdownPresentationSpec.self, forKey: .countdown)
      for (value, field) in [
        (presentation.title, "countdown.title"),
        (presentation.pauseLabel, "countdown.pauseLabel"),
        (presentation.pausedTitle, "countdown.pausedTitle"),
        (presentation.resumeLabel, "countdown.resumeLabel"),
      ] {
        _ = try label(value, field)
      }
      kind = .countdown(
        durationSeconds: duration,
        presentation: presentation,
        schedule: try container.decodeIfPresent(AlarmScheduleSpec.self, forKey: .schedule)
      )
    default:
      throw AlarmSpecDecodingError(reason: "kind")
    }
  }
}

public struct ScheduleAlarmArgs: Decodable, Sendable {
  public let spec: AlarmSpecPayload
  public let fingerprint: String
}

public struct CancelAlarmArgs: Decodable, Sendable {
  public let id: String

  public var uuid: UUID? {
    guard let uuid = UUID(uuidString: id), uuid.uuidString.lowercased() == id else { return nil }
    return uuid
  }
}

public extension UUID {
  /// The lowercase form the guest SDK uses for alarm ids.
  var alarmId: String { uuidString.lowercased() }
}
