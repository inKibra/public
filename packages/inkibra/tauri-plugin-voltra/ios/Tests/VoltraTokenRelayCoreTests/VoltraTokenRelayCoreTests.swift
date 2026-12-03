import Foundation
import XCTest
@testable import VoltraTokenRelayCore

final class VoltraTokenRelayCoreTests: XCTestCase {
  override func tearDown() {
    MockURLProtocol.handler = nil
    URLProtocol.unregisterClass(MockURLProtocol.self)
    super.tearDown()
  }

  func testURLSessionTransportSendsJSONTokenBodyAndRequiresExactTypedAck() async throws {
    URLProtocol.registerClass(MockURLProtocol.self)
    let session = URLSession(configuration: mockURLSessionConfiguration())
    let transport = URLSessionTokenRelayHTTPTransport(session: session)
    let config = testConfig()
    let event = TokenRelayEvent(kind: .activityUpdate, token: Data([0x0C, 0xD0]), activityID: validActivityID)
    let expectedHash = "hash-activity-update"

    MockURLProtocol.handler = { request in
      XCTAssertEqual(request.url?.path, "/proof/runs/run-42/tokens/activity-update")
      XCTAssertEqual(request.httpMethod, "POST")
      XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer top-secret")
      XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json; charset=utf-8")
      let body = try XCTUnwrap(request.httpBodyStream.flatMap(readBodyStream))
      let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: String])
      XCTAssertEqual(json, ["token": "0cd0", "activityId": validActivityID])
      return httpResponse(status: 200, body: ackBody(runID: config.runID, kind: .activityUpdate, tokenHash: expectedHash, activityID: validActivityID))
    }

    let result = try await transport.register(event: event, tokenHex: "0cd0", tokenHash: expectedHash, config: config)
    let ack = try JSONDecoder().decode(TokenRelayRegistrationAck.self, from: result.body)
    XCTAssertEqual(result.statusCode, 200)
    XCTAssertTrue(ack.accepted)
    XCTAssertEqual(ack.runId, config.runID)
    XCTAssertEqual(ack.kind, .activityUpdate)
    XCTAssertEqual(ack.tokenHash, expectedHash)
    XCTAssertEqual(ack.activityId, validActivityID)
  }

  func testURLSessionTransportRejects201202204MalformedAndMismatchedAcks() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [
      .success(.status(201)),
      .success(.status(202)),
      .success(.status(204)),
      .success(.raw(statusCode: 200, body: Data("not-json".utf8))),
      .success(.ack(statusCode: 200, runID: "run-42", kind: .pushToStart, tokenHash: "wrong-hash", activityID: nil)),
      .success(.ack(statusCode: 200, runID: "run-42", kind: .pushToStart, tokenHash: "final-hash", activityID: nil)),
    ])
    let hashing = FixedHashing(hash: "final-hash")
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, logger: logger, config: testConfig(maxAttempts: 1), hashing: hashing)
    let event = TokenRelayEvent(kind: .pushToStart, token: Data([0xAB]))

    runtime.start()
    for _ in 0..<5 { source.yield(event) }
    _ = try await transport.waitForPostCount(5)
    try await assertPostCount(5, transport: transport)
    XCTAssertEqual(logger.records().filter { $0.level == .warning && $0.fields.message == "token relay rejected" }.count, 5)

    source.yield(event)
    _ = try await transport.waitForPostCount(6)
    source.yield(event)
    try await assertPostCount(6, transport: transport)
    XCTAssertTrue(logger.messages().contains("deduped successful token"))
    runtime.cancel()
  }

  func testStrictProofServerURLValidationTableAndRedirectRefusal() async throws {
    let validURLs = [
      "https://proof.example/base",
      "http://localhost:8787/base",
      "http://127.0.0.1:8787/base",
      "http://[::1]:8787/base",
    ]
    for value in validURLs {
      XCTAssertNoThrow(try LiveActivityTokenRelayConfig.validated(proofServerURL: URL(string: value)!, runID: validRunID, bearerSecret: "secret", deepLinkScheme: "example-app", deepLinkHost: "activity-proof"), value)
    }

    let invalidURLs: [(String, TokenRelayConfigError)] = [
      ("http://192.168.1.10:8787/base", .insecureProofServerURL),
      ("http://proof.example/base", .insecureProofServerURL),
      ("https://user:pass@proof.example/base", .invalidProofServerURL),
      ("https://proof.example/base?token=1", .invalidProofServerURL),
      ("https://proof.example/base#fragment", .invalidProofServerURL),
    ]
    for (value, expectedError) in invalidURLs {
      XCTAssertThrowsError(try LiveActivityTokenRelayConfig.validated(proofServerURL: URL(string: value)!, runID: validRunID, bearerSecret: "secret", deepLinkScheme: "example-app", deepLinkHost: "activity-proof"), value) { error in
        XCTAssertEqual(error as? TokenRelayConfigError, expectedError)
      }
    }
    XCTAssertThrowsError(try LiveActivityTokenRelayConfig.validated(proofServerURL: URL(string: "https://proof.example")!, runID: "   ", bearerSecret: "secret", deepLinkScheme: "example-app", deepLinkHost: "activity-proof")) { error in
      XCTAssertEqual(error as? TokenRelayConfigError, .missingRunID)
    }
    XCTAssertThrowsError(try LiveActivityTokenRelayConfig.validated(proofServerURL: URL(string: "https://proof.example")!, runID: validRunID, bearerSecret: "", deepLinkScheme: "example-app", deepLinkHost: "activity-proof")) { error in
      XCTAssertEqual(error as? TokenRelayConfigError, .missingBearerSecret)
    }
    XCTAssertThrowsError(try LiveActivityTokenRelayConfig.validated(proofServerURL: URL(string: "https://proof.example")!, runID: validRunID, bearerSecret: "secret", deepLinkScheme: "", deepLinkHost: "activity-proof")) { error in
      XCTAssertEqual(error as? TokenRelayConfigError, .missingDeepLinkScheme)
    }
    XCTAssertThrowsError(try LiveActivityTokenRelayConfig.validated(proofServerURL: URL(string: "https://proof.example")!, runID: validRunID, bearerSecret: "secret", deepLinkScheme: "example-app", deepLinkHost: "")) { error in
      XCTAssertEqual(error as? TokenRelayConfigError, .missingDeepLinkHost)
    }

    URLProtocol.registerClass(MockURLProtocol.self)
    let session = URLSessionTokenRelayHTTPTransport(session: URLSession(configuration: mockURLSessionConfiguration()))
    let redirectExpectation = expectation(description: "redirect attempted once")
    MockURLProtocol.handler = { request in
      redirectExpectation.fulfill()
      return httpResponse(status: 302, headers: ["Location": "https://evil.example/steal"], body: Data())
    }
    let result = try await session.register(event: TokenRelayEvent(kind: .pushToStart, token: Data([0x01])), tokenHex: "01", tokenHash: "hash", config: testConfig())
    await fulfillment(of: [redirectExpectation], timeout: 1)
    XCTAssertEqual(result.statusCode, 302)
  }

  func testKindEndpointMappingLowercaseHexBearerAndActivityIdRelay() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [.success(.ack()), .success(.ack(activityID: validActivityID))])
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, logger: logger)

    runtime.start()
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0xAB, 0x00, 0x1F])))
    source.yield(TokenRelayEvent(kind: .activityUpdate, token: Data([0x0C, 0xD0]), activityID: validActivityID))

    let posts = try await transport.waitForPostCount(2)
    let relays = posts.map { "\($0.hexBody)|\($0.url.path)|\($0.bearerSecret)|\($0.activityID ?? "nil")" }.sorted()
    XCTAssertEqual(relays, [
      "0cd0|/proof/runs/run-42/tokens/activity-update|top-secret|\(validActivityID)",
      "ab001f|/proof/runs/run-42/tokens/push-to-start|top-secret|nil",
    ])
    runtime.cancel()
  }

  func testDedupeOnlyAfterSuccessAndRotatedTokensRelayAgain() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [.success(.status(500)), .success(.ack()), .success(.ack())])
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, logger: logger, config: testConfig(maxAttempts: 1))

    runtime.start()
    let first = TokenRelayEvent(kind: .pushToStart, token: Data([0x01, 0x02]))
    source.yield(first)
    _ = try await transport.waitForPostCount(1)
    source.yield(first)
    _ = try await transport.waitForPostCount(2)
    source.yield(first)
    try await assertPostCount(2, transport: transport)
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0x01, 0x03])))
    let posts = try await transport.waitForPostCount(3)
    XCTAssertEqual(posts.map(\.hexBody), ["0102", "0102", "0103"])
    XCTAssertTrue(logger.messages().contains("deduped successful token"))
    runtime.cancel()
  }

  func testSameTokenInDifferentKindIsNotDedupedAcrossEndpoints() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [.success(.ack()), .success(.ack(activityID: validActivityID))])
    let runtime = makeRuntime(source: source, transport: transport)

    runtime.start()
    let token = Data([0xDE, 0xAD])
    source.yield(TokenRelayEvent(kind: .pushToStart, token: token))
    source.yield(TokenRelayEvent(kind: .activityUpdate, token: token, activityID: validActivityID))

    let posts = try await transport.waitForPostCount(2)
    XCTAssertEqual(posts.map(\.url.lastPathComponent).sorted(), ["activity-update", "push-to-start"])
    XCTAssertEqual(posts.map(\.hexBody), ["dead", "dead"])
    runtime.cancel()
  }

  func testBoundedRetryBackoffAndNonSecretFailureLogs() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [.success(.status(503)), .success(.status(503)), .success(.status(503))])
    let sleeper = RecordingSleeper()
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, sleeper: sleeper, logger: logger, config: testConfig(maxAttempts: 3, initialRetryDelayNanoseconds: 7))

    runtime.start()
    source.yield(TokenRelayEvent(kind: .activityUpdate, token: Data([0xBE, 0xEF]), activityID: validActivityID))

    let posts = try await transport.waitForPostCount(3)
    XCTAssertEqual(posts.map(\.hexBody), ["beef", "beef", "beef"])
    let retryDelays = await sleeper.delays()
    XCTAssertEqual(retryDelays, [7, 14])
    let records = logger.records()
    XCTAssertEqual(records.filter { $0.level == .warning && $0.fields.message == "token relay rejected" }.count, 3)
    XCTAssertTrue(records.contains { $0.level == .error && $0.fields.message == "token relay attempts exhausted" })
    assertNoSecretsLogged(records, rawHexToken: "beef", bearerSecret: "top-secret")
    runtime.cancel()
  }

  func testTransportCancellationDoesNotWarnAndSafeURLErrorIsClassified() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [.failure(CancellationError()), .failure(URLError(.cannotFindHost)), .success(.ack())])
    let sleeper = RecordingSleeper()
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, sleeper: sleeper, logger: logger)

    runtime.start()
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0xCA, 0xFE])))
    _ = try await transport.waitForPostCount(1)
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0xCA, 0xFF])))
    _ = try await transport.waitForPostCount(3)

    try await waitUntil { logger.messages().contains("token relayed") }
    let records = logger.records()
    XCTAssertFalse(records.contains { $0.fields.message == "token relay transport error" && $0.fields.tokenHash != nil })
    XCTAssertTrue(records.contains { $0.level == .warning && $0.fields.message.contains("url error code") })
    XCTAssertTrue(records.contains { $0.level == .info && $0.fields.message == "token relayed" })
    assertNoSecretsLogged(records, rawHexToken: "cafe", bearerSecret: "top-secret")
    runtime.cancel()
  }

  func testSleeperNonCancellationFailureIsTerminalAndVisible() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [.success(.status(503)), .success(.ack())])
    let sleeper = ThrowingSleeper(error: FakeError())
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, sleeper: sleeper, logger: logger, config: testConfig(maxAttempts: 2))

    runtime.start()
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0xAA])))
    _ = try await transport.waitForPostCount(1)
    try await assertPostCount(1, transport: transport)
    XCTAssertTrue(logger.records().contains { $0.level == .error && $0.fields.message == "retry scheduler failed; token was not delivered" })
    runtime.cancel()
  }

  func testCancellationCancelsObservationAndRetrySleep() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [.success(.status(503)), .success(.ack())])
    let sleeper = CancellableSleeper()
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, sleeper: sleeper, logger: logger, config: testConfig(maxAttempts: 2, initialRetryDelayNanoseconds: 1_000_000_000))

    runtime.start()
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0xAA])))
    _ = try await transport.waitForPostCount(1)
    _ = try await sleeper.waitUntilSleeping()
    runtime.cancel()
    try await waitUntil { source.isCancelled }
    try await waitUntil { await sleeper.wasCancelled }
    try await assertPostCount(1, transport: transport)
  }

  func testCancelBeforeStartIsTerminalAndIdempotent() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [.success(.ack())])
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, logger: logger)

    runtime.cancel()
    runtime.cancel()
    runtime.start()
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0x10])))
    try await assertPostCount(0, transport: transport)
    XCTAssertEqual(source.eventsCallCount, 0)
    XCTAssertEqual(logger.messages().filter { $0 == "relay cancelled" }.count, 2)
    XCTAssertTrue(logger.messages().contains("relay already running"))
  }

  func testStartIsIdempotentAndDoesNotSubscribeTwice() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [.success(.ack())])
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, logger: logger)

    runtime.start()
    runtime.start()
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0x10])))
    _ = try await transport.waitForPostCount(1)
    try await assertPostCount(1, transport: transport)
    XCTAssertEqual(source.eventsCallCount, 1)
    XCTAssertTrue(logger.messages().contains("relay already running"))
    runtime.cancel()
  }

  func testSourceCompletionClearsWorkerLogsAndAllowsRestart() async throws {
    let source = FakeObservationSource()
    let transport = RecordingTransport(results: [.success(.ack()), .success(.ack())])
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, logger: logger)

    runtime.start()
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0x32])))
    _ = try await transport.waitForPostCount(1)
    source.finish()
    try await waitUntil { logger.messages().contains("token observation source ended unexpectedly") }

    runtime.start()
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0x33])))
    _ = try await transport.waitForPostCount(2)
    XCTAssertEqual(source.eventsCallCount, 2)
    runtime.cancel()
  }

  func testCancellationDuringTransportThatIgnoresCancellationDoesNotDedupeOrLogSuccess() async throws {
    let source = FakeObservationSource()
    let transport = CancellationIgnoringTransport()
    let logger = RecordingLogger()
    let runtime = makeRuntime(source: source, transport: transport, logger: logger)

    runtime.start()
    source.yield(TokenRelayEvent(kind: .pushToStart, token: Data([0x44])))
    try await transport.waitUntilRegistering()
    runtime.cancel()
    await transport.completeSuccessfully()
    try await Task.sleep(nanoseconds: 50_000_000)

    XCTAssertFalse(logger.messages().contains("token relayed"))
    XCTAssertFalse(logger.messages().contains("deduped successful token"))
  }

  func testValidatedConfigRequiresStrictRunIdSchemaAndBuildsDeepLink() throws {
    let config = try LiveActivityTokenRelayConfig.validated(
      proofServerURL: URL(string: "https://proof.example/base")!,
      runID: validRunID,
      bearerSecret: "secret",
      deepLinkScheme: "example-app",
      deepLinkHost: "activity-proof"
    )

    XCTAssertEqual(config.runDeepLinkURLString, "example-app://activity-proof?runId=\(validRunID)")
    XCTAssertEqual(config.endpoint(for: .pushToStart).absoluteString, "https://proof.example/base/runs/\(validRunID)/tokens/push-to-start")
    for invalidRunID in ["run-42", "voltra-run-not-a-uuid", "voltra-run-123e4567-e89b-62d3-a456-426614174000"] {
      XCTAssertThrowsError(try LiveActivityTokenRelayConfig.validated(proofServerURL: URL(string: "https://proof.example/base")!, runID: invalidRunID, bearerSecret: "secret", deepLinkScheme: "example-app", deepLinkHost: "activity-proof"), invalidRunID) { error in
        XCTAssertEqual(error as? TokenRelayConfigError, .invalidRunID)
      }
    }
  }

  func testConfigClampsAttemptsAndBuildsExpectedProofEndpoints() {
    let config = LiveActivityTokenRelayConfig(proofServerURL: URL(string: "https://proof.example/base")!, runID: "run-abc", bearerSecret: "secret", deepLinkScheme: "example-app", deepLinkHost: "activity-proof", maxAttempts: 0)
    XCTAssertEqual(config.maxAttempts, 1)
    XCTAssertEqual(config.endpoint(for: .pushToStart).absoluteString, "https://proof.example/base/runs/run-abc/tokens/push-to-start")
    XCTAssertEqual(config.endpoint(for: .activityUpdate).absoluteString, "https://proof.example/base/runs/run-abc/tokens/activity-update")
    XCTAssertEqual(config.runDeepLinkURLString, "example-app://activity-proof?runId=run-abc")
  }

  func testNonLoggableTokenDescriptionsNeverRevealRawToken() {
    let token = NonLoggableToken(Data([0xBE, 0xEF]))
    XCTAssertEqual(String(describing: token), "<redacted-token>")
    XCTAssertEqual(String(reflecting: token), "<redacted-token>")
  }
}

