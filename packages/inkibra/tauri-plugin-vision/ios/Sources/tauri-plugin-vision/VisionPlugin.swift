import Foundation
import Tauri
import UIKit
import VisionCore
import WebKit

/// Bridge only. Every decision about segmentation lives in `VisionCore`, which
/// is dependency-free precisely so it can be tested without this layer.
class SegmentSubjectArgs: Decodable {
  let sourceUri: String
  let minimumCoverage: Double?
}

class VisionPlugin: Plugin {
  @objc public func segmentSubject(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SegmentSubjectArgs.self)

    guard let source = URL(string: args.sourceUri), source.isFileURL else {
      invoke.reject("sourceUri must be a file:// URI")
      return
    }

    let cutout = FileManager.default.temporaryDirectory
      .appendingPathComponent("subject-\(UUID().uuidString).png")

    do {
      let outcome = try SubjectSegmenter.segment(
        sourceURL: source,
        cutoutURL: cutout,
        minimumCoverage: args.minimumCoverage
          ?? SubjectSegmenter.defaultMinimumCoverage
      )
      switch outcome {
      case .subject(let matte):
        invoke.resolve([
          "kind": "subject",
          "cutoutUri": cutout.absoluteString,
          "subjectBox": [
            "x0": matte.box.x0, "y0": matte.box.y0, "x1": matte.box.x1,
            "y1": matte.box.y1,
          ],
          "sourceWidth": matte.sourceWidth,
          "sourceHeight": matte.sourceHeight,
          "rowCoverage": matte.rowCoverage,
        ])
      case .noSubject:
        invoke.resolve(["kind": "noSubject"])
      }
    } catch {
      invoke.reject(String(describing: error))
    }
  }
}

@_cdecl("init_plugin_vision")
func initPlugin() -> Plugin {
  return VisionPlugin()
}
