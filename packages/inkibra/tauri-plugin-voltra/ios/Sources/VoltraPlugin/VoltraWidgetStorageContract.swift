// Where the plugin reads its widgets' storage from: the app's Info.plist.
// An app that compiles `VoltraRuntime.swift` into its own target brings its
// own `VoltraWidgetStorageContract` (the same members) instead of this file.

import Foundation

enum VoltraWidgetStorageContract {
  static let appGroupIdentifier = Bundle.main.object(forInfoDictionaryKey: appGroupIdentifierInfoPlistKey) as? String ?? Bundle.main.object(forInfoDictionaryKey: legacyAppGroupIdentifierInfoPlistKey) as? String ?? ""
  static func widgetJson(_ widgetId: String) -> String { "Voltra_Widget_JSON_\(widgetId)" }
  static func widgetDeepLinkUrl(_ widgetId: String) -> String { "Voltra_Widget_DeepLinkURL_\(widgetId)" }
  static func widgetTimeline(_ widgetId: String) -> String { "Voltra_Widget_Timeline_\(widgetId)" }
  static let widgetKindPrefix = "Voltra_Widget_"
  static let widgetIdsInfoPlistKey = "Voltra_WidgetIds"
  static let appGroupIdentifierInfoPlistKey = "Voltra_AppGroupIdentifier"
  static let legacyAppGroupIdentifierInfoPlistKey = "AppGroupIdentifier"
  /// The widgets whose state may be set (the name an app's own contract uses too).
  static let allowedWidgetIds: Set<String> = {
    if let ids = Bundle.main.object(forInfoDictionaryKey: widgetIdsInfoPlistKey) as? [String] { return Set(ids) }
    return []
  }()
}
