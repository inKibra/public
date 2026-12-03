import SwiftRs
import Tauri
import UIKit

class CapturePhotoArgs: Decodable {
    let facing: String?
    let allowsEditing: Bool?
    let mediaKinds: [String]?
    let startIn: String?
    let flashMode: String?
    let videoQuality: String?
    let videoMaxDurationSeconds: Double?
}

class PickAssetsArgs: Decodable {
    let limit: Int?
    let mediaKinds: [String]?
    let orderedSelection: Bool?
}

class RequestPermissionsArgs: Decodable {
    let permissions: [String]?
}

class SaveToPhotosArgs: Decodable {
    let uri: String
}

class CameraPlugin: Plugin {
    @objc public func capturePhoto(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(CapturePhotoArgs.self)

        let options = CameraCaptureOptions(
            facing: args.facing,
            allowsEditing: args.allowsEditing ?? false,
            mediaKinds: args.mediaKinds ?? ["image"],
            startIn: args.startIn,
            flashMode: args.flashMode,
            videoQuality: args.videoQuality,
            videoMaxDurationSeconds: args.videoMaxDurationSeconds
        )

        DispatchQueue.main.async {
            NativeCameraCapture().present(options: options) { result in
                switch result {
                case let .success(asset):
                    // `NSNull()` rather than a boxed `Optional.none`: the guest
                    // contract is an explicit `null` for a dismissed camera,
                    // and only NSNull survives JSON serialization as one.
                    invoke.resolve(["asset": asset ?? NSNull()])
                case let .failure(error):
                    invoke.reject(error.localizedDescription)
                }
            }
        }
    }

    @objc public func pickAssets(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PickAssetsArgs.self)

        let options = NativeAssetPicker.Options(
            limit: args.limit ?? 0,
            mediaKinds: args.mediaKinds ?? ["image"],
            orderedSelection: args.orderedSelection ?? false
        )

        DispatchQueue.main.async {
            NativeAssetPicker().present(options: options) { result in
                switch result {
                case let .success(assets):
                    invoke.resolve(["assets": assets])
                case let .failure(error):
                    invoke.reject(error.localizedDescription)
                }
            }
        }
    }

    @objc public func saveToPhotos(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(SaveToPhotosArgs.self)

        PhotoLibraryWriter.save(uri: args.uri) { result in
            switch result {
            case .success:
                invoke.resolve()
            case let .failure(error):
                invoke.reject(error.localizedDescription)
            }
        }
    }

    @objc override public func checkPermissions(_ invoke: Invoke) {
        invoke.resolve(CameraPermissions.status())
    }

    @objc override public func requestPermissions(_ invoke: Invoke) {
        let names = (try? invoke.parseArgs(RequestPermissionsArgs.self))?.permissions ?? []
        CameraPermissions.request(names) { status in
            invoke.resolve(status)
        }
    }
}

@_cdecl("init_plugin_camera")
func initPlugin() -> Plugin {
    return CameraPlugin()
}
