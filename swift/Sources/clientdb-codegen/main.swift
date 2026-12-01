import ClientDBCodegen
import Foundation

// clientdb-codegen <clientdb.schema.json> <output.swift> [--access public|internal]
var args = Array(CommandLine.arguments.dropFirst())
var access = "public"
if let i = args.firstIndex(of: "--access"), i + 1 < args.count {
  access = args[i + 1]
  args.removeSubrange(i...(i + 1))
}
guard args.count == 2 else {
  FileHandle.standardError.write(Data("usage: clientdb-codegen <clientdb.schema.json> <output.swift> [--access public|internal]\n".utf8))
  exit(64)
}
do {
  let json = try String(contentsOf: URL(fileURLWithPath: args[0]), encoding: .utf8)
  let code = try Generator(schemaJSON: json, accessLevel: access).generate()
  let output = URL(fileURLWithPath: args[1])
  // Leave the file untouched when nothing changed, so dependent targets don't rebuild.
  if (try? String(contentsOf: output, encoding: .utf8)) != code { try code.write(to: output, atomically: true, encoding: .utf8) }
} catch {
  FileHandle.standardError.write(Data("clientdb-codegen: \(error)\n".utf8))
  exit(1)
}
