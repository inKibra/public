import XCTest
import UniformTypeIdentifiers
@testable import SharingCore

final class ShareItemDecodingTests: XCTestCase {
  private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(type, from: Data(json.utf8))
  }

  func testDecodesEveryKindTheGuestSends() throws {
    let request = try decode(ShareItemsRequest.self, """
      { "items": [
        { "kind": "text", "text": "Leg day done" },
        { "kind": "url", "url": "https://tonetempo.com/tt/routines/1" },
        { "kind": "image", "source": { "type": "file", "uri": "file:///tmp/card.png" },
          "mimeType": "image/png" },
        { "kind": "video", "source": { "type": "remote",
          "url": "https://c.inkibra.com/recap.mp4", "fileName": "recap.mp4" },
          "mimeType": "video/mp4" },
        { "kind": "rich", "title": "Morning run", "url": "https://tonetempo.com/tt/u/1" }
      ] }
      """)
    XCTAssertEqual(request.items.count, 5)
    XCTAssertEqual(request.items[0], .text("Leg day done"))
    XCTAssertEqual(
      request.items[3].media.first?.source,
      .remote(URL(string: "https://c.inkibra.com/recap.mp4")!, fileName: "recap.mp4"))
    XCTAssertEqual(request.items[3].media.first?.mimeType.utType, .mpeg4Movie)
    XCTAssertEqual(request.items[4].media, [])
  }

  func testIdentifiersAgreeWithTheSystemTypes() {
    for type in [ShareMediaType.jpeg, .png, .heic, .mp4, .quickTime] {
      XCTAssertEqual(type.utiIdentifier, type.utType.identifier)
    }
  }

  func testEachTypeMapsToTheUTIReceiversExpect() {
    XCTAssertEqual(ShareMediaType.jpeg.utType.identifier, "public.jpeg")
    XCTAssertEqual(ShareMediaType.png.utType.identifier, "public.png")
    XCTAssertEqual(ShareMediaType.heic.utType.identifier, "public.heic")
    XCTAssertEqual(ShareMediaType.mp4.utType.identifier, "public.mpeg-4")
    XCTAssertEqual(ShareMediaType.quickTime.utType.identifier, "com.apple.quicktime-movie")
  }

  func testRejectsMismatchedOrUnsafeMedia() {
    XCTAssertThrowsError(try decode(ShareItem.self, """
      { "kind": "image", "source": { "type": "file", "uri": "file:///a.mp4" },
        "mimeType": "video/mp4" }
      """))
    XCTAssertThrowsError(try decode(ShareItem.self, """
      { "kind": "video", "source": { "type": "remote", "url": "http://x/a.mp4",
        "fileName": "a.mp4" }, "mimeType": "video/mp4" }
      """), "remote media must be https")
    XCTAssertThrowsError(try decode(ShareItem.self, """
      { "kind": "image", "source": { "type": "remote", "url": "https://x/a.png",
        "fileName": "../a.png" }, "mimeType": "image/png" }
      """), "file names may not escape the download directory")
    XCTAssertThrowsError(try decode(ShareItem.self, """
      { "kind": "image", "source": { "type": "file", "uri": "https://x/a.png" },
        "mimeType": "image/png" }
      """), "file sources must be file URLs")
  }
}

final class MediaResolverTests: XCTestCase {
  func testDownloadsRemoteMediaUnderItsDeclaredName() async throws {
    let temp = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    let resolver = MediaResolver(temporaryDirectory: temp) { _ in (Data([1, 2, 3]), 200) }
    let local = try await resolver.localURL(
      for: .remote(URL(string: "https://c.inkibra.com/x")!, fileName: "recap.mp4"))
    XCTAssertEqual(local.lastPathComponent, "recap.mp4")
    XCTAssertEqual(try Data(contentsOf: local), Data([1, 2, 3]))
  }

