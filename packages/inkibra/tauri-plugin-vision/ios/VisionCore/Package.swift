// swift-tools-version:5.9
import PackageDescription

// Dependency-free on purpose. The segmentation is the part worth proving, and
// `swift test` has to run it without a mobile toolchain or the generated
// `.tauri/tauri-api` checkout that the plugin package needs.
let package = Package(
  name: "VisionCore",
  platforms: [.macOS(.v13), .iOS("26.0")],
  products: [.library(name: "VisionCore", targets: ["VisionCore"])],
  targets: [
    .target(name: "VisionCore"),
    .testTarget(name: "VisionCoreTests", dependencies: ["VisionCore"]),
  ]
)
