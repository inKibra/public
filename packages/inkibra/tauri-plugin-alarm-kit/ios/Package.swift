// swift-tools-version:5.9

import PackageDescription

let package = Package(
  name: "tauri-plugin-alarm-kit",
  platforms: [
    .macOS(.v12),
    .iOS("26.0"),
  ],
  products: [
    .library(
      name: "tauri-plugin-alarm-kit",
      type: .static,
      targets: ["AlarmKitPlugin"]
    ),
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api"),
  ],
  targets: [
    // AlarmKit-free wire decoding, validation and bookkeeping, testable on macOS.
    .target(
      name: "AlarmKitCore",
      dependencies: [],
      path: "Sources/AlarmKitCore"
    ),
    // AlarmKit metadata and Live Activity intents. Consumers also compile this
    // folder into their app and widget extension targets (types match by name).
    .target(
      name: "AlarmKitShared",
      dependencies: [],
      path: "Shared"
    ),
    // AlarmKit apart from Tauri: what the plugin calls, and what an app
    // without Tauri compiles into its own target.
    .target(
      name: "AlarmKitRuntime",
      dependencies: ["AlarmKitCore", "AlarmKitShared"],
      path: "Sources/AlarmKitRuntime"
    ),
    .target(
      name: "AlarmKitPlugin",
      dependencies: [
        "AlarmKitCore",
        "AlarmKitRuntime",
        "AlarmKitShared",
        .byName(name: "Tauri"),
      ],
      path: "Sources/AlarmKitPlugin"
    ),
    .testTarget(
      name: "AlarmKitCoreTests",
      dependencies: ["AlarmKitCore"],
      path: "Tests/AlarmKitCoreTests"
    ),
  ]
)
