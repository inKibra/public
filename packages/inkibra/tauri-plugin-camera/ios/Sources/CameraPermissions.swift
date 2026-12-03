import AVFoundation
import Foundation
import Photos

/// Authorization state for everything the plugin can touch, in Tauri's
/// permission vocabulary (`granted` / `denied` / `prompt`).
///
/// `pickAssets` is deliberately absent: `PHPickerViewController` runs out of
/// process and needs no authorization at all.
enum CameraPermissions {
    static func status() -> [String: String] {
        [
            "camera": cameraState(),
            "microphone": microphoneState(),
            "photoLibraryAdd": photoLibraryAddState(),
        ]
    }

    static func cameraState() -> String {
        state(from: AVCaptureDevice.authorizationStatus(for: .video))
    }

    static func microphoneState() -> String {
        state(from: AVCaptureDevice.authorizationStatus(for: .audio))
    }

    static func photoLibraryAddState() -> String {
        switch PHPhotoLibrary.authorizationStatus(for: .addOnly) {
        case .authorized:
            return "granted"
        // Add-only access has no partial form: a limited grant still permits
        // writing, so it is reported as granted rather than as a prompt.
        case .limited:
            return "granted"
        case .denied, .restricted:
            return "denied"
        case .notDetermined:
            return "prompt"
        @unknown default:
            return "prompt"
        }
    }

    /// Requests the named permissions and calls back with the resulting status.
    ///
    /// Only `notDetermined` permissions produce a system prompt; the rest
    /// resolve immediately, because iOS never re-prompts once the user has
    /// answered. A caller seeing `denied` has to send the user to Settings.
    static func request(_ names: [String], completion: @escaping ([String: String]) -> Void) {
        let requested = names.isEmpty ? ["camera", "microphone", "photoLibraryAdd"] : names
        let group = DispatchGroup()

        if requested.contains("camera"),
            AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined
        {
            group.enter()
            AVCaptureDevice.requestAccess(for: .video) { _ in group.leave() }
        }

        if requested.contains("microphone"),
            AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined
        {
            group.enter()
            AVCaptureDevice.requestAccess(for: .audio) { _ in group.leave() }
        }

        if requested.contains("photoLibraryAdd"), photoLibraryAddState() == "prompt" {
            group.enter()
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { _ in group.leave() }
        }

        group.notify(queue: .main) {
            completion(status())
        }
    }

    private static func state(from status: AVAuthorizationStatus) -> String {
        switch status {
        case .authorized:
            return "granted"
        case .denied, .restricted:
            return "denied"
        case .notDetermined:
            return "prompt"
        @unknown default:
            return "prompt"
        }
    }
}
