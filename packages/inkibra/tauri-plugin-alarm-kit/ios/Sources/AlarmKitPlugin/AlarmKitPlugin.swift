import AlarmKitCore
import AlarmKitRuntime
import AlarmKitShared
import Foundation
import SwiftRs
import Tauri
import WebKit

#if canImport(AlarmKit)
import AlarmKit
import SwiftUI
#endif

/// Every command resolves (never rejects) with `{ status: "ok", ... }` or
/// `{ status: "error", error: { code, ... } }`; the guest SDK validates both.
final class AlarmKitPlugin: Plugin {
  private let store = AlarmFingerprintStore()

  private func respond<T: Encodable>(_ invoke: Invoke, _ result: Result<T, NativeErrorBody>) {
    switch result {
    case .success(let response): invoke.resolve(response)
    case .failure(let error): invoke.resolve(NativeFailureResponse(error: error))
    }
  }

  @objc public func getAuthorizationStatus(_ invoke: Invoke) {
    #if canImport(AlarmKit)
    if #available(iOS 26.0, *) {
      respond(invoke, .success(AuthorizationResponse(authorization: AlarmKitRuntime.authorization())))
      return
    }
    #endif
    respond(invoke, Result<AuthorizationResponse, NativeErrorBody>.failure(.unsupportedOs))
  }

  @objc public func requestAuthorization(_ invoke: Invoke) {
    #if canImport(AlarmKit)
    if #available(iOS 26.0, *) {
      Task { respond(invoke, await AlarmKitRuntime.requestAuthorization()) }
      return
    }
    #endif
    respond(invoke, Result<AuthorizationResponse, NativeErrorBody>.failure(.unsupportedOs))
  }

  @objc public func scheduleAlarm(_ invoke: Invoke) {
    #if canImport(AlarmKit)
    if #available(iOS 26.0, *) {
      guard let args = try? invoke.parseArgs(ScheduleAlarmArgs.self) else {
        respond(invoke, Result<AlarmIdResponse, NativeErrorBody>.failure(.invalidSpec))
        return
      }
      let store = self.store
      Task { respond(invoke, await AlarmKitRuntime.schedule(args, store: store)) }
      return
    }
    #endif
    respond(invoke, Result<AlarmIdResponse, NativeErrorBody>.failure(.unsupportedOs))
  }

  @objc public func cancelAlarm(_ invoke: Invoke) {
    #if canImport(AlarmKit)
    if #available(iOS 26.0, *) {
      guard let args = try? invoke.parseArgs(CancelAlarmArgs.self), let id = args.uuid else {
        respond(invoke, Result<AlarmIdResponse, NativeErrorBody>.failure(.invalidSpec))
        return
      }
      respond(invoke, AlarmKitRuntime.cancel(id, store: store))
      return
    }
    #endif
    respond(invoke, Result<AlarmIdResponse, NativeErrorBody>.failure(.unsupportedOs))
  }

  @objc public func listAlarms(_ invoke: Invoke) {
    #if canImport(AlarmKit)
    if #available(iOS 26.0, *) {
      respond(invoke, AlarmKitRuntime.list(store: store))
      return
    }
    #endif
    respond(invoke, Result<ListAlarmsResponse, NativeErrorBody>.failure(.unsupportedOs))
  }
}

@_cdecl("init_plugin_alarm_kit")
func initPlugin() -> Plugin {
  return AlarmKitPlugin()
}
