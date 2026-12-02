// swift-tools-version: 6.0
// Development manifest for working inside swift/. The root Package.swift (what apps add from GitHub) mirrors it with paths into swift/; keep the two in sync.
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
    .target(name: "ClientDBCore"),
    // Entities, live queries, mutations, undo, sync (Observation, URLSession).
    .target(name: "ClientDB", dependencies: ["ClientDBCore"]),
    // SQLite storage on GRDB.
    .target(name: "ClientDBSQLite", dependencies: ["ClientDB", .product(name: "GRDB", package: "GRDB.swift")]),
    .target(name: "ClientDBCodegen", dependencies: ["ClientDBCore"]),
    .executableTarget(name: "clientdb-codegen", dependencies: ["ClientDBCodegen"]),
    .plugin(name: "ClientDBPlugin", capability: .buildTool(), dependencies: ["clientdb-codegen"]),

    .testTarget(name: "ClientDBCoreTests", dependencies: ["ClientDBCore"]),
    .testTarget(name: "ClientDBCodegenTests", dependencies: ["ClientDBCodegen"], exclude: ["Golden"]),
    // Uses the plugin on spec/schemas/issues.json (copied as clientdb.schema.json).
    .testTarget(name: "ClientDBTests", dependencies: ["ClientDB", "ClientDBSQLite"], plugins: ["ClientDBPlugin"]),
    // Compiles the models generated for spec/schemas/agency.json.
    .testTarget(name: "AgencyModelsTests", dependencies: ["ClientDB"], plugins: ["ClientDBPlugin"]),
  ]
)
