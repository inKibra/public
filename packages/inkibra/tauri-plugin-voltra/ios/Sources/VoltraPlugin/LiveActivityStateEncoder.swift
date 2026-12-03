// Voltra's Live Activity state encoding, apart from Tauri: a layout's JSON,
// Brotli-compressed and base64-encoded as the widget extension reads it. The
// plugin encodes with it; an app without Tauri compiles this one file into
// its own target (ToneTempo's Native Shell app, for its alarms' layouts).

import Compression
import Foundation

enum VoltraLiveActivityErrorCode: String, Codable, Sendable {
  case unsupportedOs
  case deniedAuthorization
  case malformedState
  case unknownId
  case unknownWidget
  case missingAppGroup
  case storageFailure
  case nativeFailure
}

struct VoltraLiveActivityError: Error, Codable, Sendable {
  let code: VoltraLiveActivityErrorCode
  let message: String
  let activityId: String?
  let minimumIosVersion: String?
  let widgetId: String?
  let nativeCode: String?

  init(code: VoltraLiveActivityErrorCode, message: String, activityId: String? = nil, widgetId: String? = nil, minimumIosVersion: String? = nil, nativeCode: String? = nil) {
    self.code = code
    self.message = message
    self.activityId = activityId
    self.widgetId = widgetId
    self.minimumIosVersion = minimumIosVersion
    self.nativeCode = nativeCode
  }
}

struct EncodeLiveActivityStateResponse: Codable, Sendable { let uiJsonData: String }

enum EncodeLiveActivityStateNativeResult: Sendable {
  case success(EncodeLiveActivityStateResponse)
  case failure(VoltraLiveActivityError)
}

struct LiveActivityStateEncoder: Sendable {
  let maxEncodedBytes: Int
  let maxRawBytes: Int

  init(maxEncodedBytes: Int = 64 * 1024, maxRawBytes: Int = 512 * 1024) {
    self.maxEncodedBytes = maxEncodedBytes
    self.maxRawBytes = maxRawBytes
  }

  func encode(uiJsonData: String) -> EncodeLiveActivityStateNativeResult {
    guard let raw = uiJsonData.data(using: .utf8) else {
      return .failure(VoltraLiveActivityError(code: .malformedState, message: "live activity state is not UTF-8"))
    }
    guard raw.count <= maxRawBytes else {
      return .failure(VoltraLiveActivityError(code: .malformedState, message: "live activity state exceeds raw payload budget"))
    }
    do {
      let root = try JSONSerialization.jsonObject(with: raw, options: [.fragmentsAllowed])
      guard root is [String: Any] || root is [Any] else {
        return .failure(VoltraLiveActivityError(code: .malformedState, message: "live activity state JSON root must be an object or array"))
      }
    } catch {
      return .failure(VoltraLiveActivityError(code: .malformedState, message: "live activity state is not valid JSON"))
    }
    let maxCompressedBytes = (maxEncodedBytes / 4) * 3
    guard maxCompressedBytes > 0 else {
      return .failure(VoltraLiveActivityError(code: .malformedState, message: "live activity state Brotli compression failed"))
    }
    var output = Data(count: maxCompressedBytes)
    let compressedCount = raw.withUnsafeBytes { inputBuffer in
      output.withUnsafeMutableBytes { outputBuffer in
        compression_encode_buffer(
          outputBuffer.bindMemory(to: UInt8.self).baseAddress!,
          maxCompressedBytes,
          inputBuffer.bindMemory(to: UInt8.self).baseAddress!,
          raw.count,
          nil,
          COMPRESSION_BROTLI
        )
      }
    }
    guard compressedCount > 0 else {
      return .failure(VoltraLiveActivityError(code: .malformedState, message: "live activity state exceeds encoded payload budget"))
    }
    output.count = compressedCount
    let encoded = output.base64EncodedString()
    guard let encodedBytes = encoded.data(using: .utf8), encodedBytes.count <= maxEncodedBytes else {
      return .failure(VoltraLiveActivityError(code: .malformedState, message: "live activity state exceeds encoded payload budget"))
    }
    return .success(EncodeLiveActivityStateResponse(uiJsonData: encoded))
  }
}
