// Voltra's native runtime, apart from Tauri: Live Activities (availability,
// start, update, end), mutable widget state, and the push-token relay. The
// plugin's commands call it; an app without Tauri compiles this file (with
// `LiveActivityStateEncoder.swift` and `VoltraTokenRelayCore`) into its own
// target and answers the same commands (ToneTempo's Native Shell app). In a
// package build the relay core is a module; compiled into an app target it is
// that target's own.

import Compression
import Foundation
#if canImport(VoltraTokenRelayCore)
import VoltraTokenRelayCore
#endif

#if canImport(WidgetKit)
import WidgetKit
#endif

#if canImport(ActivityKit)
import ActivityKit
#endif

struct NativeEncodeLiveActivityStateSuccessResponse: Encodable, Sendable { let status: String; let uiJsonData: String }
struct LiveActivityCommandResponse: Codable, Sendable { let activityId: String }
struct NativeLiveActivitySuccessResponse: Encodable, Sendable { let status: String; let activityId: String }
struct NativeLiveActivityFailureResponse: Encodable, Sendable { let status: String; let error: VoltraLiveActivityError }
struct LiveActivityAvailabilityResponse: Codable, Sendable {
  let available: Bool
  let unavailableReason: VoltraLiveActivityError?

  static func available() -> LiveActivityAvailabilityResponse {
    LiveActivityAvailabilityResponse(available: true, unavailableReason: nil)
  }

  static func unavailable(_ reason: VoltraLiveActivityError) -> LiveActivityAvailabilityResponse {
    LiveActivityAvailabilityResponse(available: false, unavailableReason: reason)
  }
}
struct NativeLiveActivityAvailabilitySuccessResponse: Encodable, Sendable { let status: String; let available: Bool; let unavailableReason: VoltraLiveActivityError? }
struct WidgetStorageKeys: Codable, Equatable, Sendable { let widgetJson: String; let widgetDeepLinkUrl: String }
struct WidgetStateCommandResponse: Codable, Equatable, Sendable { let widgetId: String; let storageKeys: WidgetStorageKeys; let appGroupIdentifier: String; let reloadedKind: String }
struct NativeWidgetStateSuccessResponse: Encodable, Sendable { let status: String; let widgetId: String; let storageKeys: WidgetStorageKeys; let appGroupIdentifier: String; let reloadedKind: String }

enum LiveActivityAvailabilityNativeResult: Sendable {
  case success(LiveActivityAvailabilityResponse)
  case failure(VoltraLiveActivityError)
}

enum LiveActivityNativeResult: Sendable {
  case success(LiveActivityCommandResponse)
  case failure(VoltraLiveActivityError)
}

enum WidgetStateNativeResult: Sendable {
  case success(WidgetStateCommandResponse)
  case failure(VoltraLiveActivityError)
}

struct LiveActivityAvailabilityOwnerArgs: Decodable, Sendable { let `type`: String }
struct LiveActivityAvailabilityArgs: Decodable, Sendable { let owner: LiveActivityAvailabilityOwnerArgs }
struct EncodeLiveActivityStateArgs: Decodable, Sendable { let uiJsonData: String }
struct LiveActivityStateArgs: Decodable, Sendable { let uiJsonData: String }
struct StartLiveActivityArgs: Decodable, Sendable { let activityName: String; let state: LiveActivityStateArgs; let deepLinkUrl: String?; let staleDateMillis: Int64?; let relevanceScore: Double? }
struct UpdateLiveActivityArgs: Decodable, Sendable { let activityId: String; let state: LiveActivityStateArgs; let staleDateMillis: Int64?; let relevanceScore: Double? }
struct EndLiveActivityArgs: Decodable, Sendable { let activityId: String; let state: LiveActivityStateArgs; let dismissalPolicy: LiveActivityDismissalPolicyArgs?; let staleDateMillis: Int64?; let relevanceScore: Double? }
struct SetWidgetStateArgs: Decodable, Sendable {
  let widgetId: String
  let state: LiveActivityStateArgs
  let deepLinkUrl: String?
  /// States the widget turns to by itself at their times, with the app closed.
  let later: [WidgetLaterStateArgs]?
  init(widgetId: String, state: LiveActivityStateArgs, deepLinkUrl: String?, later: [WidgetLaterStateArgs]? = nil) {
    self.widgetId = widgetId
    self.state = state
    self.deepLinkUrl = deepLinkUrl
    self.later = later
  }
}
struct WidgetLaterStateArgs: Decodable, Sendable { let atMillis: Int64; let state: LiveActivityStateArgs }

enum LiveActivityDismissalPolicyArgs: Decodable, Equatable, Sendable {
  case `default`
  case immediate
  case afterDateMillis(Int64)

  private enum CodingKeys: String, CodingKey { case afterDateMillis }

