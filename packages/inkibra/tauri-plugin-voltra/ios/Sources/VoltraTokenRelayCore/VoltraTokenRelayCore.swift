import Foundation
import CryptoKit

public enum TokenRelayKind: String, Sendable, Codable {
  case pushToStart = "push-to-start"
  case activityUpdate = "activity-update"
}

public struct NonLoggableToken: Sendable, CustomStringConvertible, CustomDebugStringConvertible {
  private let data: Data
  public init(_ data: Data) { self.data = data }
  public var description: String { "<redacted-token>" }
  public var debugDescription: String { "<redacted-token>" }
  public func withUnsafeData<T>(_ body: (Data) throws -> T) rethrows -> T { try body(data) }
  fileprivate func lowercaseHexString() -> String { data.lowercaseHexString() }
}

public struct TokenRelayEvent: Sendable {
  public let kind: TokenRelayKind
  public let token: NonLoggableToken
  public let activityID: String?
  public init(kind: TokenRelayKind, token: Data, activityID: String? = nil) {
    self.kind = kind
    self.token = NonLoggableToken(token)
    self.activityID = activityID
  }
}

public struct LiveActivityTokenRelayConfig: Sendable {
  public let proofServerURL: URL
  public let runID: String
  public let bearerSecret: String
  public let deepLinkScheme: String
  public let deepLinkHost: String
  public let maxAttempts: Int
  public let initialRetryDelayNanoseconds: UInt64

  public init(proofServerURL: URL, runID: String, bearerSecret: String, deepLinkScheme: String, deepLinkHost: String, maxAttempts: Int = 3, initialRetryDelayNanoseconds: UInt64 = 500_000_000) {
    self.proofServerURL = proofServerURL
    self.runID = runID
    self.bearerSecret = bearerSecret
    self.deepLinkScheme = deepLinkScheme
    self.deepLinkHost = deepLinkHost
    self.maxAttempts = max(1, maxAttempts)
    self.initialRetryDelayNanoseconds = initialRetryDelayNanoseconds
  }

  public static func validated(proofServerURL: URL, runID: String, bearerSecret: String, deepLinkScheme: String, deepLinkHost: String, maxAttempts: Int = 3, initialRetryDelayNanoseconds: UInt64 = 500_000_000) throws -> LiveActivityTokenRelayConfig {
    guard let scheme = proofServerURL.scheme?.lowercased(), let host = proofServerURL.host, !host.isEmpty else { throw TokenRelayConfigError.invalidProofServerURL }
    guard proofServerURL.user == nil, proofServerURL.password == nil, proofServerURL.query == nil, proofServerURL.fragment == nil else { throw TokenRelayConfigError.invalidProofServerURL }
    let normalizedHost = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")).lowercased()
    let loopback = normalizedHost == "localhost" || normalizedHost == "127.0.0.1" || normalizedHost == "::1"
    guard scheme == "https" || (scheme == "http" && loopback) else { throw TokenRelayConfigError.insecureProofServerURL }
    let trimmedRunID = runID.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedRunID.isEmpty else { throw TokenRelayConfigError.missingRunID }
    let runIDPattern = #"^voltra-run-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$"#
    guard trimmedRunID.range(of: runIDPattern, options: .regularExpression) != nil else { throw TokenRelayConfigError.invalidRunID }
    guard !bearerSecret.isEmpty else { throw TokenRelayConfigError.missingBearerSecret }
    guard !deepLinkScheme.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw TokenRelayConfigError.missingDeepLinkScheme }
    guard !deepLinkHost.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw TokenRelayConfigError.missingDeepLinkHost }
    return LiveActivityTokenRelayConfig(proofServerURL: proofServerURL, runID: trimmedRunID, bearerSecret: bearerSecret, deepLinkScheme: deepLinkScheme, deepLinkHost: deepLinkHost, maxAttempts: maxAttempts, initialRetryDelayNanoseconds: initialRetryDelayNanoseconds)
  }

  public func endpoint(for kind: TokenRelayKind) -> URL {
    proofServerURL.appendingPathComponent("runs").appendingPathComponent(runID).appendingPathComponent("tokens").appendingPathComponent(kind.rawValue)
  }

  public var runDeepLinkURLString: String {
    var components = URLComponents()
    components.scheme = deepLinkScheme
    components.host = deepLinkHost
    components.queryItems = [URLQueryItem(name: "runId", value: runID)]
    return components.url?.absoluteString ?? "\(deepLinkScheme)://\(deepLinkHost)?runId=\(runID)"
  }
}

