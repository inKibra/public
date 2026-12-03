import Foundation

#if canImport(ActivityKit)
import ActivityKit

@available(iOS 17.2, *)
public struct VoltraAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    public let uiJsonData: String

    public init(uiJsonData: String) {
      self.uiJsonData = uiJsonData
    }
  }

  public var name: String
  public var deepLinkUrl: String?

  public init(name: String, deepLinkUrl: String?) {
    self.name = name
    self.deepLinkUrl = deepLinkUrl
  }
}
#endif