  init(from decoder: Decoder) throws {
    if let value = try? decoder.singleValueContainer().decode(String.self) {
      switch value {
      case "default": self = .default
      case "immediate": self = .immediate
      default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "unknown dismissal policy"))
      }
      return
    }
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self = .afterDateMillis(try container.decode(Int64.self, forKey: .afterDateMillis))
  }
}

struct LiveActivityPayloadValidator: Sendable {
  let maxEncodedBytes: Int
  let maxDecodedBytes: Int

  init(maxEncodedBytes: Int = 64 * 1024, maxDecodedBytes: Int = 512 * 1024) {
    self.maxEncodedBytes = maxEncodedBytes
    self.maxDecodedBytes = maxDecodedBytes
  }

  func validate(uiJsonData: String) -> VoltraLiveActivityError? {
    guard let encoded = uiJsonData.data(using: .utf8), encoded.count <= maxEncodedBytes else {
      return VoltraLiveActivityError(code: .malformedState, message: "live activity state exceeds encoded payload budget")
    }
    guard let compressed = Data(base64Encoded: uiJsonData) else {
      return VoltraLiveActivityError(code: .malformedState, message: "live activity state is not base64")
    }
    guard let decoded = brotliDecode(compressed) else {
      return VoltraLiveActivityError(code: .malformedState, message: "live activity state is not Brotli-compressed data")
    }
    guard decoded.count <= maxDecodedBytes else {
      return VoltraLiveActivityError(code: .malformedState, message: "live activity state exceeds decoded payload budget")
    }
    guard let text = String(data: decoded, encoding: .utf8), let jsonData = text.data(using: .utf8) else {
      return VoltraLiveActivityError(code: .malformedState, message: "live activity state is not UTF-8")
    }
    do {
      let root = try JSONSerialization.jsonObject(with: jsonData, options: [.fragmentsAllowed])
      guard root is [String: Any] || root is [Any] else {
        return VoltraLiveActivityError(code: .malformedState, message: "live activity state JSON root must be an object or array")
      }
      return nil
    } catch {
      return VoltraLiveActivityError(code: .malformedState, message: "live activity state is not valid JSON")
    }
  }

  private func brotliDecode(_ input: Data) -> Data? {
    var capacity = Swift.min(maxDecodedBytes, Swift.max(4096, input.count * 8))
    while capacity <= maxDecodedBytes {
      var output = Data(count: capacity)
      let decodedCount = input.withUnsafeBytes { inputBuffer in
        output.withUnsafeMutableBytes { outputBuffer in
          compression_decode_buffer(
            outputBuffer.bindMemory(to: UInt8.self).baseAddress!,
            capacity,
            inputBuffer.bindMemory(to: UInt8.self).baseAddress!,
            input.count,
            nil,
            COMPRESSION_BROTLI
          )
        }
      }
      if decodedCount > 0 {
        output.count = decodedCount
        return output
      }
      if capacity == maxDecodedBytes { break }
      capacity = Swift.min(maxDecodedBytes, capacity * 2)
    }
    return nil
  }
}

struct VoltraWidgetStateValidator: Sendable {
  let maxEncodedBytes: Int
  init(maxEncodedBytes: Int = 512 * 1024) { self.maxEncodedBytes = maxEncodedBytes }

  func validate(uiJsonData: String) -> VoltraLiveActivityError? {
    guard let data = uiJsonData.data(using: .utf8), data.count <= maxEncodedBytes else {
      return VoltraLiveActivityError(code: .malformedState, message: "widget state exceeds payload budget")
    }
    do {
      let root = try JSONSerialization.jsonObject(with: data, options: [])
      guard let object = root as? [String: Any] else {
        return VoltraLiveActivityError(code: .malformedState, message: "widget state JSON root must be an object")
      }
      guard object["systemSmall"] != nil || object["systemMedium"] != nil || object["systemLarge"] != nil || object["systemExtraLarge"] != nil || object["accessoryRectangular"] != nil || object["accessoryCircular"] != nil || object["accessoryInline"] != nil else {
        return VoltraLiveActivityError(code: .malformedState, message: "widget state must contain at least one WidgetFamily payload")
      }
      return nil
    } catch {
      return VoltraLiveActivityError(code: .malformedState, message: "widget state is not valid JSON")
    }
  }
}

struct VoltraWidgetStateRuntime: Sendable {
  let validator: VoltraWidgetStateValidator
  let appGroupIdentifier: String
  let allowedWidgetIds: Set<String>

  init(validator: VoltraWidgetStateValidator = VoltraWidgetStateValidator(), appGroupIdentifier: String = VoltraWidgetStorageContract.appGroupIdentifier, allowedWidgetIds: Set<String> = VoltraWidgetStorageContract.allowedWidgetIds) {
    self.validator = validator
    self.appGroupIdentifier = appGroupIdentifier
    self.allowedWidgetIds = allowedWidgetIds
  }

