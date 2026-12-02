// swift-tools-version: 6.0
// The Swift client, addable from https://github.com/pie6k/clientdb. The sources live in swift/, which has its
// own copy of this manifest for working on the package there; keep the two in sync.
import PackageDescription

let package = Package(
  name: "ClientDB",
  platforms: [.iOS(.v17), .macOS(.v14)],
  products: [
    .library(name: "ClientDBCore", targets: ["ClientDBCore"]),
    .library(name: "ClientDB", targets: ["ClientDB"]),
    .library(name: "ClientDBSQLite", targets: ["ClientDBSQLite"]),
    .executable(name: "clientdb-codegen", targets: ["clientdb-codegen"]),
    .plugin(name: "ClientDBPlugin", targets: ["ClientDBPlugin"]),
  ],
  dependencies: [
    .package(url: "https://github.com/groue/GRDB.swift.git", from: "7.0.0"),
  ],
  targets: [
    // Pure replica (spec/replica.md): no IO, no Observation. Passes spec/vectors on every platform.
    .target(name: "ClientDBCore", path: "swift/Sources/ClientDBCore"),
    // Entities, live queries, mutations, undo, sync (Observation, URLSession).
    .target(name: "ClientDB", dependencies: ["ClientDBCore"], path: "swift/Sources/ClientDB"),
    // SQLite storage on GRDB.
    .target(name: "ClientDBSQLite", dependencies: ["ClientDB", .product(name: "GRDB", package: "GRDB.swift")], path: "swift/Sources/ClientDBSQLite"),
    .target(name: "ClientDBCodegen", dependencies: ["ClientDBCore"], path: "swift/Sources/ClientDBCodegen"),
    .executableTarget(name: "clientdb-codegen", dependencies: ["ClientDBCodegen"], path: "swift/Sources/clientdb-codegen"),
    .plugin(name: "ClientDBPlugin", capability: .buildTool(), dependencies: ["clientdb-codegen"], path: "swift/Plugins/ClientDBPlugin"),

    .testTarget(name: "ClientDBCoreTests", dependencies: ["ClientDBCore"], path: "swift/Tests/ClientDBCoreTests"),
    .testTarget(name: "ClientDBCodegenTests", dependencies: ["ClientDBCodegen"], path: "swift/Tests/ClientDBCodegenTests", exclude: ["Golden"]),
    // Uses the plugin on spec/schemas/issues.json (copied as clientdb.schema.json).
    .testTarget(name: "ClientDBTests", dependencies: ["ClientDB", "ClientDBSQLite"], path: "swift/Tests/ClientDBTests", plugins: ["ClientDBPlugin"]),
    // Compiles the models generated for spec/schemas/agency.json.
    .testTarget(name: "AgencyModelsTests", dependencies: ["ClientDB"], path: "swift/Tests/AgencyModelsTests", plugins: ["ClientDBPlugin"]),
  ]
)
