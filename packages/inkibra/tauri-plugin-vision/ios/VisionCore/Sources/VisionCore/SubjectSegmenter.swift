// Person segmentation and subject geometry, on device, using Vision.
//
// Two outputs, not one. The cutout is the obvious product; the SUBJECT BOX is
// what lets a caller place type behind or around the person instead of on top
// of them, and it is measured from the mask itself rather than taken from a
// detector rectangle — the mask is what actually gets composited, so its
// extent is the truth.
//
// "No person in this photo" is a RESULT, not an error. Most photos in a
// library are equipment, food, or scenery; a caller asking for a matte on all
// of them must be able to tell "nobody here" from "segmentation broke".
import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation
import Vision

/// Normalised to the source image, origin top-left, values 0...1.
public struct SubjectBox: Equatable {
  public let x0: Double
  public let y0: Double
  public let x1: Double
  public let y1: Double
}

/// A segmented subject's full geometry: where it sits in the frame, the
/// pixel dimensions of the frame `box` is normalised against, and how alpha
/// coverage varies down the frame. All three come from the same single scan
/// over the alpha mask, so there is exactly one place alpha is ever measured.
public struct SubjectMatte: Equatable {
  public let box: SubjectBox
  /// Pixel width/height of the oriented source image (after EXIF
  /// correction) that `box` is normalised against.
  public let sourceWidth: Int
  public let sourceHeight: Int
  /// Mean 8-bit alpha, normalised to 0...1, for each of
  /// `SubjectSegmenter.rowCoverageBinCount` equal horizontal bands of the
  /// alpha mask, top band first.
  public let rowCoverage: [Double]
}

public enum SegmentationOutcome: Equatable {
  /// An alpha cutout was written and the subject's geometry is `matte`.
  case subject(SubjectMatte)
  /// Vision ran and found no person. Not a failure.
  case noSubject
}

public enum SegmentationFailure: Error {
  case unreadableImage
  case visionFailed(String)
  case cutoutWriteFailed
}

public enum SubjectSegmenter {
  /// Smallest fraction of the frame a person must occupy to be worth cutting
  /// out. A floor exists because Vision will happily segment a distant
  /// silhouette that covers a fraction of a percent, and compositing that as a
  /// "subject" produces a few stray pixels rather than a person. The value is
  /// a PRODUCT policy, not a fact about segmentation, so it is a parameter the
  /// caller can override rather than a constant buried in here — pass 0 to
  /// accept anything Vision finds.
  public static let defaultMinimumCoverage = 0.005

  /// Number of equal horizontal bands `rowCoverage` divides the alpha mask
  /// into — fixed, not caller-configurable, since it is a shape every
  /// downstream consumer (bridge, library, geometry law) must agree on.
  public static let rowCoverageBinCount = 48

  /// Segments the person out of `sourceURL`, writing an alpha PNG to
  /// `cutoutURL` when one is found. Returns `.noSubject` without writing when
  /// the photo has no person in it, or when the person found is smaller than
  /// `minimumCoverage` of the frame.
  public static func segment(
    sourceURL: URL,
    cutoutURL: URL,
    minimumCoverage: Double = defaultMinimumCoverage
  ) throws -> SegmentationOutcome {
    guard let loaded = CIImage(contentsOf: sourceURL) else {
      throw SegmentationFailure.unreadableImage
    }
    /*
     * Bake EXIF orientation in BEFORE Vision sees the pixels. A phone camera
     * writes the sensor buffer plus a rotation flag, so a portrait photo is
     * very often a landscape buffer that only a viewer rotates. Segmenting the
     * unrotated buffer finds the person sideways, and every number downstream
     * — the subject box, its coverage, the cutout itself — describes an image
     * nobody will ever see. `oriented(forExifOrientation:)` is a no-op when
     * there is no flag, so this costs nothing for an already-upright photo.
     */
    let source =
      loaded.properties[kCGImagePropertyOrientation as String]
      .flatMap { $0 as? NSNumber }
      .map { loaded.oriented(forExifOrientation: Int32(truncating: $0)) }
      ?? loaded

    let request = VNGeneratePersonSegmentationRequest()
    request.qualityLevel = .accurate
    request.outputPixelFormat = kCVPixelFormatType_OneComponent8

    do {
      try VNImageRequestHandler(ciImage: source, options: [:]).perform([request])
    } catch {
      throw SegmentationFailure.visionFailed(String(describing: error))
    }

    guard let maskBuffer = request.results?.first?.pixelBuffer else {
      return .noSubject
    }

    guard let extent = boundingBox(of: maskBuffer),
      extent.coverage >= minimumCoverage
    else {
      return .noSubject
    }

    let mask = CIImage(cvPixelBuffer: maskBuffer).transformed(
      by: CGAffineTransform(
        scaleX: source.extent.width / CGFloat(CVPixelBufferGetWidth(maskBuffer)),
        y: source.extent.height / CGFloat(CVPixelBufferGetHeight(maskBuffer))
      )
    )

    let blend = CIFilter.blendWithMask()
    blend.inputImage = source
    blend.maskImage = mask
    blend.backgroundImage = CIImage.empty()
    guard let composited = blend.outputImage?.cropped(to: source.extent) else {
      throw SegmentationFailure.cutoutWriteFailed
    }

    let context = CIContext()
    guard
      let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
      let png = context.pngRepresentation(
        of: composited,
        format: .RGBA8,
        colorSpace: colorSpace
      )
    else {
      throw SegmentationFailure.cutoutWriteFailed
    }
    do {
      try png.write(to: cutoutURL)
    } catch {
      throw SegmentationFailure.cutoutWriteFailed
    }

    return .subject(
      SubjectMatte(
        box: extent.normalised,
        sourceWidth: Int(source.extent.width.rounded()),
        sourceHeight: Int(source.extent.height.rounded()),
        rowCoverage: extent.rowCoverage
      )
    )
  }