  func setState(_ request: SetWidgetStateArgs) -> WidgetStateNativeResult {
    guard allowedWidgetIds.contains(request.widgetId) else {
      return .failure(VoltraLiveActivityError(code: .unknownWidget, message: "unknown Voltra widget ID", widgetId: request.widgetId))
    }
    if let error = validator.validate(uiJsonData: request.state.uiJsonData) { return .failure(error) }
    for later in request.later ?? [] {
      if let error = validator.validate(uiJsonData: later.state.uiJsonData) { return .failure(error) }
    }
    guard !appGroupIdentifier.isEmpty else {
      return .failure(VoltraLiveActivityError(code: .missingAppGroup, message: "Voltra App Group identifier is not configured"))
    }
    #if os(iOS) && canImport(WidgetKit)
    guard #available(iOS 14.0, *) else {
      return .failure(VoltraLiveActivityError(code: .unsupportedOs, message: "mutable Voltra widgets require iOS 14.0", minimumIosVersion: "14.0"))
    }
    #else
    return .failure(VoltraLiveActivityError(code: .unsupportedOs, message: "mutable Voltra widgets require iOS 14.0", minimumIosVersion: "14.0"))
    #endif
    guard let defaults = UserDefaults(suiteName: appGroupIdentifier) else {
      return .failure(VoltraLiveActivityError(code: .storageFailure, message: "unable to open Voltra App Group UserDefaults", nativeCode: appGroupIdentifier))
    }
    let storageKeys = WidgetStorageKeys(
      widgetJson: VoltraWidgetStorageContract.widgetJson(request.widgetId),
      widgetDeepLinkUrl: VoltraWidgetStorageContract.widgetDeepLinkUrl(request.widgetId)
    )
    defaults.set(request.state.uiJsonData, forKey: storageKeys.widgetJson)
    if let deepLinkUrl = request.deepLinkUrl { defaults.set(deepLinkUrl, forKey: storageKeys.widgetDeepLinkUrl) } else { defaults.removeObject(forKey: storageKeys.widgetDeepLinkUrl) }
    // The widget reads a timeline before the single state, so a write without
    // later states clears the one before; with them, the state now comes first.
    let timelineKey = VoltraWidgetStorageContract.widgetTimeline(request.widgetId)
    if let later = request.later, !later.isEmpty {
      var entries: [[String: Any]] = [timelineEntry(atMillis: Int64(Date().timeIntervalSince1970 * 1000), uiJsonData: request.state.uiJsonData, deepLinkUrl: request.deepLinkUrl)]
      entries += later.map { timelineEntry(atMillis: $0.atMillis, uiJsonData: $0.state.uiJsonData, deepLinkUrl: request.deepLinkUrl) }
      guard let data = try? JSONSerialization.data(withJSONObject: ["entries": entries]), let timeline = String(data: data, encoding: .utf8) else {
        return .failure(VoltraLiveActivityError(code: .storageFailure, message: "unable to encode the Voltra widget timeline", widgetId: request.widgetId))
      }
      defaults.set(timeline, forKey: timelineKey)
    } else {
      defaults.removeObject(forKey: timelineKey)
    }
    // No synchronize(): Apple deprecates it, and with an App Group it can
    // return false after a write that succeeded (cfprefsd's "kCFPreferencesAnyUser
    // with a container" notice). Treated as a failure, it skipped the reload
    // below, so the widget never redrew (seen on an iPhone, November 22).
    let kind = VoltraWidgetStorageContract.widgetKindPrefix + request.widgetId
    #if os(iOS) && canImport(WidgetKit)
    WidgetCenter.shared.reloadTimelines(ofKind: kind)
    #endif
    return .success(WidgetStateCommandResponse(widgetId: request.widgetId, storageKeys: storageKeys, appGroupIdentifier: appGroupIdentifier, reloadedKind: kind))
  }

  /// One entry as the widget extension reads it (`VoltraHomeWidgetStore.readTimeline`).
  private func timelineEntry(atMillis: Int64, uiJsonData: String, deepLinkUrl: String?) -> [String: Any] {
    var entry: [String: Any] = ["date": NSNumber(value: atMillis), "json": uiJsonData]
    if let deepLinkUrl { entry["deepLinkUrl"] = deepLinkUrl }
    return entry
  }
}

