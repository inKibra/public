import Foundation
import LinkPresentation
import Photos
import TikTokOpenSDKCore
import TikTokOpenShareSDK
import UIKit

#if canImport(SharingCore)
  import SharingCore
#endif

/// Sharing out of the app with UIKit, Photos and TikTok's SDK, free of Tauri:
/// the Tauri plugin (`SharingPlugin.swift`) and the native shell's
/// `toneTempo.share` services (`recordless.tonetempo-app/apple`) both answer with it.
/// Decoding, validation, type mapping and Instagram's pasteboard shape live in
/// `SharingCore`, which is tested without this layer.
///
/// Answers are the guest's JSON shapes (`share-item.ts`): `ShareOutcome`,
/// `TikTokShareOutcome`.
@MainActor
public final class NativeSharing {
  public enum Failure: Error, LocalizedError {
    case noItems
    case noPresenter
    case instagramAppId
    case instagramNotInstalled
    case instagramNotOpened
    case photosAccess
    case tiktokNotOpened
    case tiktokSuperseded
    case tiktokResponse
    case unknownDestination(String)

    public var errorDescription: String? {
      switch self {
      case .noItems: return "No items to share"
      case .noPresenter: return "Unable to present share sheet"
      case .instagramAppId: return "Instagram Stories needs a Meta app id"
      case .instagramNotInstalled: return "Instagram is not installed"
      case .instagramNotOpened: return "Instagram could not be opened"
      case .photosAccess: return "Photos access is needed to share to TikTok"
      case .tiktokNotOpened: return "TikTok could not be opened"
      case .tiktokSuperseded: return "Superseded by a newer TikTok share"
      case .tiktokResponse: return "TikTok returned an unexpected response"
      case .unknownDestination(let destination):
        return "Unknown share destination \(destination)"
      }
    }
  }

  private let resolver = MediaResolver(
    temporaryDirectory: FileManager.default.temporaryDirectory)
  /// TikTok answers by reopening the app; the share waits here until the host
  /// hands that URL to `handleTikTokRedirect`.
  private var pendingTikTokShare: CheckedContinuation<[String: Any], Error>?

  nonisolated public init() {}

  /// Decodes a guest payload (`JSONSerialization` objects) as `T`.
  public static func decode<T: Decodable>(_ type: T.Type, from payload: Any) throws -> T {
    let data = try JSONSerialization.data(withJSONObject: payload)
    return try JSONDecoder().decode(type, from: data)
  }

  // MARK: - Share sheet

  /// The system share sheet with every item, each under its own type, over
  /// the top view controller: `{status: completed, activityType?}` or
  /// `{status: cancelled}`.
  public func share(_ items: [ShareItem]) async throws -> [String: Any] {
    guard !items.isEmpty else { throw Failure.noItems }
    var sources: [Any] = []
    for item in items { sources.append(try await activityItem(for: item)) }
    guard let presenter = Self.topViewController() else { throw Failure.noPresenter }
    let controller = UIActivityViewController(activityItems: sources, applicationActivities: nil)
    if let popover = controller.popoverPresentationController {
      popover.sourceView = presenter.view
      popover.sourceRect = CGRect(
        x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 0, height: 0)
      popover.permittedArrowDirections = []
    }
    return try await withCheckedThrowingContinuation { continuation in
      controller.completionWithItemsHandler = { activityType, completed, _, error in
        if let error {
          continuation.resume(throwing: error)
        } else if completed {
          var outcome: [String: Any] = ["status": "completed"]
          if let activityType { outcome["activityType"] = activityType.rawValue }
          continuation.resume(returning: outcome)
        } else {
          continuation.resume(returning: ["status": "cancelled"])
        }
      }
      presenter.present(controller, animated: true)
    }
  }

  private func activityItem(for item: ShareItem) async throws -> Any {
    switch item {
    case .text(let text):
      return TypedItemSource(item: text as NSString, type: "public.plain-text", preview: nil)
    case .url(let url):
      return TypedItemSource(item: url as NSURL, type: "public.url", preview: nil)
    case .image(let media), .video(let media):
      let file = try await resolver.localURL(for: media.source)
      return TypedItemSource(item: file as NSURL, type: media.mimeType.utiIdentifier, preview: nil)
    case .rich(let title, let url, let image):
      let metadata = LPLinkMetadata()
      metadata.title = title
      metadata.originalURL = url
      metadata.url = url
      if let image {
        let file = try await resolver.localURL(for: image.source)
        metadata.imageProvider = NSItemProvider(contentsOf: file)
        metadata.iconProvider = metadata.imageProvider
      }
      return TypedItemSource(item: url as NSURL, type: "public.url", preview: metadata)
    }
  }

  // MARK: - Destinations

  /// Whether `destination` (`instagram-stories`, `tiktok`) is installed.
  public func isAvailable(_ destination: String) throws -> Bool {
    switch destination {
    case "instagram-stories":
      return UIApplication.shared.canOpenURL(URL(string: "\(InstagramStories.scheme)://share")!)
    case "tiktok":
      return tiktokAppSchemes.contains { scheme in
        UIApplication.shared.canOpenURL(URL(string: "\(scheme)://")!)
      }
    default:
      throw Failure.unknownDestination(destination)
    }
  }

