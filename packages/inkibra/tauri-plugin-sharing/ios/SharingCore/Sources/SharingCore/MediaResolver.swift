import Foundation

public enum MediaResolverError: Error, Equatable, LocalizedError {
  case missingFile(URL)
  case download(URL, status: Int)

  public var errorDescription: String? {
    switch self {
    case .missingFile(let url): return "No file at \(url.path)"
    case .download(let url, let status):
      return "Downloading \(url.absoluteString) failed with HTTP \(status)"
    }
  }
}

/// Puts every shared file on disk: sandbox files are checked, remote files are
/// downloaded into a fresh directory under `temporaryDirectory` with their
/// declared file name, so the receiving app sees the right name and type.
public struct MediaResolver {
  public typealias Fetch = (URL) async throws -> (Data, Int)

  private let temporaryDirectory: URL
  private let fetch: Fetch

  public init(temporaryDirectory: URL, fetch: @escaping Fetch = MediaResolver.urlSessionFetch) {
    self.temporaryDirectory = temporaryDirectory
    self.fetch = fetch
  }

  public static func urlSessionFetch(_ url: URL) async throws -> (Data, Int) {
    let (data, response) = try await URLSession.shared.data(from: url)
    return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
  }

  public func localURL(for source: ShareMediaSource) async throws -> URL {
    switch source {
    case .file(let url):
      guard FileManager.default.fileExists(atPath: url.path) else {
        throw MediaResolverError.missingFile(url)
      }
      return url
    case .remote(let url, let fileName):
      let (data, status) = try await fetch(url)
      guard (200..<300).contains(status) else {
        throw MediaResolverError.download(url, status: status)
      }
      let directory = temporaryDirectory
        .appendingPathComponent("tauri-plugin-sharing", isDirectory: true)
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      let destination = directory.appendingPathComponent(fileName)
      try data.write(to: destination, options: .atomic)
      return destination
    }
  }
}