private let validActivityID = "activity-123e4567-e89b-42d3-a456-426614174000"
private let validRunID = "voltra-run-123e4567-e89b-42d3-a456-426614174000"

private func makeRuntime(
  source: FakeObservationSource,
  transport: any TokenRelayHTTPTransport,
  sleeper: any TokenRelaySleeper = RecordingSleeper(),
  logger: RecordingLogger = RecordingLogger(),
  config: LiveActivityTokenRelayConfig = testConfig(),
  hashing: any TokenRelayHashing = DefaultTokenRelayHashing()
) -> LiveActivityTokenRelayRuntime {
  LiveActivityTokenRelayRuntime(config: config, source: source, transport: transport, sleeper: sleeper, logger: logger, hashing: hashing)
}

private func testConfig(maxAttempts: Int = 3, initialRetryDelayNanoseconds: UInt64 = 1) -> LiveActivityTokenRelayConfig {
  LiveActivityTokenRelayConfig(proofServerURL: URL(string: "https://proof.example/proof")!, runID: "run-42", bearerSecret: "top-secret", deepLinkScheme: "example-app", deepLinkHost: "activity-proof", maxAttempts: maxAttempts, initialRetryDelayNanoseconds: initialRetryDelayNanoseconds)
}

private func ackBody(runID: String = "run-42", kind: TokenRelayKind = .pushToStart, tokenHash: String, activityID: String? = nil, accepted: Bool = true) -> Data {
  var object: [String: Any] = ["accepted": accepted, "runId": runID, "kind": kind.rawValue, "tokenHash": tokenHash]
  if let activityID { object["activityId"] = activityID }
  return try! JSONSerialization.data(withJSONObject: object)
}