actor LiveActivityCommandRuntime {
  private let validator: LiveActivityPayloadValidator
  private let encoder: LiveActivityStateEncoder

  init(validator: LiveActivityPayloadValidator = LiveActivityPayloadValidator(), encoder: LiveActivityStateEncoder = LiveActivityStateEncoder()) {
    self.validator = validator
    self.encoder = encoder
  }

  func availability(_ request: LiveActivityAvailabilityArgs) -> LiveActivityAvailabilityNativeResult {
    _ = request.owner.`type`
    #if os(iOS) && canImport(ActivityKit)
    if #available(iOS 17.2, *) { return .success(ActivityKitLiveActivityController.availability()) }
    #endif
    return .success(LiveActivityAvailabilityResponse.unavailable(VoltraLiveActivityError(code: .unsupportedOs, message: "live activities require iOS 17.2", minimumIosVersion: "17.2")))
  }

  func encode(_ request: EncodeLiveActivityStateArgs) -> EncodeLiveActivityStateNativeResult {
    encoder.encode(uiJsonData: request.uiJsonData)
  }

  func start(_ request: StartLiveActivityArgs) async -> LiveActivityNativeResult {
    if let error = validator.validate(uiJsonData: request.state.uiJsonData) { return .failure(error) }
    #if os(iOS) && canImport(ActivityKit)
    if #available(iOS 17.2, *) { return await ActivityKitLiveActivityController.start(request) }
    #endif
    return .failure(VoltraLiveActivityError(code: .unsupportedOs, message: "live activities require iOS 17.2", minimumIosVersion: "17.2"))
  }

  func update(_ request: UpdateLiveActivityArgs) async -> LiveActivityNativeResult {
    if let error = validator.validate(uiJsonData: request.state.uiJsonData) { return .failure(error) }
    #if os(iOS) && canImport(ActivityKit)
    if #available(iOS 17.2, *) { return await ActivityKitLiveActivityController.update(request) }
    #endif
    return .failure(VoltraLiveActivityError(code: .unsupportedOs, message: "live activities require iOS 17.2", minimumIosVersion: "17.2"))
  }

  func end(_ request: EndLiveActivityArgs) async -> LiveActivityNativeResult {
    if let error = validator.validate(uiJsonData: request.state.uiJsonData) { return .failure(error) }
    #if os(iOS) && canImport(ActivityKit)
    if #available(iOS 17.2, *) { return await ActivityKitLiveActivityController.end(request) }
    #endif
    return .failure(VoltraLiveActivityError(code: .unsupportedOs, message: "live activities require iOS 17.2", minimumIosVersion: "17.2"))
  }
}

public protocol LiveActivityEnablementSource: Sendable {
  var currentEnabled: Bool { get }
  func enablementUpdates() -> AsyncStream<Bool>
}

public struct StaticLiveActivityEnablementSource: LiveActivityEnablementSource {
  public let currentEnabled: Bool
  public init(currentEnabled: Bool) { self.currentEnabled = currentEnabled }
  public func enablementUpdates() -> AsyncStream<Bool> { AsyncStream { continuation in continuation.yield(currentEnabled) } }
}

public struct LiveActivityCorrelation: Sendable {
  public let expectedDeepLinkURLString: String
  public init(expectedDeepLinkURLString: String) { self.expectedDeepLinkURLString = expectedDeepLinkURLString }
  public func matches(deepLinkURLString: String?) -> Bool { deepLinkURLString == expectedDeepLinkURLString }
}

final class RelaySupervisor: @unchecked Sendable {
  private let lock = NSLock()
  private var runtime: LiveActivityTokenRelayRuntime?
  private var enablementTask: Task<Void, Never>?
  private var enablementGeneration = 0
  private var stopped = false

