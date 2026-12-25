// swift-tools-version: 6.0
// For the tests only: `swift test --package-path macos`. The application is made by build.sh.
import PackageDescription

let package = Package(
    name: "TwakeDrive",
    platforms: [.macOS(.v15)],
    targets: [
        .target(
            name: "TwakeDrive",
            path: ".",
            exclude: ["Dev", "Tests", "build.sh", "README.md", "Supervisor/main.swift"],
            sources: ["Shared", "Extension", "Supervisor"],
            swiftSettings: [.swiftLanguageMode(.v5)],
            linkerSettings: [.linkedFramework("FileProvider")]
        ),
        .testTarget(name: "TwakeDriveTests", dependencies: ["TwakeDrive"], path: "Tests", swiftSettings: [.swiftLanguageMode(.v5)]),
    ]
)
