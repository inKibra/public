import AVFoundation
import Foundation
import UIKit
import UniformTypeIdentifiers

/// Writes media into the app's temporary directory and describes it in the
/// shape the guest receives.
///
/// Everything the plugin returns goes through here. Images are transcoded to
/// JPEG because iOS hands apps HEIC by default and the routes these are
/// uploaded to accept only JPEG/PNG/WEBP. Video is copied without re-encoding:
/// transcoding a multi-minute recording would cost seconds of wall time and a
/// generation of quality, so the container is reported honestly instead.
enum TempAssetWriter {
    /// JPEG quality for transcoded output. High enough that recompression is
    /// not visible at photo sizes, low enough to keep uploads reasonable.
    static let jpegQuality: CGFloat = 0.9

    private static let directoryName = "tauri-plugin-camera"

    enum WriteError: LocalizedError {
        case encodingFailed
        case directoryCreationFailed(underlying: Error)
        case writeFailed(underlying: Error)
        case sizeUnavailable
        case videoTrackUnavailable
        case unsupportedContainer(String)

        var errorDescription: String? {
            switch self {
            case .encodingFailed:
                return "Could not encode the image as JPEG"
            case let .directoryCreationFailed(underlying):
                return "Could not create the camera temp directory: \(underlying.localizedDescription)"
            case let .writeFailed(underlying):
                return "Could not write the captured media: \(underlying.localizedDescription)"
            case .sizeUnavailable:
                return "Could not determine the size of the written file"
            case .videoTrackUnavailable:
                return "The selected video has no readable video track"
            case let .unsupportedContainer(pathExtension):
                return "Unrecognized video container '\(pathExtension)'"
            }
        }
    }

    /// Encodes `image` as JPEG, writes it to a unique path, and returns the
    /// guest-facing payload.
    static func write(image: UIImage) throws -> [String: Any] {
        guard let data = image.jpegData(compressionQuality: jpegQuality) else {
            throw WriteError.encodingFailed
        }

        let url = try uniqueURL(pathExtension: "jpg")
        try writeData(data, to: url)

        return payload(
            url: url,
            mediaKind: "image",
            mimeType: "image/jpeg",
            width: image.pixelWidth,
            height: image.pixelHeight,
            byteSize: try fileSize(at: url),
            durationMs: nil
        )
    }

    /// Copies a movie into the temp directory and probes it for the metadata a
    /// consumer needs before uploading.
    ///
    /// The source URL is only valid for the duration of the callback that
    /// produced it, so the copy has to happen synchronously at that point.
    static func write(movieAt source: URL) throws -> [String: Any] {
        // Report what the container actually is instead of assuming QuickTime.
        // A wrong `mimeType` becomes a wrong upload Content-Type downstream.
        let pathExtension = source.pathExtension.lowercased()
        guard
            let contentType = UTType(filenameExtension: pathExtension),
            contentType.conforms(to: .movie),
            let mimeType = contentType.preferredMIMEType
        else {
            throw WriteError.unsupportedContainer(pathExtension)
        }

        let url = try uniqueURL(pathExtension: pathExtension)

        do {
            try FileManager.default.copyItem(at: source, to: url)
        } catch {
            throw WriteError.writeFailed(underlying: error)
        }

        // Anything that throws past this point leaves a copied file nothing
        // will ever reference, so unwind it.
        do {
            let asset = AVURLAsset(url: url)
            guard let track = asset.tracks(withMediaType: .video).first else {
                throw WriteError.videoTrackUnavailable
            }

            // `naturalSize` ignores recording orientation; applying the
            // preferred transform is what makes a portrait recording report
            // portrait.
            let oriented = track.naturalSize.applying(track.preferredTransform)
            let durationSeconds = CMTimeGetSeconds(asset.duration)

            return payload(
                url: url,
                mediaKind: "video",
                mimeType: mimeType,
                width: Int(abs(oriented.width).rounded()),
                height: Int(abs(oriented.height).rounded()),
                byteSize: try fileSize(at: url),
                durationMs: durationSeconds.isFinite
                    ? UInt64((durationSeconds * 1000).rounded()) : nil
            )
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw error
        }
    }

    /// Deletes files described by payloads that will never reach the guest.
    static func discard(payloads: [[String: Any]]) {
        for payload in payloads {
            guard
                let uri = payload["uri"] as? String,
                let url = URL(string: uri),
                url.isFileURL
            else { continue }
            try? FileManager.default.removeItem(at: url)
        }
    }

    private static func payload(
        url: URL,
        mediaKind: String,
        mimeType: String,
        width: Int,
        height: Int,
        byteSize: UInt64,
        durationMs: UInt64?
    ) -> [String: Any] {
        var payload: [String: Any] = [
            "uri": url.absoluteString,
            "mediaKind": mediaKind,
            "mimeType": mimeType,
            "width": width,
            "height": height,
            "byteSize": byteSize,
            "capturedAt": ISO8601DateFormatter().string(from: Date()),
        ]
        if let durationMs {
            payload["durationMs"] = durationMs
        }
        return payload
    }

    private static func mimeType(forPathExtension pathExtension: String) -> String {
        switch pathExtension.lowercased() {
        case "mp4", "m4v":
            return "video/mp4"
        default:
            return "video/quicktime"
        }
    }

    private static func uniqueURL(pathExtension: String) throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(directoryName, isDirectory: true)

        do {
            try FileManager.default.createDirectory(
                at: directory, withIntermediateDirectories: true)
        } catch {
            throw WriteError.directoryCreationFailed(underlying: error)
        }

        return directory.appendingPathComponent("\(UUID().uuidString).\(pathExtension)")
    }

    private static func writeData(_ data: Data, to url: URL) throws {
        do {
            try data.write(to: url, options: .atomic)
        } catch {
            throw WriteError.writeFailed(underlying: error)
        }
    }

    private static func fileSize(at url: URL) throws -> UInt64 {
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        guard let size = attributes[.size] as? UInt64 else {
            throw WriteError.sizeUnavailable
        }
        return size
    }
}

extension UIImage {
    /// Pixel dimensions as displayed, which is what a consumer uploading the
    /// file cares about.
    ///
    /// `size` is in points and would misreport on a scaled image, but
    /// `cgImage.width` is the *storage* width and ignores `imageOrientation`.
    /// Camera and library photos are routinely stored landscape with a
    /// `.right` orientation tag, so the raw buffer dimensions would describe a
    /// portrait photo as landscape.
    var pixelWidth: Int {
        orientedPixelSize.width
    }

    var pixelHeight: Int {
        orientedPixelSize.height
    }

    private var orientedPixelSize: (width: Int, height: Int) {
        guard let cgImage else {
            return (Int(size.width * scale), Int(size.height * scale))
        }
        switch imageOrientation {
        case .left, .leftMirrored, .right, .rightMirrored:
            return (cgImage.height, cgImage.width)
        default:
            return (cgImage.width, cgImage.height)
        }
    }
}
