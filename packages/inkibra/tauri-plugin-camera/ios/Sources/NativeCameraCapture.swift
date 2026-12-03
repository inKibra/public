import Foundation
import UIKit
import UniformTypeIdentifiers

/// Options for the system camera UI, already normalized from the guest payload.
struct CameraCaptureOptions {
    var facing: String?
    var allowsEditing: Bool
    /// `"image"`, `"video"`, or both. Empty falls back to image.
    var mediaKinds: [String]
    var startIn: String?
    var flashMode: String?
    var videoQuality: String?
    var videoMaxDurationSeconds: Double?
}

/// Presents the system camera UI (`UIImagePickerController`) and resolves with
/// a temp asset, or with nothing when the user backs out.
///
/// The delegate is retained by this class for the lifetime of the presentation
/// because `UIImagePickerController` holds its delegate weakly; without the
/// strong reference here the callbacks are never delivered.
final class NativeCameraCapture: NSObject {
    typealias Completion = (Result<[String: Any]?, Error>) -> Void

    enum CaptureError: LocalizedError {
        case cameraUnavailable
        case noPresenter
        case captureModeUnavailable(String)
        case noMediaReturned
        case alreadyPresenting
        case permissionDenied(String)

        var errorDescription: String? {
            switch self {
            case .cameraUnavailable:
                return "No camera is available on this device"
            case .noPresenter:
                return "Could not find a view controller to present the camera"
            case let .captureModeUnavailable(mode):
                return "The camera cannot capture \(mode) on this device"
            case .noMediaReturned:
                return "The camera returned no media"
            case .alreadyPresenting:
                return "Another camera or picker flow is already on screen"
            case let .permissionDenied(name):
                return "\(name.capitalized) access is denied. Enable it in Settings to continue."
            }
        }
    }

    private var completion: Completion?
    private var retainedSelf: NativeCameraCapture?
    private weak var presentedController: UIViewController?

    func present(options: CameraCaptureOptions, completion: @escaping Completion) {
        // The gate is claimed immediately before presenting, not here: every
        // guard below fails synchronously, and holding the surface across them
        // would block an unrelated flow for no reason.
        self.completion = completion

        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
            finish(.failure(CaptureError.cameraUnavailable))
            return
        }

        // A denied camera makes `UIImagePickerController` present a black
        // viewfinder with no way back except the user's own dismissal, and no
        // delegate signal explaining why. Failing here instead lets the caller
        // send the user to Settings.
        guard CameraPermissions.cameraState() != "denied" else {
            finish(.failure(CaptureError.permissionDenied("camera")))
            return
        }

        if options.mediaKinds.contains("video"),
            CameraPermissions.microphoneState() == "denied"
        {
            finish(.failure(CaptureError.permissionDenied("microphone")))
            return
        }

        guard let presenter = Self.topViewController() else {
            finish(.failure(CaptureError.noPresenter))
            return
        }

        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.allowsEditing = options.allowsEditing
        picker.delegate = self

        let requestedDevice: UIImagePickerController.CameraDevice =
            options.facing == "front" ? .front : .rear
        if UIImagePickerController.isCameraDeviceAvailable(requestedDevice) {
            picker.cameraDevice = requestedDevice
        }

        let kinds = options.mediaKinds.isEmpty ? ["image"] : options.mediaKinds
        let requestedTypes = kinds.compactMap { kind -> String? in
            switch kind {
            case "image": return UTType.image.identifier
            case "video": return UTType.movie.identifier
            default: return nil
            }
        }

        // Assigning a media type the camera source does not advertise makes
        // `-[UIImagePickerController mediaTypes]` throw, which is an
        // uncatchable ObjC exception from Swift. The simulator advertises
        // stills only, so this has to be an availability check rather than an
        // optimistic assignment.
        let availableTypes = UIImagePickerController.availableMediaTypes(for: .camera) ?? []
        let allowedTypes = requestedTypes.filter { availableTypes.contains($0) }
        guard !allowedTypes.isEmpty else {
            finish(.failure(CaptureError.captureModeUnavailable(kinds.joined(separator: "/"))))
            return
        }
        picker.mediaTypes = allowedTypes

