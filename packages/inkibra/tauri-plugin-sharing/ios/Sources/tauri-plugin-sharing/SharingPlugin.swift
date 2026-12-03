import Foundation
import SharingCore
@preconcurrency import Tauri
import UIKit
import WebKit

/// The Tauri bridge: each command's arguments decoded by `SharingCore`, the
/// work done by `NativeSharing` (shared with the native shell's services).
class SharingPlugin: Plugin {
  private let sharing = NativeSharing()

  @objc public func shareItems(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(ShareItemsRequest.self)
    answer(invoke) { try await $0.share(request.items) }
  }

  @objc public func canShareTo(_ invoke: Invoke) throws {
    struct Args: Decodable { let destination: String }
    let args = try invoke.parseArgs(Args.self)
    answer(invoke) { ["available": try $0.isAvailable(args.destination)] }
  }

  @objc public func shareToInstagramStories(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(InstagramStories.Request.self)
    Task { @MainActor in
      do {
        try await self.sharing.shareToInstagramStories(request)
        invoke.resolve()
      } catch {
        invoke.reject(error.localizedDescription)
      }
    }
  }

  @objc public func shareToTikTok(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(TikTokShareSpec.self)
    answer(invoke) { try await $0.shareToTikTok(request) }
  }

  @objc public func handleTikTokRedirect(_ invoke: Invoke) throws {
    struct Args: Decodable { let url: String }
    let args = try invoke.parseArgs(Args.self)
    DispatchQueue.main.async {
      let handled = URL(string: args.url).map(NativeSharing.handleTikTokRedirect) ?? false
      invoke.resolve(["handled": handled])
    }
  }

  private func answer(
    _ invoke: Invoke, _ work: @escaping @MainActor (NativeSharing) async throws -> [String: Any]
  ) {
    Task { @MainActor in
      do {
        invoke.resolve(try await work(self.sharing))
      } catch {
        invoke.reject(error.localizedDescription)
      }
    }
  }
}

@_cdecl("init_plugin_sharing")
func initPlugin() -> Plugin {
  return SharingPlugin()
}