  private struct MaskExtent {
    let normalised: SubjectBox
    /// Fraction of the frame the subject covers; used to reject noise matches.
    let coverage: Double
    /// Mean 8-bit alpha per horizontal band, normalised to 0...1; exactly
    /// `SubjectSegmenter.rowCoverageBinCount` values, top band first.
    let rowCoverage: [Double]
  }

  /// Scans the 8-bit mask once for lit pixels — building the subject's
  /// bounding box — while also accumulating each row into one of
  /// `SubjectSegmenter.rowCoverageBinCount` horizontal bands, so mean row
  /// alpha comes out of the same pass rather than a second scan. Reading the
  /// mask directly is deliberate: a detector rectangle says where Vision
  /// thinks a person is, while this says what will actually be drawn.
  private static func boundingBox(of buffer: CVPixelBuffer) -> MaskExtent? {
    CVPixelBufferLockBaseAddress(buffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }

    guard let base = CVPixelBufferGetBaseAddress(buffer) else { return nil }
    let width = CVPixelBufferGetWidth(buffer)
    let height = CVPixelBufferGetHeight(buffer)
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    let pixels = base.assumingMemoryBound(to: UInt8.self)

    // Half-lit counts as subject: mask edges are feathered, and thresholding
    // at the midpoint keeps the box on the silhouette rather than its halo.
    let threshold: UInt8 = 128
    var minX = width, minY = height, maxX = -1, maxY = -1
    var lit = 0

    let binCount = rowCoverageBinCount
    var bandAlphaSum = [Int](repeating: 0, count: binCount)
    var bandRowCount = [Int](repeating: 0, count: binCount)

    for y in 0..<height {
      let row = pixels + y * stride
      var rowAlphaSum = 0
      for x in 0..<width {
        let value = row[x]
        rowAlphaSum += Int(value)
        if value >= threshold {
          lit += 1
          if x < minX { minX = x }
          if x > maxX { maxX = x }
          if y < minY { minY = y }
          if y > maxY { maxY = y }
        }
      }
      let band = height > 0 ? min(binCount - 1, (y * binCount) / height) : 0
      bandAlphaSum[band] += rowAlphaSum
      bandRowCount[band] += 1
    }

    guard maxX >= minX, maxY >= minY, lit > 0 else { return nil }

    let rowCoverage = (0..<binCount).map { band -> Double in
      let rows = bandRowCount[band]
      guard rows > 0, width > 0 else { return 0 }
      return Double(bandAlphaSum[band]) / Double(rows * width) / 255.0
    }

    return MaskExtent(
      normalised: SubjectBox(
        x0: Double(minX) / Double(width),
        y0: Double(minY) / Double(height),
        x1: Double(maxX + 1) / Double(width),
        y1: Double(maxY + 1) / Double(height)
      ),
      coverage: Double(lit) / Double(width * height),
      rowCoverage: rowCoverage
    )
  }
}