  func startIfPossible() {
    let logger = RelayOSLogger()
    guard let config = Self.readConfig(logger: logger) else { return }
    lock.lock()
    guard !stopped, enablementTask == nil else { lock.unlock(); logger.log(.debug, TokenRelayLogFields(message: "native relay already started")); return }
    #if os(iOS) && canImport(ActivityKit)
    if #available(iOS 17.2, *) {
      enablementGeneration += 1
      let generation = enablementGeneration
      let source = ActivityKitAuthorizationEnablementSource()
      enablementTask = Task { [weak self] in await self?.runEnablement(generation: generation, source: source, config: config, logger: logger) }
      lock.unlock()
    } else {
      lock.unlock(); logger.log(.info, TokenRelayLogFields(message: "ActivityKit token relay requires iOS 17.2"))
    }
    #else
    lock.unlock(); logger.log(.info, TokenRelayLogFields(message: "ActivityKit token relay unsupported on this platform"))
    #endif
  }

  func cancel() {
    lock.lock()
    stopped = true
    let task = enablementTask; enablementTask = nil
    let runtime = runtime; self.runtime = nil
    lock.unlock()
    task?.cancel(); runtime?.cancel()
  }

  private func runEnablement(generation: Int, source: LiveActivityEnablementSource, config: LiveActivityTokenRelayConfig, logger: TokenRelayLogger) async {
    apply(enabled: source.currentEnabled, config: config, logger: logger)
    for await enabled in source.enablementUpdates() {
      if Task.isCancelled { clearEnablementTask(generation: generation); return }
      apply(enabled: enabled, config: config, logger: logger)
    }
    if !Task.isCancelled {
      logger.log(.error, TokenRelayLogFields(message: "live activity authorization updates ended unexpectedly"))
      stopRuntime(logger: logger, message: "live activity authorization updates ended; relay stopped")
    }
    clearEnablementTask(generation: generation)
  }

  private func clearEnablementTask(generation: Int) {
    lock.lock()
    if enablementGeneration == generation {
      enablementTask = nil
    }
    lock.unlock()
  }

  private func apply(enabled: Bool, config: LiveActivityTokenRelayConfig, logger: TokenRelayLogger) {
    if enabled { startRuntime(config: config, logger: logger) } else { stopRuntime(logger: logger, message: "live activities disabled by authorization") }
  }

  private func startRuntime(config: LiveActivityTokenRelayConfig, logger: TokenRelayLogger) {
    lock.lock()
    guard !stopped, runtime == nil else { lock.unlock(); return }
    #if os(iOS) && canImport(ActivityKit)
    if #available(iOS 17.2, *) {
      let runtime = LiveActivityTokenRelayRuntime(config: config, source: ActivityKitTokenObservationSource(correlation: LiveActivityCorrelation(expectedDeepLinkURLString: config.runDeepLinkURLString), logger: logger), transport: URLSessionTokenRelayHTTPTransport(), sleeper: TaskTokenRelaySleeper(), logger: logger)
      self.runtime = runtime
      lock.unlock()
      runtime.start()
    } else { lock.unlock() }
    #else
    lock.unlock()
    #endif
  }

  private func stopRuntime(logger: TokenRelayLogger, message: String) {
    lock.lock(); let runtime = runtime; self.runtime = nil; lock.unlock()
    runtime?.cancel(); logger.log(.info, TokenRelayLogFields(message: message))
  }

  private static func readConfig(logger: TokenRelayLogger) -> LiveActivityTokenRelayConfig? {
    let env = ProcessInfo.processInfo.environment
    guard let server = nonEmpty(env["VOLTRA_PROOF_SERVER_URL"]), let serverURL = URL(string: server) else { logger.log(.info, TokenRelayLogFields(message: "token relay disabled: missing proof server url")); return nil }
    guard let runID = nonEmpty(env["VOLTRA_PROOF_RUN_ID"]) else { logger.log(.info, TokenRelayLogFields(message: "token relay disabled: missing proof run id")); return nil }
    guard let bearer = nonEmpty(env["VOLTRA_PROOF_BEARER_SECRET"]) else { logger.log(.info, TokenRelayLogFields(message: "token relay disabled: missing bearer secret")); return nil }
    guard let deepLinkScheme = configuredValue(env: env, envKey: "VOLTRA_TOKEN_RELAY_DEEP_LINK_SCHEME", infoKey: "Voltra_TokenRelayDeepLinkScheme") else { logger.log(.info, TokenRelayLogFields(message: "token relay disabled: missing Voltra_TokenRelayDeepLinkScheme")); return nil }
    guard let deepLinkHost = configuredValue(env: env, envKey: "VOLTRA_TOKEN_RELAY_DEEP_LINK_HOST", infoKey: "Voltra_TokenRelayDeepLinkHost") else { logger.log(.info, TokenRelayLogFields(message: "token relay disabled: missing Voltra_TokenRelayDeepLinkHost")); return nil }
    do { return try LiveActivityTokenRelayConfig.validated(proofServerURL: serverURL, runID: runID, bearerSecret: bearer, deepLinkScheme: deepLinkScheme, deepLinkHost: deepLinkHost) }
    catch TokenRelayConfigError.insecureProofServerURL { logger.log(.error, TokenRelayLogFields(message: "VOLTRA_PROOF_SERVER_URL must use HTTPS except strict loopback HTTP")); return nil }
    catch TokenRelayConfigError.invalidProofServerURL { logger.log(.error, TokenRelayLogFields(message: "VOLTRA_PROOF_SERVER_URL must be a valid base URL without credentials, query, fragment, or empty host")); return nil }
    catch TokenRelayConfigError.invalidRunID { logger.log(.error, TokenRelayLogFields(message: "VOLTRA_PROOF_RUN_ID must be a generated voltra-run UUID")); return nil }
    catch TokenRelayConfigError.missingRunID { logger.log(.error, TokenRelayLogFields(message: "VOLTRA_PROOF_RUN_ID is required")); return nil }
    catch TokenRelayConfigError.missingBearerSecret { logger.log(.error, TokenRelayLogFields(message: "VOLTRA_PROOF_BEARER_SECRET is required")); return nil }
    catch TokenRelayConfigError.missingDeepLinkScheme { logger.log(.error, TokenRelayLogFields(message: "Voltra_TokenRelayDeepLinkScheme is required")); return nil }
    catch TokenRelayConfigError.missingDeepLinkHost { logger.log(.error, TokenRelayLogFields(message: "Voltra_TokenRelayDeepLinkHost is required")); return nil }
    catch { logger.log(.error, TokenRelayLogFields(message: "token relay native configuration is invalid")); return nil }
  }
  private static func nonEmpty(_ value: String?) -> String? { guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }; return trimmed }
  fileprivate static func currentRunDeepLinkURLString() -> String? {
    let env = ProcessInfo.processInfo.environment
    guard let deepLinkScheme = configuredValue(env: env, envKey: "VOLTRA_TOKEN_RELAY_DEEP_LINK_SCHEME", infoKey: "Voltra_TokenRelayDeepLinkScheme"),
      let deepLinkHost = configuredValue(env: env, envKey: "VOLTRA_TOKEN_RELAY_DEEP_LINK_HOST", infoKey: "Voltra_TokenRelayDeepLinkHost") else { return nil }
    return "\(deepLinkScheme)://\(deepLinkHost)"
  }

  private static func configuredValue(env: [String: String], envKey: String, infoKey: String) -> String? {
    nonEmpty(env[envKey]) ?? nonEmpty(Bundle.main.object(forInfoDictionaryKey: infoKey) as? String)
  }
}

