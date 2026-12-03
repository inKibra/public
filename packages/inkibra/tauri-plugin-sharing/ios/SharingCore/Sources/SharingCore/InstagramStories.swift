import Foundation

/// Instagram's documented Stories share: pasteboard keys plus a URL scheme.
/// https://developers.facebook.com/docs/instagram-platform/sharing-to-stories
public enum InstagramStories {
  public static let scheme = "instagram-stories"
  public static let backgroundImageKey = "com.instagram.sharedSticker.backgroundImage"
  public static let backgroundVideoKey = "com.instagram.sharedSticker.backgroundVideo"
  public static let stickerImageKey = "com.instagram.sharedSticker.stickerImage"
  public static let topColorKey = "com.instagram.sharedSticker.backgroundTopColor"
  public static let bottomColorKey = "com.instagram.sharedSticker.backgroundBottomColor"
  public static let contentURLKey = "com.instagram.sharedSticker.contentURL"
  /// Instagram's pasteboard items are only meant to outlive the hand-off.
  public static let pasteboardLifetime: TimeInterval = 5 * 60

  public enum Background: Equatable {
    case image(Data)
    case video(Data)
  }

  public struct Request: Decodable {
    public let appId: String
    public let background: BackgroundSource
    public let sticker: ShareMedia?
    public let topColor: String?
    public let bottomColor: String?
    public let contentUrl: String?
  }

  /// An image (JPEG, PNG or HEIC) or an MP4 video; Instagram plays no other.
  public struct BackgroundSource: Decodable {
    public let isVideo: Bool
    public let source: ShareMediaSource
    public let mimeType: ShareMediaType

    private enum CodingKeys: String, CodingKey { case kind, source, mimeType }

    public init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      let kind = try container.decode(String.self, forKey: .kind)
      let mimeType = try container.decode(ShareMediaType.self, forKey: .mimeType)
      switch (kind, mimeType) {
      case ("video", .mp4): isVideo = true
      case ("image", .jpeg), ("image", .png), ("image", .heic): isVideo = false
      default:
        throw DecodingError.dataCorruptedError(
          forKey: .mimeType, in: container,
          debugDescription: "Stories take an image or an MP4 video background")
      }
      self.mimeType = mimeType
      source = try container.decode(ShareMediaSource.self, forKey: .source)
    }
  }

  /// `instagram-stories://share?source_application=<Meta app id>`.
  public static func url(appId: String) -> URL? {
    guard !appId.isEmpty else { return nil }
    var components = URLComponents()
    components.scheme = scheme
    components.host = "share"
    components.queryItems = [URLQueryItem(name: "source_application", value: appId)]
    return components.url
  }

  /// The single pasteboard item Instagram reads. Colours are only meaningful
  /// with an image background, which may not fill the 9:16 frame.
  public static func pasteboardItem(
    background: Background,
    sticker: Data?,
    topColor: String?,
    bottomColor: String?,
    contentURL: String?
  ) -> [String: Any] {
    var item: [String: Any] = [:]
    switch background {
    case .image(let data): item[backgroundImageKey] = data
    case .video(let data): item[backgroundVideoKey] = data
    }
    if let sticker { item[stickerImageKey] = sticker }
    if case .image = background {
      if let topColor { item[topColorKey] = topColor }
      if let bottomColor { item[bottomColorKey] = bottomColor }
    }
    if let contentURL { item[contentURLKey] = contentURL }
    return item
  }
}
