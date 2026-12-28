// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "FactoryCore",
    platforms: [.macOS(.v13), .iOS(.v16)],
    products: [.library(name: "FactoryCore", targets: ["FactoryCore"])],
    targets: [
        .target(name: "FactoryCore"),
        .testTarget(name: "FactoryCoreTests", dependencies: ["FactoryCore"])
    ]
)
