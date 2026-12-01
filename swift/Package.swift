// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "ClientDB",
  platforms: [.iOS(.v17), .macOS(.v14)],
  products: [
    .library(name: "ClientDBCore", targets: ["ClientDBCore"]),
  ],
  targets: [
    .target(name: "ClientDBCore"),
    .testTarget(name: "ClientDBCoreTests", dependencies: ["ClientDBCore"]),
  ]
)