private func assertNoSecretsLogged(_ records: [LogRecord], rawHexToken: String, bearerSecret: String, file: StaticString = #filePath, line: UInt = #line) {
  for record in records {
    let rendered = record.rendered
    XCTAssertFalse(rendered.contains(rawHexToken), "log leaked raw token in: \(rendered)", file: file, line: line)
    XCTAssertFalse(rendered.contains(bearerSecret), "log leaked bearer secret in: \(rendered)", file: file, line: line)
  }
}

private func assertPostCount(_ expected: Int, transport: RecordingTransport, file: StaticString = #filePath, line: UInt = #line) async throws {
  try await Task.sleep(nanoseconds: 50_000_000)
  let count = await transport.postCount
  XCTAssertEqual(count, expected, file: file, line: line)
}

private func waitUntil(_ condition: @escaping () async -> Bool, timeoutNanoseconds: UInt64 = 1_000_000_000) async throws {
  let deadline = Date().addingTimeInterval(TimeInterval(timeoutNanoseconds) / 1_000_000_000)
  while Date() < deadline {
    if await condition() { return }
    try await Task.sleep(nanoseconds: 10_000_000)
  }
  XCTFail("condition was not met before timeout")
}

private func readBodyStream(_ stream: InputStream) -> Data {
  stream.open()
  defer { stream.close() }
  var data = Data()
  var buffer = [UInt8](repeating: 0, count: 1024)
  while stream.hasBytesAvailable {
    let count = stream.read(&buffer, maxLength: buffer.count)
    if count > 0 { data.append(buffer, count: count) } else { break }
  }
  return data
}

