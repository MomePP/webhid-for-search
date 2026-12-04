// swift-tools-version: 6.0
import PackageDescription

// With only the Command Line Tools installed, SwiftPM's Swift Testing build forgets TestingMacros on every
// rebuild after the first ("plugin for module 'TestingMacros' not found"). Naming the plugin folders of the
// Command Line Tools and of Xcode up front avoids it; a folder that does not exist is ignored.
let testingMacros = [
    "/Library/Developer/CommandLineTools/usr/lib/swift/host/plugins/testing",
    "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/usr/lib/swift/host/plugins/testing",
]

let package = Package(
    name: "webhid-for-search-host",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "webhid-for-search-host", targets: ["webhid-for-search-host"]),
    ],
    targets: [
        .target(name: "HostCore"),
        .executableTarget(name: "webhid-for-search-host", dependencies: ["HostCore"]),
        .testTarget(
            name: "HostCoreTests",
            dependencies: ["HostCore"],
            swiftSettings: [.unsafeFlags(testingMacros.flatMap { ["-plugin-path", $0] })]),
    ]
)