private struct RelayOSLogger: TokenRelayLogger {
  func log(_ level: TokenRelayLogLevel, _ fields: TokenRelayLogFields) {
    var parts = ["[voltra]", level.rawValue, fields.message]
    if let kind = fields.kind { parts.append("kind=\(kind.rawValue)") }
    if let tokenHash = fields.tokenHash { parts.append("hash=\(tokenHash)") }
    if let statusCode = fields.statusCode { parts.append("status=\(statusCode)") }
    NSLog("%@", parts.joined(separator: " "))
  }
}

#if os(iOS) && canImport(ActivityKit)

@available(iOS 17.2, *)
private enum ActivityKitLiveActivityController {
  static func availability() -> LiveActivityAvailabilityResponse {
    if ActivityAuthorizationInfo().areActivitiesEnabled {
      return LiveActivityAvailabilityResponse.available()
    }
    return LiveActivityAvailabilityResponse.unavailable(VoltraLiveActivityError(code: .deniedAuthorization, message: "live activities are disabled"))
  }

  static func start(_ request: StartLiveActivityArgs) async -> LiveActivityNativeResult {
    guard ActivityAuthorizationInfo().areActivitiesEnabled else {
      return .failure(VoltraLiveActivityError(code: .deniedAuthorization, message: "live activities are disabled"))
    }
    do {
      let attributes = VoltraAttributes(name: request.activityName, deepLinkUrl: request.deepLinkUrl ?? RelaySupervisor.currentRunDeepLinkURLString())
      let content = ActivityContent(state: VoltraAttributes.ContentState(uiJsonData: request.state.uiJsonData), staleDate: date(from: request.staleDateMillis))
      #if targetEnvironment(simulator)
      let activity = try Activity<VoltraAttributes>.request(attributes: attributes, content: content, pushType: nil)
      #else
      let activity = try Activity<VoltraAttributes>.request(attributes: attributes, content: content, pushType: .token)
      #endif
      return .success(LiveActivityCommandResponse(activityId: activity.id))
    } catch {
      return .failure(VoltraLiveActivityError(code: .nativeFailure, message: "ActivityKit failed to start live activity: \(error.localizedDescription)"))
    }
  }

  static func update(_ request: UpdateLiveActivityArgs) async -> LiveActivityNativeResult {
    guard let activity = activity(id: request.activityId) else {
      return .failure(VoltraLiveActivityError(code: .unknownId, message: "live activity id was not found", activityId: request.activityId))
    }
    let content = ActivityContent(state: VoltraAttributes.ContentState(uiJsonData: request.state.uiJsonData), staleDate: date(from: request.staleDateMillis))
    await activity.update(content)
    return .success(LiveActivityCommandResponse(activityId: activity.id))
  }

  static func end(_ request: EndLiveActivityArgs) async -> LiveActivityNativeResult {
    guard let activity = activity(id: request.activityId) else {
      return .failure(VoltraLiveActivityError(code: .unknownId, message: "live activity id was not found", activityId: request.activityId))
    }
    let content = ActivityContent(state: VoltraAttributes.ContentState(uiJsonData: request.state.uiJsonData), staleDate: date(from: request.staleDateMillis))
    await activity.end(content, dismissalPolicy: dismissalPolicy(request.dismissalPolicy))
    return .success(LiveActivityCommandResponse(activityId: activity.id))
  }