private func httpResponse(status: Int, headers: [String: String] = [:], body: Data) -> (HTTPURLResponse, Data) {
  (HTTPURLResponse(url: URL(string: "https://proof.example/proof/runs/run-42/tokens/activity-update")!, statusCode: status, httpVersion: nil, headerFields: headers)!, body)
}

private func mockURLSessionConfiguration() -> URLSessionConfiguration {
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [MockURLProtocol.self]
  return configuration
}

private final class MockURLProtocol: URLProtocol, @unchecked Sendable {
  nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    do {
      let (response, body) = try XCTUnwrap(Self.handler)(request)
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      if !body.isEmpty { client?.urlProtocol(self, didLoad: body) }
      client?.urlProtocolDidFinishLoading(self)
    } catch {
      client?.urlProtocol(self, didFailWithError: error)
    }
  }
  override func stopLoading() {}
}

private final class FakeObservationSource: TokenRelayObservationSource, @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: AsyncStream<TokenRelayEvent>.Continuation?
  private var cancelled = false
  private var calls = 0
  private var pending: [TokenRelayEvent] = []
  var eventsCallCount: Int { lock.lock(); defer { lock.unlock() }; return calls }
  var isCancelled: Bool { lock.lock(); defer { lock.unlock() }; return cancelled }
  func events() -> AsyncStream<TokenRelayEvent> {
    lock.lock(); calls += 1; lock.unlock()
    return AsyncStream { continuation in
      self.lock.lock(); self.continuation = continuation; let pending = self.pending; self.pending.removeAll(); let cancelled = self.cancelled; self.lock.unlock()
      if cancelled { continuation.finish(); return }
      for event in pending { continuation.yield(event) }
    }
  }
  func yield(_ event: TokenRelayEvent) { lock.lock(); if let continuation { lock.unlock(); continuation.yield(event) } else { pending.append(event); lock.unlock() } }
  func finish() { lock.lock(); let continuation = continuation; self.continuation = nil; lock.unlock(); continuation?.finish() }
  func cancel() { lock.lock(); cancelled = true; let continuation = continuation; self.continuation = nil; lock.unlock(); continuation?.finish() }
}

