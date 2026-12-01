import Foundation
import PackagePlugin

/// Generates the model classes of a target from the `clientdb.schema.json` among its sources.
/// Export the schema with `exportSchema(schema)` from `@clientdb/schema` (or the Prisma generator).
@main
struct ClientDBPlugin: BuildToolPlugin {
  func createBuildCommands(context: PluginContext, target: Target) throws -> [Command] {
    guard let module = target.sourceModule else { return [] }
    return try commands(files: module.sourceFiles.map(\.url), workDirectory: context.pluginWorkDirectoryURL, tool: context.tool(named: "clientdb-codegen").url)
  }
}

func commands(files: [URL], workDirectory: URL, tool: URL) -> [Command] {
  files.filter { $0.lastPathComponent == "clientdb.schema.json" }.map { schema in
    let output = workDirectory.appendingPathComponent("ClientDBModels.swift")
    return .buildCommand(
      displayName: "Generating clientdb models from \(schema.lastPathComponent)",
      executable: tool,
      arguments: [schema.path, output.path],
      inputFiles: [schema],
      outputFiles: [output])
  }
}

#if canImport(XcodeProjectPlugin)
  import XcodeProjectPlugin

  extension ClientDBPlugin: XcodeBuildToolPlugin {
    func createBuildCommands(context: XcodePluginContext, target: XcodeTarget) throws -> [Command] {
      try commands(files: target.inputFiles.map(\.url), workDirectory: context.pluginWorkDirectoryURL, tool: context.tool(named: "clientdb-codegen").url)
    }
  }
#endif
