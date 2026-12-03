// swift-tools-version:5.9

import PackageDescription

let package = Package(
  name: "tauri-plugin-voltra",
  platforms: [
    .macOS(.v12),
    .iOS("26.0"),
  ],
  products: [
    .library(
      name: "tauri-plugin-voltra",
      type: .static,
      targets: ["VoltraPlugin"]
    ),
    .library(
      name: "VoltraTokenRelayCore",
      targets: ["VoltraTokenRelayCore"]
    ),
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api"),
  ],
  targets: [
    .target(
      name: "VoltraTokenRelayCore",
      dependencies: [],
      path: "Sources/VoltraTokenRelayCore"
    ),
    .target(
      name: "VoltraPlugin",
      dependencies: [
        "VoltraTokenRelayCore",
        .byName(name: "Tauri"),
      ],
      path: "Sources/VoltraPlugin"
    ),
    .testTarget(
      name: "VoltraTokenRelayCoreTests",
      dependencies: ["VoltraTokenRelayCore"],
      path: "Tests/VoltraTokenRelayCoreTests"
    ),
    .testTarget(
      name: "VoltraPluginTests",
      dependencies: ["VoltraPlugin"],
      path: "Tests/VoltraPluginTests"
    ),
  ]
)
