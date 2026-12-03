import Foundation

/// The guest's TikTok Share Kit request, decoded and checked before anything
/// is saved to Photos: TikTok accepts up to 35 images or exactly one video.
public struct TikTokShareSpec: Decodable {
  public enum Kind: String, Decodable { case image, video }
  public enum Format: String, Decodable { case `default`, greenScreen }

  public struct Media: Decodable {
    public let kind: Kind
    public let items: [ShareMedia]
  }

  public static let maximumImages = 35

  public let redirectUri: URL
  public let media: Media
  public let format: Format?

  private enum CodingKeys: String, CodingKey { case redirectUri, media, format }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let raw = try container.decode(String.self, forKey: .redirectUri)
    guard let redirect = URL(string: raw), redirect.scheme == "https" else {
      throw DecodingError.dataCorruptedError(
        forKey: .redirectUri, in: container,
        debugDescription: "TikTok requires an https universal link")
    }
    let media = try container.decode(Media.self, forKey: .media)
    let valid: Bool
    switch media.kind {
    case .image:
      valid = (1...Self.maximumImages).contains(media.items.count)
        && media.items.allSatisfy { !$0.mimeType.isVideo }
    case .video:
      valid = media.items.count == 1 && media.items.allSatisfy { $0.mimeType.isVideo }
    }
    guard valid else {
      throw DecodingError.dataCorruptedError(
        forKey: .media, in: container,
        debugDescription: "TikTok takes 1-35 images or exactly one video")
    }
    redirectUri = redirect
    self.media = media
    format = try container.decodeIfPresent(Format.self, forKey: .format)
  }
}

/// TikTok's app URL schemes (international and US builds). Declared in the
/// host's `LSApplicationQueriesSchemes`, they answer "is TikTok installed".
public let tiktokAppSchemes = ["snssdk1233", "snssdk1180"]