  private static func activity(id: String) -> Activity<VoltraAttributes>? {
    Activity<VoltraAttributes>.activities.first { $0.id == id }
  }

  private static func date(from millis: Int64?) -> Date? {
    millis.map { Date(timeIntervalSince1970: TimeInterval($0) / 1000.0) }
  }

  private static func dismissalPolicy(_ policy: LiveActivityDismissalPolicyArgs?) -> ActivityUIDismissalPolicy {
    switch policy {
    case .none, .some(.default): return .default
    case .some(.immediate): return .immediate
    case .some(.afterDateMillis(let millis)): return .after(date(from: millis) ?? Date())
    }
  }
}

@available(iOS 17.2, *)
private struct ActivityKitAuthorizationEnablementSource: LiveActivityEnablementSource {
  var currentEnabled: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }
  func enablementUpdates() -> AsyncStream<Bool> {
    AsyncStream { continuation in
      let task = Task {
        for await enabled in ActivityAuthorizationInfo().activityEnablementUpdates { continuation.yield(enabled) }
        continuation.finish()
      }
      continuation.onTermination = { _ in task.cancel() }
    }
  }
}

@available(iOS 17.2, *)
private final class ActivityKitTokenObservationSource: TokenRelayObservationSource, @unchecked Sendable {
  private struct ActivityGeneration { let generation: Int; let tasks: [Task<Void, Never>] }
  private let correlation: LiveActivityCorrelation
  private let logger: TokenRelayLogger
  private let lock = NSLock()
  private var continuation: AsyncStream<TokenRelayEvent>.Continuation?
  private var supervisorTasks: [Task<Void, Never>] = []
  private var activityTasks: [String: ActivityGeneration] = [:]
  private var nextGeneration = 0
  private var cancelled = false

  init(correlation: LiveActivityCorrelation, logger: TokenRelayLogger) { self.correlation = correlation; self.logger = logger }

  func events() -> AsyncStream<TokenRelayEvent> {
    AsyncStream { continuation in
      lock.lock()
      if self.cancelled { lock.unlock(); continuation.finish(); return }
      if self.continuation == nil { self.continuation = continuation; startLocked() }
      lock.unlock()
      continuation.onTermination = { [weak self] _ in self?.cancel() }
    }
  }

  func cancel() {
    lock.lock(); cancelled = true; let continuation = continuation; self.continuation = nil; let supervisorTasks = supervisorTasks; self.supervisorTasks.removeAll(); let activityTasks = activityTasks.values.flatMap(\.tasks); self.activityTasks.removeAll(); lock.unlock()
    supervisorTasks.forEach { $0.cancel() }; activityTasks.forEach { $0.cancel() }; continuation?.finish()
  }

  private func startLocked() {
    supervisorTasks.append(Task { [weak self] in await self?.runPushToStartObserver() })
    supervisorTasks.append(Task { [weak self] in guard let self else { return }; for activity in Activity<VoltraAttributes>.activities { self.attach(activity) }; self.sourceEnded("bootstrap activities enumeration completed", level: TokenRelayLogLevel.debug) })
    supervisorTasks.append(Task { [weak self] in await self?.runActivityUpdatesObserver() })
    logger.log(.info, TokenRelayLogFields(message: "ActivityKit observers started"))
  }

  private func runPushToStartObserver() async {
    var delay: UInt64 = 500_000_000
    while !Task.isCancelled && !self.isCancelled {
      for await token in Activity<VoltraAttributes>.pushToStartTokenUpdates {
        if Task.isCancelled || self.isCancelled { return }
        delay = 500_000_000
        yield(TokenRelayEvent(kind: .pushToStart, token: token))
      }
      if Task.isCancelled || self.isCancelled { return }
      sourceEnded("push-to-start token updates ended unexpectedly; restarting observer", level: TokenRelayLogLevel.error)
      do { try await Task.sleep(nanoseconds: delay) } catch { return }
      delay = delay.saturatingDoubled(cappedAt: 30_000_000_000)
    }
  }

  private func runActivityUpdatesObserver() async {
    var delay: UInt64 = 500_000_000
    while !Task.isCancelled && !self.isCancelled {
      for await activity in Activity<VoltraAttributes>.activityUpdates {
        if Task.isCancelled || self.isCancelled { return }
        delay = 500_000_000
        attach(activity)
      }
      if Task.isCancelled || self.isCancelled { return }
      sourceEnded("activity updates ended unexpectedly; restarting observer", level: TokenRelayLogLevel.error)
      do { try await Task.sleep(nanoseconds: delay) } catch { return }
      delay = delay.saturatingDoubled(cappedAt: 30_000_000_000)
    }
  }