  /// Instagram's story composer with the content, once Instagram opened.
  public func shareToInstagramStories(_ request: InstagramStories.Request) async throws {
    guard let url = InstagramStories.url(appId: request.appId) else {
      throw Failure.instagramAppId
    }
    let backgroundData = try Data(
      contentsOf: try await resolver.localURL(for: request.background.source))
    var stickerData: Data?
    if let sticker = request.sticker {
      stickerData = try Data(contentsOf: try await resolver.localURL(for: sticker.source))
    }
    let item = InstagramStories.pasteboardItem(
      background: request.background.isVideo ? .video(backgroundData) : .image(backgroundData),
      sticker: stickerData,
      topColor: request.topColor,
      bottomColor: request.bottomColor,
      contentURL: request.contentUrl)
    guard UIApplication.shared.canOpenURL(url) else { throw Failure.instagramNotInstalled }
    UIPasteboard.general.setItems(
      [item],
      options: [.expirationDate: Date().addingTimeInterval(InstagramStories.pasteboardLifetime)])
    guard await UIApplication.shared.open(url) else { throw Failure.instagramNotOpened }
  }

  /// TikTok's composer with the media (saved to Photos first, as TikTok only
  /// takes library assets): `{status: shared | cancelled}` or
  /// `{status: failed, errorCode, description?}` once TikTok answers.
  public func shareToTikTok(_ request: TikTokShareSpec) async throws -> [String: Any] {
    guard await Self.requestAddOnlyPhotosAccess() else { throw Failure.photosAccess }
    var files: [URL] = []
    for media in request.media.items {
      files.append(try await resolver.localURL(for: media.source))
    }
    let identifiers = try await Self.saveToPhotos(files, asVideo: request.media.kind == .video)
    let share = TikTokShareRequest(
      localIdentifiers: identifiers,
      mediaType: request.media.kind == .video ? .video : .image,
      redirectURI: request.redirectUri.absoluteString)
    if request.format == .greenScreen { share.shareFormat = .greenScreen }
    pendingTikTokShare?.resume(throwing: Failure.tiktokSuperseded)
    pendingTikTokShare = nil
    return try await withCheckedThrowingContinuation { continuation in
      pendingTikTokShare = continuation
      let sent = share.send { [weak self] response in
        guard let self, let pending = self.pendingTikTokShare else { return }
        self.pendingTikTokShare = nil
        guard let response = response as? TikTokShareResponse else {
          pending.resume(throwing: Failure.tiktokResponse)
          return
        }
        switch response.errorCode {
        case .noError:
          pending.resume(returning: ["status": "shared"])
        case .cancelled:
          pending.resume(returning: ["status": "cancelled"])
        default:
          var outcome: [String: Any] = [
            "status": "failed", "errorCode": response.errorCode.rawValue,
          ]
          if let description = response.errorDescription { outcome["description"] = description }
          pending.resume(returning: outcome)
        }
      }
      if !sent {
        pendingTikTokShare = nil
        continuation.resume(throwing: Failure.tiktokNotOpened)
      }
    }
  }

  /// Hands a URL the app was opened with to TikTok's SDK: `true` when it was
  /// TikTok's reply (settling the pending share), `false` when it is the app's.
  public static func handleTikTokRedirect(_ url: URL) -> Bool {
    TikTokURLHandler.handleOpenURL(url)
  }

  // MARK: - UIKit and Photos

  private static func topViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    guard
      let root = scene?.windows.first(where: { $0.isKeyWindow })?.rootViewController
        ?? scene?.windows.first?.rootViewController
    else { return nil }
    var top = root
    while let presented = top.presentedViewController { top = presented }
    return top
  }

  private static func requestAddOnlyPhotosAccess() async -> Bool {
    // The apps' floor is iOS 26; the check keeps the plugin buildable for
    // hosts (and standalone builds) with a lower deployment target.
    guard #available(iOS 14, *) else { return false }
    let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
    return status == .authorized || status == .limited
  }

  private static func saveToPhotos(_ files: [URL], asVideo: Bool) async throws -> [String] {
    var identifiers: [String] = []
    try await PHPhotoLibrary.shared().performChanges {
      for file in files {
        let creation = PHAssetCreationRequest.forAsset()
        creation.addResource(with: asVideo ? .video : .photo, fileURL: file, options: nil)
        if let placeholder = creation.placeholderForCreatedAsset {
          identifiers.append(placeholder.localIdentifier)
        }
      }
    }
    return identifiers
  }
}

/// Offers one item under an explicit UTI, and a rich preview for links, so
/// each receiving app sees exactly what it is getting.
private final class TypedItemSource: NSObject, UIActivityItemSource {
  private let item: Any
  private let type: String
  private let preview: LPLinkMetadata?

  init(item: Any, type: String, preview: LPLinkMetadata?) {
    self.item = item
    self.type = type
    self.preview = preview
  }

  func activityViewControllerPlaceholderItem(_ controller: UIActivityViewController) -> Any {
    item
  }

  func activityViewController(
    _ controller: UIActivityViewController,
    itemForActivityType activityType: UIActivity.ActivityType?
  ) -> Any? {
    item
  }

  func activityViewController(
    _ controller: UIActivityViewController,
    dataTypeIdentifierForActivityType activityType: UIActivity.ActivityType?
  ) -> String {
    type
  }

  func activityViewControllerLinkMetadata(_ controller: UIActivityViewController)
    -> LPLinkMetadata?
  {
    preview
  }
}
