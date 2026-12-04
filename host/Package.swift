// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "webhid-for-search-host",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "webhid-for-search-host", targets: ["webhid-for-search-host"]),
    ],
    targets: [
        .target(name: "HostCore"),
        .executableTarget(name: "webhid-for-search-host", dependencies: ["HostCore"]),
        .testTarget(name: "HostCoreTests", dependencies: ["HostCore"]),
    ]
)
