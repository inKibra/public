import Foundation
import Photos
import UniformTypeIdentifiers

/// Writes a file from the app's sandbox into the user's photo library.
///
/// This is the one operation in the plugin that needs photo-library
/// authorization: `PHPickerViewController` reads out of process, but writing
/// goes through PhotoKit in-process and requires `.addOnly` access plus
/// `NSPhotoLibraryAddUsageDescription`.
///
/// **Any readable `file://` URI in the app's sandbox is accepted, by design.**
/// `pickAssets` is a general source, so this is a general sink: an app that
/// renders a video or downloads an image should be able to save it without
/// laundering it through a capture first. The URI is trusted input and the
/// caller owns that trust — see the README's `saveToPhotos` section.
enum PhotoLibraryWriter {
    typealias Completion = (Result<Void, Error>) -> Void

    enum SaveError: LocalizedError {
        case notAFileURL(String)
        case fileMissing(String)
        case unsupportedMediaType(String)
        case permissionDenied
        case changeFailed(underlying: Error)
        case changeFailedWithoutReason

        var errorDescription: String? {
            switch self {
            case let .notAFileURL(uri):
                return "Expected a file:// URI, received '\(uri)'"
            case let .fileMissing(path):
                return "No file exists at \(path)"
            case let .unsupportedMediaType(description):
                return
                    "The photo library accepts images and videos; '\(description)' is neither"
            case .permissionDenied:
                return
                    "Adding to the photo library is denied. Enable it in Settings to continue."
            case let .changeFailed(underlying):
                return "Could not save to the photo library: \(underlying.localizedDescription)"
            case .changeFailedWithoutReason:
                return "Could not save to the photo library"
            }
        }
    }

    /// Saves the file at `uri`, requesting add-only access first when the user
    /// has not yet been asked.
    static func save(uri: String, completion: @escaping Completion) {
        guard let url = URL(string: uri), url.isFileURL else {
            completion(.failure(SaveError.notAFileURL(uri)))
            return
        }

        // PhotoKit reports a missing file as a generic change-request failure,
        // which is a poor diagnostic for the common case of a temp asset iOS
        // has already reclaimed.
        guard FileManager.default.fileExists(atPath: url.path) else {
            completion(.failure(SaveError.fileMissing(url.path)))
            return
        }

        // Resolve what the file actually is rather than trusting its
        // extension. Since any sandbox file is accepted, a caller can hand over
        // something the library cannot hold, and PhotoKit's failure for that is
        // the same opaque error as everything else.
        guard let mediaKind = MediaKind(contentTypeOf: url) else {
            completion(
                .failure(
                    SaveError.unsupportedMediaType(
                        UTType(filenameExtension: url.pathExtension)?.identifier
                            ?? url.pathExtension)))
            return
        }

        authorize { granted in
            guard granted else {
                completion(.failure(SaveError.permissionDenied))
                return
            }
            performChange(url: url, mediaKind: mediaKind, completion: completion)
        }
    }

    /// What the photo library can hold.
    private enum MediaKind {
        case image
        case video

        /// Derived from the file's resolved content type, falling back to the
        /// extension when the filesystem has no recorded type.
        init?(contentTypeOf url: URL) {
            let contentType =
                (try? url.resourceValues(forKeys: [.contentTypeKey]))?.contentType
                ?? UTType(filenameExtension: url.pathExtension)

            guard let contentType else { return nil }

            if contentType.conforms(to: .image) {
                self = .image
            } else if contentType.conforms(to: .movie) {
                self = .video
            } else {
                return nil
            }
        }
    }

    private static func authorize(_ completion: @escaping (Bool) -> Void) {
        switch CameraPermissions.photoLibraryAddState() {
        case "granted":
            completion(true)
        case "prompt":
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { _ in
                completion(CameraPermissions.photoLibraryAddState() == "granted")
            }
        default:
            completion(false)
        }
    }

    private static func performChange(
        url: URL,
        mediaKind: MediaKind,
        completion: @escaping Completion
    ) {
        PHPhotoLibrary.shared().performChanges {
            // `forFileURLValidatedByPreset` is deliberately not used: the
            // preset variants re-encode, and an asset that came from this
            // plugin is already normalized.
            switch mediaKind {
            case .video:
                PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: url)
            case .image:
                PHAssetChangeRequest.creationRequestForAssetFromImage(atFileURL: url)
            }
        } completionHandler: { success, error in
            DispatchQueue.main.async {
                if success {
                    completion(.success(()))
                } else if let error {
                    completion(.failure(SaveError.changeFailed(underlying: error)))
                } else {
                    completion(.failure(SaveError.changeFailedWithoutReason))
                }
            }
        }
    }
}