public enum TokenRelayConfigError: Error, Sendable { case invalidProofServerURL, insecureProofServerURL, missingRunID, invalidRunID, missingBearerSecret, missingDeepLinkScheme, missingDeepLinkHost }
public enum TokenRelayLogLevel: String, Sendable { case debug, info, warning, error }
public struct TokenRelayLogFields: Sendable {
  public let kind: TokenRelayKind?
  public let tokenHash: String?
  public let statusCode: Int?
  public let message: String
  public init(kind: TokenRelayKind? = nil, tokenHash: String? = nil, statusCode: Int? = nil, message: String) { self.kind = kind; self.tokenHash = tokenHash; self.statusCode = statusCode; self.message = message }
}
public protocol TokenRelayLogger: Sendable { func log(_ level: TokenRelayLogLevel, _ fields: TokenRelayLogFields) }
public protocol TokenRelaySleeper: Sendable { func sleep(nanoseconds: UInt64) async throws }
public protocol TokenRelayObservationSource: Sendable { func events() -> AsyncStream<TokenRelayEvent>; func cancel() }
public protocol TokenRelayHashing: Sendable { func hash(kind: TokenRelayKind, token: NonLoggableToken) -> String }

public struct TokenRelayRegistrationAck: Decodable, Sendable {
  public let accepted: Bool
  public let runId: String
  public let kind: TokenRelayKind
  public let tokenHash: String
  public let activityId: String?
}
public struct TokenRelayTransportResult: Sendable { public let statusCode: Int; public let body: Data; public init(statusCode: Int, body: Data) { self.statusCode = statusCode; self.body = body } }
public protocol TokenRelayHTTPTransport: Sendable { func register(event: TokenRelayEvent, tokenHex: String, tokenHash: String, config: LiveActivityTokenRelayConfig) async throws -> TokenRelayTransportResult }

public struct DefaultTokenRelayHashing: TokenRelayHashing {
  public init() {}
  public func hash(kind: TokenRelayKind, token: NonLoggableToken) -> String {
    let tokenHex = token.lowercaseHexString()
    let digest = SHA256.hash(data: Data(tokenHex.utf8))
    return digest.map { String(format: "%02x", $0) }.joined()
  }
}

public struct TokenRelayRegistrationRequest: Encodable, Sendable {
  public let token: String
  public let activityId: String?
  public init(token: String, activityId: String? = nil) {
    self.token = token
    self.activityId = activityId
  }
}

public typealias TokenRelayRegistrationResult = TokenRelayTransportResult
public enum TokenRelayTransportFailure: Error, Sendable { case cancelled, url(Int), unexpected }
public struct TokenRelayEndpointValidator: Sendable {
  public init() {}
  public func validate(proofServerURL: URL, runID: String, bearerSecret: String, deepLinkScheme: String, deepLinkHost: String) throws -> LiveActivityTokenRelayConfig {
    try LiveActivityTokenRelayConfig.validated(proofServerURL: proofServerURL, runID: runID, bearerSecret: bearerSecret, deepLinkScheme: deepLinkScheme, deepLinkHost: deepLinkHost)
  }
}

