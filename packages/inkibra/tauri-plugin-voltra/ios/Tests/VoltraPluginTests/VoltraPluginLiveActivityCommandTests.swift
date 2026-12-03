import Compression
import Foundation
import Tauri
import XCTest
@testable import VoltraPlugin

final class VoltraPluginLiveActivityCommandTests: XCTestCase {
  func testNativePluginExposesEncodeSelectorWithoutRemovingExistingLiveActivityCommands() {
    let selectors = [
      "getLiveActivityAvailability:",
      "startLiveActivity:",
      "updateLiveActivity:",
      "endLiveActivity:",
      "setWidgetState:",
      "encodeLiveActivityState:",
    ]
    for selector in selectors {
      XCTAssertTrue(VoltraPlugin.instancesRespond(to: NSSelectorFromString(selector)), selector)
    }
  }

  func testMalformedAvailabilityArgumentsResolveThroughFailureStatusResponse() throws {
    let plugin = VoltraPlugin()
    var callbackId: UInt64?
    var payload: String?
    let invoke = Invoke(
      command: "getLiveActivityAvailability",
      callback: 41,
      error: 42,
      sendResponse: { id, response in
        callbackId = id
        payload = response
      },
      sendChannelData: { _, _ in },
      data: #"{"owner":{}}"#
    )

    plugin.getLiveActivityAvailability(invoke)

    XCTAssertEqual(callbackId, 41)
    let responseData = Data(try XCTUnwrap(payload).utf8)
    let response = try XCTUnwrap(JSONSerialization.jsonObject(with: responseData) as? [String: Any])
    XCTAssertEqual(response["status"] as? String, "error")
    XCTAssertNil(response["available"])
    XCTAssertNil(response["unavailableReason"])

    let error = try XCTUnwrap(response["error"] as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "malformedState")
    XCTAssertEqual(error["message"] as? String, "get live activity availability arguments are malformed")
    assertNoTokenFields(response)
  }

  func testBridgeArgumentsDecodeTheGuestCommandShapeWithoutRenamingStateBytes() throws {
    let start = try decode(StartLiveActivityArgs.self, from: [
      "activityName": "ToneTempo Live",
      "deepLinkUrl": "nk-tonetempo://voltra-live-activity-proof?runId=voltra-run-123",
      "state": ["uiJsonData": "BASE64_BROTLI_START"],
      "staleDateMillis": 1_785_283_201_000,
      "relevanceScore": 0.75,
    ])
    XCTAssertEqual(start.activityName, "ToneTempo Live")
    XCTAssertEqual(start.deepLinkUrl, "nk-tonetempo://voltra-live-activity-proof?runId=voltra-run-123")
    XCTAssertEqual(start.state.uiJsonData, "BASE64_BROTLI_START")
    XCTAssertEqual(start.staleDateMillis, 1_785_283_201_000)
    XCTAssertEqual(start.relevanceScore, 0.75)

    let update = try decode(UpdateLiveActivityArgs.self, from: [
      "activityId": "activity-start-123",
      "state": ["uiJsonData": "BASE64_BROTLI_UPDATE"],
      "staleDateMillis": 1_785_283_202_000,
      "relevanceScore": 0.5,
    ])
    XCTAssertEqual(update.activityId, "activity-start-123")
    XCTAssertEqual(update.state.uiJsonData, "BASE64_BROTLI_UPDATE")
    XCTAssertEqual(update.staleDateMillis, 1_785_283_202_000)
    XCTAssertEqual(update.relevanceScore, 0.5)

    let end = try decode(EndLiveActivityArgs.self, from: [
      "activityId": "activity-start-123",
      "state": ["uiJsonData": "BASE64_BROTLI_END"],
      "dismissalPolicy": ["afterDateMillis": 1_785_283_260_000],
      "staleDateMillis": 1_785_283_203_000,
      "relevanceScore": 0.25,
    ])
    XCTAssertEqual(end.activityId, "activity-start-123")
    XCTAssertEqual(end.state.uiJsonData, "BASE64_BROTLI_END")
    XCTAssertEqual(end.staleDateMillis, 1_785_283_203_000)
    XCTAssertEqual(end.relevanceScore, 0.25)
    guard case .afterDateMillis(1_785_283_260_000)? = end.dismissalPolicy else {
      return XCTFail("afterDateMillis dismissal policy did not decode from the guest object shape")
    }
  }

