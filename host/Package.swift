// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "webhid-for-search-host",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "HostCore"),
        .testTarget(name: "HostCoreTests", dependencies: ["HostCore"]),
    ]
)
