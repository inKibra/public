// swift-tools-version:5.9
import PackageDescription

// The plugin target needs Tauri (generated into .tauri/ by a tauri build),
// SharingCore (dependency-free, tested with plain `swift test`) and TikTok's
// Share Kit SDK.
let package = Package(
  name: "tauri-plugin-sharing",
  platforms: [
    .macOS(.v13),
    .iOS("26.0"),
  ],
  products: [
    .library(
      name: "tauri-plugin-sharing",
      type: .static,
      targets: ["tauri-plugin-sharing"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api"),
    .package(path: "SharingCore"),
    .package(url: "https://github.com/tiktok/tiktok-opensdk-ios.git", from: "2.5.0"),
  ],
  targets: [
    .target(
      name: "tauri-plugin-sharing",
      dependencies: [
        .byName(name: "Tauri"),
        .product(name: "SharingCore", package: "SharingCore"),
        .product(name: "TikTokOpenSDKCore", package: "tiktok-opensdk-ios"),
        .product(name: "TikTokOpenShareSDK", package: "tiktok-opensdk-ios"),
      ],
      path: "Sources/tauri-plugin-sharing")
  ]
)