  func testDismissalPolicyDecodesTheTypescriptStringAndObjectContract() throws {
    XCTAssertEqual(try decode(LiveActivityDismissalPolicyArgs.self, from: "default"), .default)
    XCTAssertEqual(try decode(LiveActivityDismissalPolicyArgs.self, from: "immediate"), .immediate)
    XCTAssertEqual(
      try decode(LiveActivityDismissalPolicyArgs.self, from: ["afterDateMillis": 1_785_283_260_000]),
      .afterDateMillis(1_785_283_260_000)
    )
    XCTAssertThrowsError(try decode(LiveActivityDismissalPolicyArgs.self, from: "later"))
  }

  func testPayloadValidatorAcceptsRendererBytesAndRejectsMalformedPayloads() throws {
    let validator = LiveActivityPayloadValidator(maxEncodedBytes: 4096, maxDecodedBytes: 4096)
    let validObjectPayload = try brotliBase64(#"{"ls":[{"type":"text","props":{"text":"VOLTRA-WARMUP-tonetempo-warmup-1"}}],"isl_exp_c":[],"isl_exp_l":[],"isl_exp_t":[],"isl_exp_b":[],"isl_cmp_l":[],"isl_cmp_t":[],"isl_min":[]}"#)
    XCTAssertNil(validator.validate(uiJsonData: validObjectPayload))

    let nonBase64 = validator.validate(uiJsonData: "not base64")
    XCTAssertEqual(nonBase64?.code, .malformedState)
    XCTAssertEqual(nonBase64?.message, "live activity state is not base64")

    let jsonScalar = try brotliBase64("42")
    let scalarError = validator.validate(uiJsonData: jsonScalar)
    XCTAssertEqual(scalarError?.code, .malformedState)
    XCTAssertEqual(scalarError?.message, "live activity state JSON root must be an object or array")

    let oversize = validator.validate(uiJsonData: String(repeating: "A", count: 4097))
    XCTAssertEqual(oversize?.code, .malformedState)
    XCTAssertEqual(oversize?.message, "live activity state exceeds encoded payload budget")
  }

  func testEncodeLiveActivityStateArgsDecodePlainLiveJsonWireShape() throws {
    let object = try decode(EncodeLiveActivityStateArgs.self, from: [
      "uiJsonData": #"{"ls":[{"type":"text","props":{"text":"Tempo 128"}}],"isl_exp_c":[],"isl_exp_l":[],"isl_exp_t":[],"isl_exp_b":[],"isl_cmp_l":[],"isl_cmp_t":[],"isl_min":[]}"#
    ])
    XCTAssertEqual(object.uiJsonData, #"{"ls":[{"type":"text","props":{"text":"Tempo 128"}}],"isl_exp_c":[],"isl_exp_l":[],"isl_exp_t":[],"isl_exp_b":[],"isl_cmp_l":[],"isl_cmp_t":[],"isl_min":[]}"#)

    let array = try decode(EncodeLiveActivityStateArgs.self, from: [
      "uiJsonData": #"[{"type":"text","props":{"text":"Array root"}}]"#
    ])
    XCTAssertEqual(array.uiJsonData, #"[{"type":"text","props":{"text":"Array root"}}]"#)
  }

  func testEncodeLiveActivityStateRoundTripsObjectAndArrayRootsThroughTheExistingDecoder() throws {
    let encoder = LiveActivityStateEncoder(maxEncodedBytes: 4096, maxRawBytes: 4096)
    let validator = LiveActivityPayloadValidator(maxEncodedBytes: 4096, maxDecodedBytes: 4096)
    let cases = [
      ("object", #"{"ls":[{"type":"text","props":{"text":"Tempo 128"}}],"isl_exp_c":[],"isl_exp_l":[],"isl_exp_t":[],"isl_exp_b":[],"isl_cmp_l":[],"isl_cmp_t":[],"isl_min":[]}"#),
      ("array", #"[{"type":"text","props":{"text":"Array root"}}]"#),
    ]

    for (name, plainJson) in cases {
      guard case .success(let encoded) = encoder.encode(uiJsonData: plainJson) else {
        return XCTFail("encoder rejected valid \(name) live activity JSON")
      }
      XCTAssertNotEqual(encoded.uiJsonData, plainJson, name)
      XCTAssertNil(validator.validate(uiJsonData: encoded.uiJsonData), name)
      XCTAssertEqual(try brotliBase64DecodedString(encoded.uiJsonData), plainJson, name)
    }
  }

  func testEncodeLiveActivityStateReturnsMalformedStateForJsonAndCompressionBoundaries() throws {
    let encoder = LiveActivityStateEncoder(maxEncodedBytes: 4096, maxRawBytes: 4096)

    try assertMalformedState(
      encoder.encode(uiJsonData: "{]"),
      message: "live activity state is not valid JSON"
    )
    try assertMalformedState(
      encoder.encode(uiJsonData: "42"),
      message: "live activity state JSON root must be an object or array"
    )
    try assertMalformedState(
      LiveActivityStateEncoder(maxEncodedBytes: 4096, maxRawBytes: 4).encode(uiJsonData: #"{"ls":[]}"#),
      message: "live activity state exceeds raw payload budget"
    )
    try assertMalformedState(
      LiveActivityStateEncoder(maxEncodedBytes: 64, maxRawBytes: 4096).encode(uiJsonData: #"{"ls":[{"type":"text","props":{"text":"Tempo 128"}}],"isl_exp_c":[],"isl_exp_l":[],"isl_exp_t":[],"isl_exp_b":[],"isl_cmp_l":[],"isl_cmp_t":[],"isl_min":[]}"#),
      message: "live activity state exceeds encoded payload budget"
    )
    try assertMalformedState(
      LiveActivityStateEncoder(maxEncodedBytes: 0, maxRawBytes: 4096).encode(uiJsonData: #"{"ls":[]}"#),
      message: "live activity state Brotli compression failed"
    )
  }


  func testRuntimeReturnsMalformedStateBeforeCallingPlatformAdapter() async {
    let runtime = LiveActivityCommandRuntime(validator: LiveActivityPayloadValidator(maxEncodedBytes: 4096, maxDecodedBytes: 4096))
    let malformed = StartLiveActivityArgs(
      activityName: "ToneTempo Live",
      state: LiveActivityStateArgs(uiJsonData: "not base64"),
      deepLinkUrl: nil,
      staleDateMillis: nil,
      relevanceScore: nil
    )

    guard case .failure(let malformedError) = await runtime.start(malformed) else {
      return XCTFail("malformed state should fail before any platform adapter is called")
    }
    XCTAssertEqual(malformedError.code, .malformedState)
  }

  func testWidgetStateValidatorAcceptsWidgetFamilyRawValueRootsAndRejectsLegacyFamilyNames() throws {
    let validator = VoltraWidgetStateValidator(maxEncodedBytes: 4096)
    let supportedFamilies = [
      "systemSmall",
      "systemMedium",
      "systemLarge",
      "systemExtraLarge",
      "accessoryRectangular",
      "accessoryCircular",
      "accessoryInline",
    ]

    for family in supportedFamilies {
      let payload = #"{"\#(family)":{"type":"text","props":{"text":"Tempo 128"}}}"#
      XCTAssertNil(validator.validate(uiJsonData: payload), family)
    }

    let legacySmall = validator.validate(uiJsonData: #"{"small":{"type":"text","props":{"text":"Tempo 128"}}}"#)
    XCTAssertEqual(legacySmall?.code, .malformedState)
    XCTAssertEqual(legacySmall?.message, "widget state must contain at least one WidgetFamily payload")

    let noWidgetFamily = validator.validate(uiJsonData: #"{"theme":"dark","updatedAt":1785283201000}"#)
    XCTAssertEqual(noWidgetFamily?.code, .malformedState)
    XCTAssertEqual(noWidgetFamily?.message, "widget state must contain at least one WidgetFamily payload")
  }

  func testWidgetStateDecodesPlainRendererJsonAndWritesExactStorageMetadata() throws {
    let request = try decode(SetWidgetStateArgs.self, from: [
      "widgetId": "tonetempo-proof",
      "state": ["uiJsonData": #"{"systemSmall":{"type":"text","props":{"text":"Tempo 128"}}}"#],
      "deepLinkUrl": "nk-tonetempo://widget?runId=voltra-run-123",
    ])
    XCTAssertEqual(request.widgetId, "tonetempo-proof")
    XCTAssertEqual(request.deepLinkUrl, "nk-tonetempo://widget?runId=voltra-run-123")
    XCTAssertNil(VoltraWidgetStateValidator(maxEncodedBytes: 4096).validate(uiJsonData: request.state.uiJsonData))

    let runtime = VoltraWidgetStateRuntime(
      validator: VoltraWidgetStateValidator(maxEncodedBytes: 4096),
      appGroupIdentifier: "",
      allowedWidgetIds: ["tonetempo-proof"]
    )
    guard case .failure(let error) = runtime.setState(request) else {
      return XCTFail("empty app group should fail after widget ID and WidgetFamily JSON validation")
    }
    XCTAssertEqual(error.code, .missingAppGroup)

    let response = WidgetStateCommandResponse(
      widgetId: "tonetempo-proof",
      storageKeys: WidgetStorageKeys(
        widgetJson: VoltraWidgetStorageContract.widgetJson("tonetempo-proof"),
        widgetDeepLinkUrl: VoltraWidgetStorageContract.widgetDeepLinkUrl("tonetempo-proof")
      ),
      appGroupIdentifier: "group.com.inkibra.tonetempo",
      reloadedKind: VoltraWidgetStorageContract.widgetKindPrefix + "tonetempo-proof"
    )
    XCTAssertEqual(response.storageKeys.widgetJson, "Voltra_Widget_JSON_tonetempo-proof")
    XCTAssertEqual(response.storageKeys.widgetDeepLinkUrl, "Voltra_Widget_DeepLinkURL_tonetempo-proof")
    XCTAssertEqual(response.reloadedKind, "Voltra_Widget_tonetempo-proof")
  }

  func testWidgetStateRuntimeReturnsStructuredNegativeResultsBeforeStorage() throws {
    let runtime = VoltraWidgetStateRuntime(
      validator: VoltraWidgetStateValidator(maxEncodedBytes: 64),
      appGroupIdentifier: "group.com.inkibra.tonetempo",
      allowedWidgetIds: ["tonetempo-proof"]
    )

    guard case .failure(let unknown) = runtime.setState(SetWidgetStateArgs(widgetId: "missing-widget", state: LiveActivityStateArgs(uiJsonData: #"{"systemSmall":{}}"#), deepLinkUrl: nil)) else {
      return XCTFail("unknown widget should fail")
    }
    XCTAssertEqual(unknown.code, .unknownWidget)
    XCTAssertEqual(unknown.widgetId, "missing-widget")

    guard case .failure(let malformed) = runtime.setState(SetWidgetStateArgs(widgetId: "tonetempo-proof", state: LiveActivityStateArgs(uiJsonData: "not json"), deepLinkUrl: nil)) else {
      return XCTFail("malformed widget state should fail")
    }
    XCTAssertEqual(malformed.code, .malformedState)
    XCTAssertEqual(malformed.message, "widget state is not valid JSON")

    guard case .failure(let wrongRoot) = runtime.setState(SetWidgetStateArgs(widgetId: "tonetempo-proof", state: LiveActivityStateArgs(uiJsonData: "[]"), deepLinkUrl: nil)) else {
      return XCTFail("non-object widget state should fail")
    }
    XCTAssertEqual(wrongRoot.code, .malformedState)
    XCTAssertEqual(wrongRoot.message, "widget state JSON root must be an object")

    guard case .failure(let noWidgetFamily) = runtime.setState(SetWidgetStateArgs(widgetId: "tonetempo-proof", state: LiveActivityStateArgs(uiJsonData: #"{"small":{}}"#), deepLinkUrl: nil)) else {
      return XCTFail("widget state without a WidgetFamily root should fail before storage")
    }
    XCTAssertEqual(noWidgetFamily.code, .malformedState)
    XCTAssertEqual(noWidgetFamily.message, "widget state must contain at least one WidgetFamily payload")
  }

  func testWidgetErrorsEncodeStructuredFieldsAndNoTokenMaterial() throws {
    let unsupported = VoltraLiveActivityError(code: .unsupportedOs, message: "mutable Voltra widgets require iOS 14.0", minimumIosVersion: "14.0")
    let unsupportedJson = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(unsupported)) as? [String: Any])
    XCTAssertEqual(unsupportedJson["code"] as? String, "unsupportedOs")
    XCTAssertEqual(unsupportedJson["minimumIosVersion"] as? String, "14.0")
    assertNoTokenFields(unsupportedJson)

    let unknownWidget = VoltraLiveActivityError(code: .unknownWidget, message: "unknown Voltra widget ID", widgetId: "missing-widget")
    let unknownJson = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(unknownWidget)) as? [String: Any])
    XCTAssertEqual(unknownJson["code"] as? String, "unknownWidget")
    XCTAssertEqual(unknownJson["widgetId"] as? String, "missing-widget")
    assertNoTokenFields(unknownJson)
  }

  func testCommandResponsesAndErrorsEncodeNoTokenFields() throws {
    let responseData = try JSONEncoder().encode(LiveActivityCommandResponse(activityId: "activity-start-123"))
    let response = try XCTUnwrap(JSONSerialization.jsonObject(with: responseData) as? [String: Any])
    XCTAssertEqual(response["activityId"] as? String, "activity-start-123")
    assertNoTokenFields(response)

    let unknown = VoltraLiveActivityError(
      code: .unknownId,
      message: "Unknown Live Activity ID: activity-missing",
      activityId: "activity-missing",
      minimumIosVersion: nil,
      nativeCode: nil
    )
    let error = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(unknown)) as? [String: Any])
    XCTAssertEqual(error["code"] as? String, "unknownId")
    XCTAssertEqual(error["activityId"] as? String, "activity-missing")
    assertNoTokenFields(error)
  }
}

private func decode<T: Decodable>(_ type: T.Type, from value: Any) throws -> T {
  try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: value))
}

private func decode<T: Decodable>(_ type: T.Type, from value: String) throws -> T {
  try JSONDecoder().decode(type, from: JSONEncoder().encode(value))
}

private func brotliBase64(_ string: String) throws -> String {
  let input = Data(string.utf8)
  let outputCapacity = max(1024, input.count * 4)
  var output = Data(count: outputCapacity)
  let encodedCount = input.withUnsafeBytes { inputBuffer in
    output.withUnsafeMutableBytes { outputBuffer in
      compression_encode_buffer(
        outputBuffer.bindMemory(to: UInt8.self).baseAddress!,
        outputCapacity,
        inputBuffer.bindMemory(to: UInt8.self).baseAddress!,
        input.count,
        nil,
        COMPRESSION_BROTLI
      )
    }
  }
  if encodedCount == 0 { throw TestEncodingError.brotliFailed }
  output.count = encodedCount
  return output.base64EncodedString()
}

private func brotliBase64DecodedString(_ string: String) throws -> String {
  guard let input = Data(base64Encoded: string) else { throw TestEncodingError.invalidBase64 }
  var outputCapacity = 1024
  while outputCapacity <= 512 * 1024 {
    var output = Data(count: outputCapacity)
    let decodedCount = input.withUnsafeBytes { inputBuffer in
      output.withUnsafeMutableBytes { outputBuffer in
        compression_decode_buffer(
          outputBuffer.bindMemory(to: UInt8.self).baseAddress!,
          outputCapacity,
          inputBuffer.bindMemory(to: UInt8.self).baseAddress!,
          input.count,
          nil,
          COMPRESSION_BROTLI
        )
      }
    }
    if decodedCount > 0 {
      output.count = decodedCount
      guard let decoded = String(data: output, encoding: .utf8) else { throw TestEncodingError.invalidUtf8 }
      return decoded
    }
    outputCapacity *= 2
  }
  throw TestEncodingError.brotliFailed
}

private func assertMalformedState(
  _ result: EncodeLiveActivityStateNativeResult,
  message: String? = nil,
  file: StaticString = #filePath,
  line: UInt = #line
) throws {
  guard case .failure(let error) = result else {
    XCTFail("expected malformedState failure", file: file, line: line)
    return
  }
  XCTAssertEqual(error.code, .malformedState, file: file, line: line)
  if let message {
    XCTAssertEqual(error.message, message, file: file, line: line)
  }
  let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(error)) as? [String: Any], file: file, line: line)
  XCTAssertEqual(json["code"] as? String, "malformedState", file: file, line: line)
  assertNoTokenFields(json, file: file, line: line)
}


private func assertNoTokenFields(_ value: Any, file: StaticString = #filePath, line: UInt = #line) {
  let forbidden = Set([
    "token",
    "pushToken",
    "pushToStartToken",
    "updateToken",
    "activityUpdateToken",
    "inputPushToken",
    "input-push-token",
    "apnsToken",
    "bearerSecret",
    "proofBearerSecret",
  ])
  if let object = value as? [String: Any] {
    for key in object.keys {
      XCTAssertFalse(forbidden.contains(key), "forbidden token field \(key)", file: file, line: line)
    }
    for nested in object.values { assertNoTokenFields(nested, file: file, line: line) }
  } else if let array = value as? [Any] {
    for nested in array { assertNoTokenFields(nested, file: file, line: line) }
  }
}

private enum TestEncodingError: Error { case brotliFailed, invalidBase64, invalidUtf8 }