        // Only meaningful when both kinds are offered; otherwise `mediaTypes`
        // has already pinned the mode.
        let startIn = options.startIn ?? (kinds.contains("image") ? "image" : "video")
        if startIn == "video", allowedTypes.contains(UTType.movie.identifier) {
            guard
                UIImagePickerController.availableCaptureModes(for: picker.cameraDevice)?
                    .contains(NSNumber(value: UIImagePickerController.CameraCaptureMode.video.rawValue))
                    == true
            else {
                finish(.failure(CaptureError.captureModeUnavailable("video")))
                return
            }
            picker.cameraCaptureMode = .video
        }

        if let flashMode = options.flashMode,
            UIImagePickerController.isFlashAvailable(for: picker.cameraDevice)
        {
            switch flashMode {
            case "off": picker.cameraFlashMode = .off
            case "auto": picker.cameraFlashMode = .auto
            case "on": picker.cameraFlashMode = .on
            default: break
            }
        }

        if let quality = options.videoQuality.flatMap(Self.quality(from:)) {
            picker.videoQuality = quality
        }

        if let maxDuration = options.videoMaxDurationSeconds, maxDuration > 0 {
            picker.videoMaximumDuration = maxDuration
        }

        // Claim with the controller that is about to go on screen, so a stale
        // claim can be recognized and reclaimed later.
        guard NativeSurfaceGate.claim(picker) else {
            finish(.failure(CaptureError.alreadyPresenting))
            return
        }

        // Only now is an async callback the sole route back, so only now does
        // this object need to keep itself alive.
        self.presentedController = picker
        self.retainedSelf = self
        presenter.present(picker, animated: true)
    }

    private static func quality(from name: String) -> UIImagePickerController.QualityType? {
        switch name {
        case "low": return .typeLow
        case "medium": return .typeMedium
        case "high": return .typeHigh
        case "vga640x480": return .type640x480
        case "iframe960x540": return .typeIFrame960x540
        case "iframe1280x720": return .typeIFrame1280x720
        default: return nil
        }
    }

    private func finish(_ result: Result<[String: Any]?, Error>) {
        let completion = self.completion
        self.completion = nil
        self.retainedSelf = nil
        NativeSurfaceGate.release(presentedController)
        self.presentedController = nil
        completion?(result)
    }

    static func topViewController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
            ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first

        guard let root = scene?.windows.first(where: { $0.isKeyWindow })?.rootViewController
            ?? scene?.windows.first?.rootViewController
        else {
            return nil
        }

        var top = root
        while let presented = top.presentedViewController {
            top = presented
        }
        return top
    }
}

extension NativeCameraCapture: UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    func imagePickerController(
        _ picker: UIImagePickerController,
        didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
    ) {
        // A movie is reported by `.mediaURL`; a still by `.editedImage` (only
        // when the user confirmed a crop) or `.originalImage`.
        let movieURL = info[.mediaURL] as? URL
        let image = (info[.editedImage] as? UIImage) ?? (info[.originalImage] as? UIImage)

        // Encoding a still and copying a recording are both potentially
        // hundreds of milliseconds of work on hundreds of megabytes. Doing that
        // in the dismissal completion would block the main thread and freeze
        // the webview, so it runs off-main and finishes back on main.
        picker.dismiss(animated: true) { [weak self] in
            guard let self else { return }
            guard movieURL != nil || image != nil else {
                self.finish(.failure(CaptureError.noMediaReturned))
                return
            }

            DispatchQueue.global(qos: .userInitiated).async {
                let outcome: Result<[String: Any]?, Error>
                do {
                    if let movieURL {
                        outcome = .success(try TempAssetWriter.write(movieAt: movieURL))
                    } else if let image {
                        outcome = .success(try TempAssetWriter.write(image: image))
                    } else {
                        outcome = .failure(CaptureError.noMediaReturned)
                    }
                } catch {
                    outcome = .failure(error)
                }
                DispatchQueue.main.async { self.finish(outcome) }
            }
        }
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        // Dismissal is a normal outcome, so this resolves with no asset rather
        // than rejecting.
        picker.dismiss(animated: true) { [weak self] in
            self?.finish(.success(nil))
        }
    }
}
