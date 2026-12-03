import Foundation
import UniformTypeIdentifiers

/// Where a shared file comes from; mirrors the guest `ShareMediaSource`.
public enum ShareMediaSource: Decodable, Equatable {
  /// A `file://` URI inside the app sandbox.
  case file(URL)
  /// An `https://` URL downloaded into the temporary directory before sharing.
  case remote(URL, fileName: String)

  private enum CodingKeys: String, CodingKey { case type, uri, url, fileName }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    switch try container.decode(String.self, forKey: .type) {
    case "file":
      let uri = try container.decode(String.self, forKey: .uri)
      guard let url = URL(string: uri), url.isFileURL else {
        throw DecodingError.dataCorruptedError(
          forKey: .uri, in: container, debugDescription: "Expected a file:// URI")
      }
      self = .file(url)
    case "remote":
      let raw = try container.decode(String.self, forKey: .url)
      guard let url = URL(string: raw), url.scheme == "https" else {
        throw DecodingError.dataCorruptedError(
          forKey: .url, in: container, debugDescription: "Expected an https:// URL")
      }
      let fileName = try container.decode(String.self, forKey: .fileName)
      guard !fileName.isEmpty, !fileName.contains("/") else {
        throw DecodingError.dataCorruptedError(
          forKey: .fileName, in: container, debugDescription: "Expected a bare file name")
      }
      self = .remote(url, fileName: fileName)
    case let other:
      throw DecodingError.dataCorruptedError(
        forKey: .type, in: container, debugDescription: "Unknown media source \(other)")
    }
  }
}

/// The MIME types the guest may send, each with the UTI receivers expect.
public enum ShareMediaType: String, Decodable, Equatable {
  case jpeg = "image/jpeg"
  case png = "image/png"
  case heic = "image/heic"
  case mp4 = "video/mp4"
  case quickTime = "video/quicktime"

  /// The Uniform Type Identifier receivers expect for this media.
  public var utiIdentifier: String {
    switch self {
    case .jpeg: return "public.jpeg"
    case .png: return "public.png"
    case .heic: return "public.heic"
    case .mp4: return "public.mpeg-4"
    case .quickTime: return "com.apple.quicktime-movie"
    }
  }

  @available(iOS 14.0, macOS 11.0, *)
  public var utType: UTType {
    switch self {
    case .jpeg: return .jpeg
    case .png: return .png
    case .heic: return .heic
    case .mp4: return .mpeg4Movie
    case .quickTime: return .quickTimeMovie
    }
  }

  public var isVideo: Bool { self == .mp4 || self == .quickTime }
}

public struct ShareMedia: Decodable, Equatable {
  public let source: ShareMediaSource
  public let mimeType: ShareMediaType
}

/// One thing to hand to another app; mirrors the guest `ShareItem` union.
public enum ShareItem: Decodable, Equatable {
  case text(String)
  case url(URL)
  case image(ShareMedia)
  case video(ShareMedia)
  case rich(title: String, url: URL, image: ShareMedia?)

  private enum CodingKeys: String, CodingKey {
    case kind, text, url, title, image, source, mimeType
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    func decodeURL() throws -> URL {
      let raw = try container.decode(String.self, forKey: .url)
      guard let url = URL(string: raw), url.scheme != nil else {
        throw DecodingError.dataCorruptedError(
          forKey: .url, in: container, debugDescription: "Expected an absolute URL")
      }
      return url
    }
    switch try container.decode(String.self, forKey: .kind) {
    case "text":
      self = .text(try container.decode(String.self, forKey: .text))
    case "url":
      self = .url(try decodeURL())
    case "image":
      let media = try ShareMedia(from: decoder)
      guard !media.mimeType.isVideo else {
        throw DecodingError.dataCorruptedError(
          forKey: .mimeType, in: container, debugDescription: "Image item with a video type")
      }
      self = .image(media)
    case "video":
      let media = try ShareMedia(from: decoder)
      guard media.mimeType.isVideo else {
        throw DecodingError.dataCorruptedError(
          forKey: .mimeType, in: container, debugDescription: "Video item with an image type")
      }
      self = .video(media)
    case "rich":
      self = .rich(
        title: try container.decode(String.self, forKey: .title),
        url: try decodeURL(),
        image: try container.decodeIfPresent(ShareMedia.self, forKey: .image))
    case let other:
      throw DecodingError.dataCorruptedError(
        forKey: .kind, in: container, debugDescription: "Unknown share item \(other)")
    }
  }

  /// Every file this item needs on disk before it can be presented.
  public var media: [ShareMedia] {
    switch self {
    case .text, .url: return []
    case .image(let media), .video(let media): return [media]
    case .rich(_, _, let image): return image.map { [$0] } ?? []
    }
  }
}

public struct ShareItemsRequest: Decodable {
  public let items: [ShareItem]
}