  func testFailedDownloadsAndMissingFilesReject() async {
    let temp = FileManager.default.temporaryDirectory
    let resolver = MediaResolver(temporaryDirectory: temp) { _ in (Data(), 403) }
    let remote = URL(string: "https://c.inkibra.com/x")!
    do {
      _ = try await resolver.localURL(for: .remote(remote, fileName: "a.png"))
      XCTFail("expected a download failure")
    } catch {
      XCTAssertEqual(error as? MediaResolverError, .download(remote, status: 403))
    }
    let missing = temp.appendingPathComponent(UUID().uuidString)
    do {
      _ = try await resolver.localURL(for: .file(missing))
      XCTFail("expected a missing file")
    } catch {
      XCTAssertEqual(error as? MediaResolverError, .missingFile(missing))
    }
  }
}

final class InstagramStoriesTests: XCTestCase {
  func testBuildsTheDocumentedShareURL() {
    XCTAssertEqual(
      InstagramStories.url(appId: "1234567890")?.absoluteString,
      "instagram-stories://share?source_application=1234567890")
    XCTAssertNil(InstagramStories.url(appId: ""))
  }

  func testVideoBackgroundCarriesNoColours() {
    let item = InstagramStories.pasteboardItem(
      background: .video(Data([9])), sticker: Data([7]),
      topColor: "#071a12", bottomColor: "#ef4d28",
      contentURL: "https://tonetempo.com/tt/r/1")
    XCTAssertEqual(item[InstagramStories.backgroundVideoKey] as? Data, Data([9]))
    XCTAssertEqual(item[InstagramStories.stickerImageKey] as? Data, Data([7]))
    XCTAssertNil(item[InstagramStories.topColorKey])
    XCTAssertEqual(
      item[InstagramStories.contentURLKey] as? String, "https://tonetempo.com/tt/r/1")
  }

  func testImageBackgroundKeepsColours() {
    let item = InstagramStories.pasteboardItem(
      background: .image(Data([1])), sticker: nil,
      topColor: "#071a12", bottomColor: "#ef4d28", contentURL: nil)
    XCTAssertEqual(item[InstagramStories.backgroundImageKey] as? Data, Data([1]))
    XCTAssertEqual(item[InstagramStories.topColorKey] as? String, "#071a12")
    XCTAssertEqual(item[InstagramStories.bottomColorKey] as? String, "#ef4d28")
    XCTAssertNil(item[InstagramStories.stickerImageKey])
  }

  func testOnlyMP4VideoBackgroundsDecode() throws {
    let request = try JSONDecoder().decode(InstagramStories.Request.self, from: Data("""
      { "appId": "1", "background": { "kind": "video",
        "source": { "type": "file", "uri": "file:///a.mp4" }, "mimeType": "video/mp4" } }
      """.utf8))
    XCTAssertTrue(request.background.isVideo)
    XCTAssertThrowsError(try JSONDecoder().decode(InstagramStories.Request.self, from: Data("""
      { "appId": "1", "background": { "kind": "video",
        "source": { "type": "file", "uri": "file:///a.mov" }, "mimeType": "video/quicktime" } }
      """.utf8)))
  }
}

final class TikTokShareSpecTests: XCTestCase {
  private func media(_ count: Int, _ type: String) -> String {
    (0..<count).map { index in
      #"{ "source": { "type": "file", "uri": "file:///m\#(index)" }, "mimeType": "\#(type)" }"#
    }.joined(separator: ",")
  }

  private func request(kind: String, _ items: String) throws -> TikTokShareSpec {
    try JSONDecoder().decode(TikTokShareSpec.self, from: Data("""
      { "redirectUri": "https://tonetempo.com/tt/share/tiktok",
        "media": { "kind": "\(kind)", "items": [\(items)] } }
      """.utf8))
  }

  func testAcceptsOneVideoOrUpToThirtyFiveImages() throws {
    XCTAssertEqual(try request(kind: "video", media(1, "video/mp4")).media.items.count, 1)
    XCTAssertEqual(try request(kind: "image", media(35, "image/jpeg")).media.items.count, 35)
  }

  func testRejectsWhatTikTokRefuses() {
    XCTAssertThrowsError(try request(kind: "video", media(2, "video/mp4")))
    XCTAssertThrowsError(try request(kind: "image", media(36, "image/jpeg")))
    XCTAssertThrowsError(try request(kind: "image", media(1, "video/mp4")))
    XCTAssertThrowsError(try request(kind: "image", ""))
  }
}
