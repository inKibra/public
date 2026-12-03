import XCTest

@testable import VisionCore

/// These run Vision for real against real photographs. There is no mock: the
/// thing worth proving is that segmentation produces a usable cutout and a
/// usable box, and a fake would assert nothing about either.
final class SubjectSegmenterTests: XCTestCase {
  private var scratch: URL!

  override func setUpWithError() throws {
    scratch = URL(fileURLWithPath: NSTemporaryDirectory())
      .appendingPathComponent("vision-core-tests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(
      at: scratch, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: scratch)
  }

  private func fixture(_ name: String) -> URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()  // -> Tests/VisionCoreTests
      .deletingLastPathComponent()  // -> Tests
      .deletingLastPathComponent()  // -> VisionCore
      .deletingLastPathComponent()  // -> ios
      .deletingLastPathComponent()  // -> tauri-plugin-vision
      .appendingPathComponent("__tests__/fixtures/\(name)")
  }

  func testPersonPhotoYieldsCutoutAndMatteGeometry() throws {
    let cutout = scratch.appendingPathComponent("person-cutout.png")

    let outcome = try SubjectSegmenter.segment(
      sourceURL: fixture("person.jpg"), cutoutURL: cutout)

    guard case .subject(let matte) = outcome else {
      return XCTFail("expected a subject, got \(outcome)")
    }

    XCTAssertTrue(
      FileManager.default.fileExists(atPath: cutout.path),
      "a subject must produce a cutout file")

    let box = matte.box
    // The box has to be a real region, inside the frame, and oriented — a
    // degenerate or inverted box would pass a mere "not nil" assertion while
    // being useless for placing type.
    XCTAssertLessThan(box.x0, box.x1)
    XCTAssertLessThan(box.y0, box.y1)
    XCTAssertGreaterThanOrEqual(box.x0, 0)
    XCTAssertGreaterThanOrEqual(box.y0, 0)
    XCTAssertLessThanOrEqual(box.x1, 1)
    XCTAssertLessThanOrEqual(box.y1, 1)

    // It must also describe a person rather than the whole frame; a box that
    // is the entire image tells a caller nothing about where to put words.
    XCTAssertLessThan(
      (box.x1 - box.x0) * (box.y1 - box.y0), 0.95,
      "a full-frame box means the mask matched everything")

    // The matte is expressed against the displayed, EXIF-oriented pixels of
    // this fixture, which is a 480x667 portrait photograph. Multiplying the
    // normalized box by anything else puts type in the wrong place.
    XCTAssertEqual(matte.sourceWidth, 480)
    XCTAssertEqual(matte.sourceHeight, 667)

    // Row coverage is a fixed-length alpha profile, one mean per band, top
    // band first, each normalised to 0...1 — never fewer/more bands than
    // declared, and never outside the alpha range that produced it.
    XCTAssertEqual(
      matte.rowCoverage.count, SubjectSegmenter.rowCoverageBinCount)
    for value in matte.rowCoverage {
      XCTAssertGreaterThanOrEqual(value, 0)
      XCTAssertLessThanOrEqual(value, 1)
    }

    let binCount = SubjectSegmenter.rowCoverageBinCount
    let binHeight = 1.0 / Double(binCount)
    let topOutside = matte.rowCoverage.indices.filter {
      Double($0 + 1) * binHeight <= box.y0 - 0.05
    }
    let bottomOutside = matte.rowCoverage.indices.filter {
      Double($0) * binHeight >= box.y1 + 0.05
    }
    XCTAssertFalse(topOutside.isEmpty, "fixture must have bands above the subject")
    XCTAssertFalse(
      bottomOutside.isEmpty, "fixture must have bands below the subject")
    for band in topOutside + bottomOutside {
      XCTAssertLessThan(
        matte.rowCoverage[band], 0.05,
        "bands outside the subject's vertical span should be nearly transparent")
    }

    let firstBoxBand = Int(box.y0 * Double(binCount))
    XCTAssertGreaterThan(firstBoxBand, 0)
    XCTAssertGreaterThan(
      matte.rowCoverage[firstBoxBand], matte.rowCoverage[firstBoxBand - 1],
      "the profile must enter the subject at its top, not from the bottom")

    let lastBoxBand = min(
      binCount - 1, Int((box.y1 - .ulpOfOne) * Double(binCount)))
    XCTAssertLessThan(lastBoxBand, binCount - 1)
    XCTAssertGreaterThan(
      matte.rowCoverage[lastBoxBand], matte.rowCoverage[lastBoxBand + 1],
      "the profile must leave the subject at its bottom, not one band early")

    let inside = matte.rowCoverage.indices.filter {
      Double($0) * binHeight >= box.y0 + 0.05
        && Double($0 + 1) * binHeight <= box.y1 - 0.05
    }
    XCTAssertGreaterThanOrEqual(
      inside.filter { matte.rowCoverage[$0] > 0.2 }.count, 2,
      "bands inside the subject's vertical span should carry clear alpha")
  }

  func testCutoutIsActuallyTransparentOutsideTheSubject() throws {
    let cutout = scratch.appendingPathComponent("alpha.png")
    _ = try SubjectSegmenter.segment(
      sourceURL: fixture("person.jpg"), cutoutURL: cutout)

    let data = try Data(contentsOf: cutout)
    guard
      let provider = CGDataProvider(data: data as CFData),
      let image = CGImage(
        pngDataProviderSource: provider, decode: nil, shouldInterpolate: false,
        intent: .defaultIntent)
    else {
      return XCTFail("cutout is not a readable PNG")
    }

    XCTAssertTrue(
      image.alphaInfo != .none && image.alphaInfo != .noneSkipLast
        && image.alphaInfo != .noneSkipFirst,
      "a cutout without an alpha channel is just the original photo")

    // A corner pixel is background in any framing of a person, so it proves
    // the mask was applied rather than the source being copied through.
    // Crop to the corner first: drawing the whole image into a 1x1 context
    // downsamples every pixel into one and measures the average, not the
    // corner.
    guard
      let corner = image.cropping(
        to: CGRect(x: 0, y: 0, width: 1, height: 1))
    else {
      return XCTFail("could not sample the corner pixel")
    }
    var pixel: [UInt8] = [0, 0, 0, 0]
    let space = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
      data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
      space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    ctx?.draw(corner, in: CGRect(x: 0, y: 0, width: 1, height: 1))
    XCTAssertEqual(pixel[3], 0, "top-left corner should be transparent")
  }

  func testPhotoWithNoPersonReportsNoSubjectAndWritesNothing() throws {
    let cutout = scratch.appendingPathComponent("should-not-exist.png")

    let outcome = try SubjectSegmenter.segment(
      sourceURL: fixture("no-person.jpg"), cutoutURL: cutout)

    XCTAssertEqual(outcome, .noSubject)
    XCTAssertFalse(
      FileManager.default.fileExists(atPath: cutout.path),
      "no subject must not leave a cutout behind for a caller to find")
  }

  func testUnreadableSourceThrowsRatherThanReportingNoSubject() throws {
    let missing = scratch.appendingPathComponent("nope.jpg")
    let cutout = scratch.appendingPathComponent("nope-cutout.png")

    // A broken input and an empty photo are different situations; collapsing
    // them would let a caller silently skip every photo it failed to read.
    XCTAssertThrowsError(
      try SubjectSegmenter.segment(sourceURL: missing, cutoutURL: cutout)
    ) { error in
      XCTAssertEqual(
        error as? SegmentationFailure, SegmentationFailure.unreadableImage)
    }
  }
}

extension SegmentationFailure: Equatable {
  public static func == (lhs: SegmentationFailure, rhs: SegmentationFailure)
    -> Bool
  {
    String(describing: lhs) == String(describing: rhs)
  }
}