private struct PostedToken: Equatable { let url: URL; let bearerSecret: String; let hexBody: String; let activityID: String?; let tokenHash: String }
private enum FakeTransportResponse { case status(Int), raw(statusCode: Int, body: Data), ack(statusCode: Int = 200, runID: String = "run-42", kind: TokenRelayKind? = nil, tokenHash: String? = nil, activityID: String? = nil) }

private actor RecordingTransport: TokenRelayHTTPTransport {
  private var results: [Result<FakeTransportResponse, Error>]
  private var posts: [PostedToken] = []
  private var waiters: [(Int, CheckedContinuation<[PostedToken], Never>)] = []
  init(results: [Result<FakeTransportResponse, Error>]) { self.results = results }
  var postCount: Int { posts.count }
  func register(event: TokenRelayEvent, tokenHex: String, tokenHash: String, config: LiveActivityTokenRelayConfig) async throws -> TokenRelayTransportResult {
    posts.append(PostedToken(url: config.endpoint(for: event.kind), bearerSecret: config.bearerSecret, hexBody: tokenHex, activityID: event.activityID, tokenHash: tokenHash))
    resumeSatisfiedWaiters()
    let result = results.isEmpty ? .success(.ack(kind: event.kind, tokenHash: tokenHash, activityID: event.activityID)) : results.removeFirst()
    switch result {
    case let .failure(error): throw error
    case let .success(response):
      switch response {
      case let .status(status): return TokenRelayTransportResult(statusCode: status, body: Data())
      case let .raw(statusCode, body): return TokenRelayTransportResult(statusCode: statusCode, body: body)
      case let .ack(statusCode, runID, kind, hash, activityID): return TokenRelayTransportResult(statusCode: statusCode, body: ackBody(runID: runID, kind: kind ?? event.kind, tokenHash: hash ?? tokenHash, activityID: activityID ?? event.activityID))
      }
    }
  }
  func waitForPostCount(_ count: Int) async throws -> [PostedToken] {
    if posts.count >= count { return posts }
    return await withCheckedContinuation { continuation in waiters.append((count, continuation)); resumeSatisfiedWaiters() }
  }
  private func resumeSatisfiedWaiters() { var remaining: [(Int, CheckedContinuation<[PostedToken], Never>)] = []; for waiter in waiters { if posts.count >= waiter.0 { waiter.1.resume(returning: posts) } else { remaining.append(waiter) } }; waiters = remaining }
}

