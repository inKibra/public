import Foundation
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// Presents `PHPickerViewController` and resolves with temp assets.
///
/// PHPicker runs out of process, so it needs no photo-library authorization and
/// the app only ever receives the items the user explicitly chose.
final class NativeAssetPicker: NSObject {
    typealias Completion = (Result<[[String: Any]], Error>) -> Void

    struct Options {
        var limit: Int
        /// `"image"`, `"video"`, or both. Empty falls back to image.
        var mediaKinds: [String]
        var orderedSelection: Bool
    }

    enum PickerError: LocalizedError {
        case noPresenter
        case loadFailed(underlying: Error)
        case unsupportedItem
        case alreadyPresenting

        var errorDescription: String? {
            switch self {
            case .noPresenter:
                return "Could not find a view controller to present the photo picker"
            case let .loadFailed(underlying):
                return "Could not load the selected item: \(underlying.localizedDescription)"
            case .unsupportedItem:
                return "A selected item could not be read"
            case .alreadyPresenting:
                return "Another camera or picker flow is already on screen"
            }
        }
    }

    private var completion: Completion?
    private var retainedSelf: NativeAssetPicker?
    private weak var presentedController: UIViewController?

    func present(options: Options, completion: @escaping Completion) {
        // The gate is claimed immediately before presenting, not here: the
        // guards below fail synchronously and should not hold the surface.
        self.completion = completion

        guard let presenter = NativeCameraCapture.topViewController() else {
            finish(.failure(PickerError.noPresenter))
            return
        }

        var configuration = PHPickerConfiguration()
        configuration.selectionLimit = options.limit

        let kinds = options.mediaKinds.isEmpty ? ["image"] : options.mediaKinds
        var filters: [PHPickerFilter] = []
        if kinds.contains("image") { filters.append(.images) }
        if kinds.contains("video") { filters.append(.videos) }
        // An unrecognized kind would otherwise leave `filters` empty and hand
        // PHPicker an `.any(of: [])` that matches nothing.
        switch filters.count {
        case 0: configuration.filter = .images
        case 1: configuration.filter = filters[0]
        default: configuration.filter = .any(of: filters)
        }

        // Ask for a decoded-compatible representation so HEIC stills and HEVC
        // recordings arrive in formats we can read without touching the library.
        configuration.preferredAssetRepresentationMode = .compatible

        if options.orderedSelection {
            configuration.selection = .ordered
        }

        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = self

        // Claim with the controller that is about to go on screen, so a stale
        // claim can be recognized and reclaimed later.
        guard NativeSurfaceGate.claim(picker) else {
            finish(.failure(PickerError.alreadyPresenting))
            return
        }

        // Only now is an async callback the sole route back, so only now does
        // this object need to keep itself alive.
        self.presentedController = picker
        self.retainedSelf = self
        presenter.present(picker, animated: true)
    }

    private func finish(_ result: Result<[[String: Any]], Error>) {
        let completion = self.completion
        self.completion = nil
        self.retainedSelf = nil
        NativeSurfaceGate.release(presentedController)
        self.presentedController = nil
        completion?(result)
    }
}

extension NativeAssetPicker: PHPickerViewControllerDelegate {
    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true) { [weak self] in
            guard let self else { return }

            // An empty selection is how PHPicker reports cancellation.
            guard !results.isEmpty else {
                self.finish(.success([]))
                return
            }

            self.load(results: results)
        }
    }

    /// Loads every selection concurrently, then emits them in the order the
    /// user picked rather than in completion order.
    private func load(results: [PHPickerResult]) {
        var assets = [Int: [String: Any]](minimumCapacity: results.count)
        var firstFailure: Error?
        let lock = NSLock()
        let group = DispatchGroup()

        let record: (Int, Result<[String: Any], Error>) -> Void = { index, outcome in
            lock.lock()
            defer { lock.unlock() }
            switch outcome {
            case let .success(asset): assets[index] = asset
            case let .failure(error): firstFailure = firstFailure ?? error
            }
        }

        for (index, result) in results.enumerated() {
            let provider = result.itemProvider

            if provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
                group.enter()
                loadMovie(from: provider) { outcome in
                    record(index, outcome)
                    group.leave()
                }
                continue
            }

            guard provider.canLoadObject(ofClass: UIImage.self) else {
                record(index, .failure(PickerError.unsupportedItem))
                continue
            }

            group.enter()
            provider.loadObject(ofClass: UIImage.self) { object, error in
                defer { group.leave() }
                if let error {
                    record(index, .failure(PickerError.loadFailed(underlying: error)))
                    return
                }
                guard let image = object as? UIImage else {
                    record(index, .failure(PickerError.unsupportedItem))
                    return
                }
                record(index, Result { try TempAssetWriter.write(image: image) })
            }
        }

        group.notify(queue: .main) { [weak self] in
            guard let self else { return }
            if let firstFailure {
                // Some selections may have written successfully before the
                // failing one. Nothing will ever hand those URIs to the guest,
                // so they would sit in the temp directory as dead multi-megabyte
                // files until iOS decided to reclaim them.
                TempAssetWriter.discard(payloads: Array(assets.values))
                self.finish(.failure(firstFailure))
                return
            }
            let ordered = assets.keys.sorted().compactMap { assets[$0] }
            self.finish(.success(ordered))
        }
    }

    /// Copies the movie out of the provider's sandbox.
    ///
    /// `loadFileRepresentation` deletes its temp file as soon as the completion
    /// returns, so the copy has to happen inside the closure rather than being
    /// deferred to the notify block.
    private func loadMovie(
        from provider: NSItemProvider,
        completion: @escaping (Result<[String: Any], Error>) -> Void
    ) {
        provider.loadFileRepresentation(forTypeIdentifier: UTType.movie.identifier) { url, error in
            if let error {
                completion(.failure(PickerError.loadFailed(underlying: error)))
                return
            }
            guard let url else {
                completion(.failure(PickerError.unsupportedItem))
                return
            }
            completion(Result { try TempAssetWriter.write(movieAt: url) })
        }
    }
}