  private var isCancelled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancelled
  }

  private func attach(_ activity: Activity<VoltraAttributes>) {
    let id = activity.id
    guard correlation.matches(deepLinkURLString: activity.attributes.deepLinkUrl) else { logger.log(.debug, TokenRelayLogFields(message: "ignored activity from another proof run")); return }
    lock.lock()
    if cancelled { lock.unlock(); return }
    if activityTasks[id] != nil {
      lock.unlock()
      if let token = activity.pushToken { yield(TokenRelayEvent(kind: .activityUpdate, token: token, activityID: id)) }
      return
    }
    nextGeneration += 1
    let generation = nextGeneration
    activityTasks[id] = ActivityGeneration(generation: generation, tasks: [])
    lock.unlock()
    let tokenTask = Task { [weak self, activity] in
      guard let self else { return }
      await self.runActivityPushTokenObserver(activity: activity, activityID: id, generation: generation)
    }
    let stateTask = Task { [weak self, activity] in
      guard let self else { return }
      await self.runActivityStateObserver(activity: activity, activityID: id, generation: generation)
    }
    lock.lock()
    if cancelled || activityTasks[id]?.generation != generation {
      lock.unlock()
      tokenTask.cancel()
      stateTask.cancel()
      return
    }
    activityTasks[id] = ActivityGeneration(generation: generation, tasks: [tokenTask, stateTask])
    lock.unlock()
  }

  private func runActivityPushTokenObserver(activity: Activity<VoltraAttributes>, activityID: String, generation: Int) async {
    if let token = activity.pushToken {
      if Task.isCancelled || !isCurrentGeneration(activityID: activityID, generation: generation) { return }
      yield(TokenRelayEvent(kind: .activityUpdate, token: token, activityID: activityID))
    }
    var delay: UInt64 = 500_000_000
    while !Task.isCancelled && isCurrentGeneration(activityID: activityID, generation: generation) {
      for await token in activity.pushTokenUpdates {
        if Task.isCancelled || !isCurrentGeneration(activityID: activityID, generation: generation) { return }
        delay = 500_000_000
        yield(TokenRelayEvent(kind: .activityUpdate, token: token, activityID: activityID))
      }
      if Task.isCancelled || !isCurrentGeneration(activityID: activityID, generation: generation) { return }
      logger.log(.error, TokenRelayLogFields(message: "activity push token updates ended unexpectedly; restarting observer"))
      do { try await Task.sleep(nanoseconds: delay) } catch { return }
      delay = delay.saturatingDoubled(cappedAt: 30_000_000_000)
    }
  }

  private func runActivityStateObserver(activity: Activity<VoltraAttributes>, activityID: String, generation: Int) async {
    var delay: UInt64 = 500_000_000
    while !Task.isCancelled && isCurrentGeneration(activityID: activityID, generation: generation) {
      for await state in activity.activityStateUpdates {
        if Task.isCancelled || !isCurrentGeneration(activityID: activityID, generation: generation) { return }
        delay = 500_000_000
        if state.isTerminalForRelay {
          detach(activityID: activityID, generation: generation, message: "ActivityKit activity observer stopped")
          return
        }
      }
      if Task.isCancelled || !isCurrentGeneration(activityID: activityID, generation: generation) { return }
      logger.log(.error, TokenRelayLogFields(message: "activity state updates ended unexpectedly; restarting observer"))
      do { try await Task.sleep(nanoseconds: delay) } catch { return }
      delay = delay.saturatingDoubled(cappedAt: 30_000_000_000)
    }
  }

  private func isCurrentGeneration(activityID: String, generation: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return !cancelled && activityTasks[activityID]?.generation == generation
  }

  private func detach(activityID: String, generation: Int, message: String) {
    lock.lock()
    let removed = activityTasks[activityID]?.generation == generation ? activityTasks.removeValue(forKey: activityID) : nil
    lock.unlock()
    guard let removed else { return }
    removed.tasks.forEach { $0.cancel() }
    logger.log(.info, TokenRelayLogFields(message: message))
  }


  private func sourceEnded(_ message: String, level: TokenRelayLogLevel) { if !Task.isCancelled { logger.log(level, TokenRelayLogFields(message: message)) } }
  private func yield(_ event: TokenRelayEvent) { lock.lock(); let continuation = continuation; let isCancelled = cancelled; lock.unlock(); if !isCancelled { continuation?.yield(event) } }
}

@available(iOS 17.2, *)
private extension ActivityState { var isTerminalForRelay: Bool { switch self { case .ended, .dismissed: return true; default: return false } } }
#endif

private extension UInt64 {
  func saturatingDoubled(cappedAt cap: UInt64) -> UInt64 {
    if self >= cap { return cap }
    if self > UInt64.max / 2 { return cap }
    return Swift.min(self * 2, cap)
  }
}
