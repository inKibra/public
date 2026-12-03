// swift-tools-version:5.9
import PackageDescription

// The plugin target needs Tauri (generated into .tauri/ by a tauri build) and
// VisionCore. VisionCore is a separate, dependency-free package so its tests
// run with plain `swift test` — see ios/VisionCore.
let package = Package(
  name: "tauri-plugin-vision",
  platforms: [
    .macOS(.v13),
    .iOS("26.0"),
  ],
  products: [
    .library(
      name: "tauri-plugin-vision",
      type: .static,
      targets: ["tauri-plugin-vision"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api"),
    .package(path: "VisionCore"),
  ],
  targets: [
    .target(
      name: "tauri-plugin-vision",
      dependencies: [
        .byName(name: "Tauri"),
        .product(name: "VisionCore", package: "VisionCore"),
      ],
      path: "Sources/tauri-plugin-vision")
  ]
)
