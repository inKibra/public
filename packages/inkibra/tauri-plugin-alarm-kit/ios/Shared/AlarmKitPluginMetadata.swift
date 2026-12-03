// Compiled into three places: this package (the plugin), the host app target
// and the alarm widget extension. ActivityKit and App Intents match these
// types by name across those modules, so the names and shapes must not change
// independently. Consumers add `ios/Shared` to their app and extension sources.

#if canImport(AlarmKit)
import AlarmKit
import Foundation

/// Metadata AlarmKit carries on every alarm this plugin schedules.
@available(iOS 26.0, *)
public struct AlarmKitPluginMetadata: AlarmMetadata {
  /// Opaque, consumer-defined presentation for the alarm's Live Activity (for
  /// example Voltra layouts). `nil` renders the plugin's plain SwiftUI view.
  public var presentation: String?

  public init(presentation: String? = nil) {
    self.presentation = presentation
  }
}
#endif