public struct URLSessionTokenRelayHTTPTransport: TokenRelayHTTPTransport {
  private let session: URLSession
  public init(session: URLSession = URLSessionTokenRelayHTTPTransport.ephemeralNoRedirectSession()) { self.session = session }
  public func register(event: TokenRelayEvent, tokenHex: String, tokenHash: String, config: LiveActivityTokenRelayConfig) async throws -> TokenRelayTransportResult {
    var request = URLRequest(url: config.endpoint(for: event.kind))
    request.httpMethod = "POST"
    request.setValue("Bearer \(config.bearerSecret)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(TokenRelayRegistrationRequest(token: tokenHex, activityId: event.kind == .activityUpdate ? event.activityID : nil))
    let (data, response) = try await session.data(for: request)
    return TokenRelayTransportResult(statusCode: (response as? HTTPURLResponse)?.statusCode ?? -1, body: data)
  }
  public static func ephemeralNoRedirectSession() -> URLSession {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpShouldSetCookies = false
    configuration.httpCookieAcceptPolicy = .never
    configuration.urlCache = nil
    configuration.timeoutIntervalForRequest = 15
    configuration.timeoutIntervalForResource = 30
    return URLSession(configuration: configuration, delegate: NoRedirectURLSessionDelegate(), delegateQueue: nil)
  }
}

private final class NoRedirectURLSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
public struct TaskTokenRelaySleeper: TokenRelaySleeper { public init() {}; public func sleep(nanoseconds: UInt64) async throws { try await Task.sleep(nanoseconds: nanoseconds) } }

public final class LiveActivityTokenRelayRuntime: Sendable {
  private enum Phase { case idle, running(Int, Task<Void, Never>), cancelled }
  private final class State: @unchecked Sendable {
    private let lock = NSLock(); private var phase: Phase = .idle; private var generation = 0; private var successfulHashes = Set<String>()
    func start(makeWorker: (Int) -> Task<Void, Never>) -> Bool { lock.lock(); defer { lock.unlock() }; guard case .idle = phase else { return false }; generation += 1; let task = makeWorker(generation); phase = .running(generation, task); return true }
    func cancel() -> Task<Void, Never>? { lock.lock(); defer { lock.unlock() }; let task: Task<Void, Never>?; if case let .running(_, worker) = phase { task = worker } else { task = nil }; phase = .cancelled; successfulHashes.removeAll(); return task }
    func workerFinished(generation finished: Int) -> Bool { lock.lock(); defer { lock.unlock() }; if case let .running(current, _) = phase, current == finished { phase = .idle; return true }; return false }
    func contains(_ hash: String) -> Bool { lock.lock(); defer { lock.unlock() }; return successfulHashes.contains(hash) }
    func insert(_ hash: String) { lock.lock(); successfulHashes.insert(hash); lock.unlock() }
  }
  private let config: LiveActivityTokenRelayConfig; private let source: TokenRelayObservationSource; private let transport: TokenRelayHTTPTransport; private let sleeper: TokenRelaySleeper; private let logger: TokenRelayLogger; private let hashing: TokenRelayHashing; private let state = State()
  public init(config: LiveActivityTokenRelayConfig, source: TokenRelayObservationSource, transport: TokenRelayHTTPTransport, sleeper: TokenRelaySleeper, logger: TokenRelayLogger, hashing: TokenRelayHashing = DefaultTokenRelayHashing()) { self.config = config; self.source = source; self.transport = transport; self.sleeper = sleeper; self.logger = logger; self.hashing = hashing }
  public func start() { let didStart = state.start { generation in Task { [weak self] in await self?.run(generation: generation) } }; logger.log(didStart ? .info : .debug, TokenRelayLogFields(message: didStart ? "relay started" : "relay already running")) }
  public func cancel() { let task = state.cancel(); task?.cancel(); source.cancel(); logger.log(.info, TokenRelayLogFields(message: "relay cancelled")) }
  private func run(generation: Int) async { var endedByCancellation = false; defer { if state.workerFinished(generation: generation), !endedByCancellation { logger.log(.error, TokenRelayLogFields(message: "token observation source ended unexpectedly")) } }; for await event in source.events() { if Task.isCancelled { endedByCancellation = true; break }; await relay(event) }; if Task.isCancelled { endedByCancellation = true } }
  private func relay(_ event: TokenRelayEvent) async {
    let tokenHash = hashing.hash(kind: event.kind, token: event.token)
    let dedupeHash = "\(event.kind.rawValue):\(tokenHash)"
    if state.contains(dedupeHash) { logger.log(.debug, TokenRelayLogFields(kind: event.kind, tokenHash: tokenHash, message: "deduped successful token")); return }
    let tokenHex = event.token.lowercaseHexString(); var delay = config.initialRetryDelayNanoseconds
    for attempt in 1...config.maxAttempts {
      if Task.isCancelled { return }
      do {
        let result = try await transport.register(event: event, tokenHex: tokenHex, tokenHash: tokenHash, config: config)
        if Task.isCancelled { return }
        if result.statusCode == 200, let ack = try? JSONDecoder().decode(TokenRelayRegistrationAck.self, from: result.body), ack.accepted, ack.runId == config.runID, ack.kind == event.kind, ack.tokenHash == tokenHash, ack.activityId == event.activityID {
          state.insert(dedupeHash); logger.log(.info, TokenRelayLogFields(kind: event.kind, tokenHash: tokenHash, statusCode: result.statusCode, message: "token relayed")); return
        }
        logger.log(.warning, TokenRelayLogFields(kind: event.kind, tokenHash: tokenHash, statusCode: result.statusCode, message: "token relay rejected"))
      } catch is CancellationError { return }
      catch let error as URLError { if error.code == .cancelled { return }; logger.log(.warning, TokenRelayLogFields(kind: event.kind, tokenHash: tokenHash, message: "token relay transport url error code \(error.code.rawValue)")) }
      catch { logger.log(.warning, TokenRelayLogFields(kind: event.kind, tokenHash: tokenHash, message: "token relay transport error")) }
      if attempt < config.maxAttempts { do { try await sleeper.sleep(nanoseconds: delay) } catch is CancellationError { return } catch { logger.log(.error, TokenRelayLogFields(kind: event.kind, tokenHash: tokenHash, message: "retry scheduler failed; token was not delivered")); return }; delay = delay.saturatingDoubled(cappedAt: 30_000_000_000) }
    }
    logger.log(.error, TokenRelayLogFields(kind: event.kind, tokenHash: tokenHash, message: "token relay attempts exhausted"))
  }
}

extension UInt64 { fileprivate func saturatingDoubled(cappedAt cap: UInt64) -> UInt64 { if self >= cap { return cap }; if self > UInt64.max / 2 { return cap }; return Swift.min(self * 2, cap) } }
extension Data {
  fileprivate func lowercaseHexString() -> String {
    let table = Array("0123456789abcdef".utf8)
    var encoded = [UInt8]()
    encoded.reserveCapacity(count * 2)
    for byte in self {
      encoded.append(table[Int(byte >> 4)])
      encoded.append(table[Int(byte & 0x0f)])
    }
    return String(decoding: encoded, as: UTF8.self)
  }
}
