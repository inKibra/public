// swift-tools-version:5.9
import PackageDescription

// Dependency-free on purpose: decoding the guest payload, choosing each item's
// type, and building Instagram's pasteboard are the parts worth proving, and
// `swift test` must run them without a mobile toolchain or the generated
// `.tauri/tauri-api` checkout the plugin package needs.
let package = Package(
  name: "SharingCore",
  platforms: [.macOS(.v13), .iOS(.v15)],
  products: [.library(name: "SharingCore", targets: ["SharingCore"])],
  targets: [
    .target(name: "SharingCore"),
    .testTarget(name: "SharingCoreTests", dependencies: ["SharingCore"]),
  ]
)
