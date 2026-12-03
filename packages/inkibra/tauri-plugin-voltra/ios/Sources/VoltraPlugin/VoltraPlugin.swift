import Foundation
import Compression
import VoltraTokenRelayCore
import Tauri
import WebKit

#if canImport(WidgetKit)
import WidgetKit
#endif

#if canImport(ActivityKit)
import ActivityKit
#endif

private let relaySupervisor = RelaySupervisor()

final class VoltraPlugin: Plugin {
  private let commandRuntime = LiveActivityCommandRuntime()
  private let widgetRuntime = VoltraWidgetStateRuntime()

  override func load(webview: WKWebView) {
    relaySupervisor.startIfPossible()
  }

  @objc public func getLiveActivityAvailability(_ invoke: Invoke) {
    do {
      let request = try invoke.parseArgs(LiveActivityAvailabilityArgs.self)
      Task { resolve(invoke, result: await commandRuntime.availability(request)) }
    } catch {
      resolve(invoke, result: LiveActivityAvailabilityNativeResult.failure(VoltraLiveActivityError(code: .malformedState, message: "get live activity availability arguments are malformed")))
    }
  }

  @objc public func encodeLiveActivityState(_ invoke: Invoke) {
    do {
      let request = try invoke.parseArgs(EncodeLiveActivityStateArgs.self)
      Task { resolve(invoke, result: await commandRuntime.encode(request)) }
    } catch {
      resolve(invoke, result: EncodeLiveActivityStateNativeResult.failure(VoltraLiveActivityError(code: .malformedState, message: "encode live activity state arguments are malformed")))
    }
  }

  @objc public func startLiveActivity(_ invoke: Invoke) {
    do {
      let request = try invoke.parseArgs(StartLiveActivityArgs.self)
      Task { await resolve(invoke, result: await commandRuntime.start(request)) }
    } catch {
      resolve(invoke, result: LiveActivityNativeResult.failure(VoltraLiveActivityError(code: .malformedState, message: "start live activity arguments are malformed")))
    }
  }

  @objc public func updateLiveActivity(_ invoke: Invoke) {
    do {
      let request = try invoke.parseArgs(UpdateLiveActivityArgs.self)
      Task { await resolve(invoke, result: await commandRuntime.update(request)) }
    } catch {
      resolve(invoke, result: LiveActivityNativeResult.failure(VoltraLiveActivityError(code: .malformedState, message: "update live activity arguments are malformed")))
    }
  }

  @objc public func endLiveActivity(_ invoke: Invoke) {
    do {
      let request = try invoke.parseArgs(EndLiveActivityArgs.self)
      Task { await resolve(invoke, result: await commandRuntime.end(request)) }
    } catch {
      resolve(invoke, result: LiveActivityNativeResult.failure(VoltraLiveActivityError(code: .malformedState, message: "end live activity arguments are malformed")))
    }
  }

  @objc public func setWidgetState(_ invoke: Invoke) {
    do {
      let request = try invoke.parseArgs(SetWidgetStateArgs.self)
      resolve(invoke, result: widgetRuntime.setState(request))
    } catch {
      resolve(invoke, result: WidgetStateNativeResult.failure(VoltraLiveActivityError(code: .malformedState, message: "set widget state arguments are malformed")))
    }
  }

  private func resolve(_ invoke: Invoke, result: LiveActivityAvailabilityNativeResult) {
    switch result {
    case .success(let response):
      if let unavailableReason = response.unavailableReason {
        invoke.resolve(NativeLiveActivityAvailabilitySuccessResponse(status: "ok", available: response.available, unavailableReason: unavailableReason))
      } else {
        invoke.resolve(NativeLiveActivityAvailabilitySuccessResponse(status: "ok", available: response.available, unavailableReason: nil))
      }
    case .failure(let error):
      invoke.resolve(NativeLiveActivityFailureResponse(status: "error", error: error))
    }
  }

  private func resolve(_ invoke: Invoke, result: EncodeLiveActivityStateNativeResult) {
    switch result {
    case .success(let response):
      invoke.resolve(NativeEncodeLiveActivityStateSuccessResponse(status: "ok", uiJsonData: response.uiJsonData))
    case .failure(let error):
      invoke.resolve(NativeLiveActivityFailureResponse(status: "error", error: error))
    }
  }

  private func resolve(_ invoke: Invoke, result: LiveActivityNativeResult) {
    switch result {
    case .success(let response):
      invoke.resolve(NativeLiveActivitySuccessResponse(status: "ok", activityId: response.activityId))
    case .failure(let error):
      invoke.resolve(NativeLiveActivityFailureResponse(status: "error", error: error))
    }
  }

  private func resolve(_ invoke: Invoke, result: WidgetStateNativeResult) {
    switch result {
    case .success(let response):
      invoke.resolve(NativeWidgetStateSuccessResponse(status: "ok", widgetId: response.widgetId, storageKeys: response.storageKeys, appGroupIdentifier: response.appGroupIdentifier, reloadedKind: response.reloadedKind))
    case .failure(let error):
      invoke.resolve(NativeLiveActivityFailureResponse(status: "error", error: error))
    }
  }
}

private extension VoltraLiveActivityError {
  var extraFields: JsonObject {
    var fields: JsonObject = [:]
    if let activityId { fields["activityId"] = activityId }
    if let widgetId { fields["widgetId"] = widgetId }
    if let minimumIosVersion { fields["minimumIosVersion"] = minimumIosVersion }
    if let nativeCode { fields["nativeCode"] = nativeCode }
    return fields
  }
}

@_cdecl("init_plugin_voltra")
func initPluginVoltra() -> Plugin { VoltraPlugin() }

@_cdecl("voltra_token_relay_cancel")
public func voltraTokenRelayCancel() { relaySupervisor.cancel() }