private actor CancellationIgnoringTransport: TokenRelayHTTPTransport {
  private var registeringContinuation: CheckedContinuation<Void, Never>?
  private var completionContinuation: CheckedContinuation<Void, Never>?
  private var pending: (event: TokenRelayEvent, tokenHash: String, config: LiveActivityTokenRelayConfig)?

  func register(event: TokenRelayEvent, tokenHex: String, tokenHash: String, config: LiveActivityTokenRelayConfig) async throws -> TokenRelayTransportResult {
    pending = (event, tokenHash, config)
    registeringContinuation?.resume()
    registeringContinuation = nil
    await withCheckedContinuation { continuation in
      completionContinuation = continuation
    }
    let pending = pending!
    return TokenRelayTransportResult(statusCode: 200, body: ackBody(runID: pending.config.runID, kind: pending.event.kind, tokenHash: pending.tokenHash, activityID: pending.event.activityID))
  }

  func waitUntilRegistering() async throws {
    if pending != nil { return }
    await withCheckedContinuation { continuation in
      registeringContinuation = continuation
    }
  }

  func completeSuccessfully() {
    completionContinuation?.resume()
    completionContinuation = nil
  }
}

private actor RecordingSleeper: TokenRelaySleeper { private var recordedDelays: [UInt64] = []; func sleep(nanoseconds: UInt64) async throws { recordedDelays.append(nanoseconds) }; func delays() -> [UInt64] { recordedDelays } }
private actor ThrowingSleeper: TokenRelaySleeper { let error: Error; init(error: Error) { self.error = error }; func sleep(nanoseconds: UInt64) async throws { throw error } }
private actor CancellableSleeper: TokenRelaySleeper {
  private var sleepingContinuation: CheckedContinuation<Void, Never>?
  private var cancelled = false
  var wasCancelled: Bool { cancelled }
  func sleep(nanoseconds: UInt64) async throws { await withTaskCancellationHandler { await withCheckedContinuation { sleepingContinuation = $0 } } onCancel: { Task { await self.markCancelled() } }; throw CancellationError() }
  func waitUntilSleeping() async throws { try await waitUntil { self.sleepingContinuation != nil } }
  private func markCancelled() { cancelled = true; sleepingContinuation?.resume(); sleepingContinuation = nil }
}

private struct LogRecord: Sendable { let level: TokenRelayLogLevel; let fields: TokenRelayLogFields; var rendered: String { [level.rawValue, fields.message, fields.kind?.rawValue ?? "", fields.tokenHash ?? "", fields.statusCode.map(String.init) ?? ""].joined(separator: " ") } }
private final class RecordingLogger: TokenRelayLogger, @unchecked Sendable {
  private let lock = NSLock(); private var logged: [LogRecord] = []
  func log(_ level: TokenRelayLogLevel, _ fields: TokenRelayLogFields) { lock.lock(); logged.append(LogRecord(level: level, fields: fields)); lock.unlock() }
  func records() -> [LogRecord] { lock.lock(); defer { lock.unlock() }; return logged }
  func messages() -> [String] { lock.lock(); defer { lock.unlock() }; return logged.map(\.fields.message) }
}
private struct FixedHashing: TokenRelayHashing { let hash: String; func hash(kind: TokenRelayKind, token: NonLoggableToken) -> String { hash } }
private struct FakeError: Error {}
