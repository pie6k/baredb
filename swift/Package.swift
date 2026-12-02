// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "BareDB",
  platforms: [.iOS(.v17), .macOS(.v14)],
  products: [
    .library(name: "BareDBCore", targets: ["BareDBCore"]),
    .library(name: "BareDB", targets: ["BareDB"]),
    .library(name: "BareDBSQLite", targets: ["BareDBSQLite"]),
    .executable(name: "baredb-codegen", targets: ["baredb-codegen"]),
    .plugin(name: "BareDBPlugin", targets: ["BareDBPlugin"]),
  ],
  dependencies: [
    .package(url: "https://github.com/groue/GRDB.swift.git", from: "7.0.0"),
  ],
  targets: [
    // Pure replica (spec/replica.md): no IO, no Observation. Passes spec/vectors on every platform.
    .target(name: "BareDBCore"),
    // Entities, live queries, mutations, undo, sync (Observation, URLSession).
    .target(name: "BareDB", dependencies: ["BareDBCore"]),
    // SQLite storage on GRDB.
    .target(name: "BareDBSQLite", dependencies: ["BareDB", .product(name: "GRDB", package: "GRDB.swift")]),
    .target(name: "BareDBCodegen", dependencies: ["BareDBCore"]),
    .executableTarget(name: "baredb-codegen", dependencies: ["BareDBCodegen"]),
    .plugin(name: "BareDBPlugin", capability: .buildTool(), dependencies: ["baredb-codegen"]),

    .testTarget(name: "BareDBCoreTests", dependencies: ["BareDBCore"]),
    .testTarget(name: "BareDBCodegenTests", dependencies: ["BareDBCodegen"], exclude: ["Golden"]),
    // Uses the plugin on spec/schemas/issues.json (copied as baredb.schema.json).
    .testTarget(name: "BareDBTests", dependencies: ["BareDB", "BareDBSQLite"], plugins: ["BareDBPlugin"]),
    // Compiles the models generated for spec/schemas/agency.json.
    .testTarget(name: "AgencyModelsTests", dependencies: ["BareDB"], plugins: ["BareDBPlugin"]),
  ]
)
