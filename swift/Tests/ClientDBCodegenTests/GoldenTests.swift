import ClientDBCodegen
import Foundation
import Testing

private let here = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
private let spec = here.appendingPathComponent("../../../spec").standardizedFileURL

/// The generated code for the spec schemas is checked in (`Golden/`). Regenerate with
/// `CLIENTDB_UPDATE_GOLDEN=1 swift test --filter Golden`.
@Suite("Codegen golden files")
struct GoldenTests {
  @Test(arguments: ["issues", "agency"])
  func golden(_ name: String) throws {
    let json = try String(contentsOf: spec.appendingPathComponent("schemas/\(name).json"), encoding: .utf8)
    let code = try Generator(schemaJSON: json).generate()
    let file = here.appendingPathComponent("Golden/\(name).swift")
    if ProcessInfo.processInfo.environment["CLIENTDB_UPDATE_GOLDEN"] != nil {
      try code.write(to: file, atomically: true, encoding: .utf8)
    }
    let golden = try String(contentsOf: file, encoding: .utf8)
    #expect(code == golden, "Generated code for \(name).json changed; regenerate with CLIENTDB_UPDATE_GOLDEN=1")
  }

  @Test func pluginSchemasMatchSpec() throws {
    for (target, name) in [("ClientDBTests", "issues"), ("AgencyModelsTests", "agency")] {
      let copy = try Data(contentsOf: here.appendingPathComponent("../\(target)/clientdb.schema.json"))
      let original = try Data(contentsOf: spec.appendingPathComponent("schemas/\(name).json"))
      #expect(copy == original, "Tests/\(target)/clientdb.schema.json is out of date with spec/schemas/\(name).json")
    }
  }

  @Test func names() throws {
    let json = """
      {"format":"clientdb.schema","version":1,"hash":"h","models":[{"name":"time_entry","hash":"m","load":"eager","sync":true,"archivable":null,"idFrom":null,"updatedAt":[],"indexes":[],
      "fields":[{"name":"id","kind":"id","nullable":false,"default":null,"indexed":false,"hash":"a"},
      {"name":"state","kind":"enum","nullable":false,"default":{"kind":"value","value":"in-progress"},"values":["in-progress","done","2nd"],"indexed":false,"hash":"b"},
      {"name":"default","kind":"string","nullable":true,"default":null,"indexed":false,"hash":"c"}]}],"relations":[]}
      """
    let code = try Generator(schemaJSON: json).generate()
    #expect(code.contains("final class TimeEntry: Entity"))
    #expect(code.contains("var time_entries: ModelCollection<TimeEntry>") || code.contains("var timeEntries"))
    #expect(code.contains("case inProgress = \"in-progress\""))
    #expect(code.contains("case _2nd = \"2nd\""))
    #expect(code.contains("var `default`: String?"))
  }

  @Test func viewerFieldsAreNotPartOfInsert() throws {
    let json = """
      {"format":"clientdb.schema","version":1,"hash":"h","models":[{"name":"note","hash":"m","load":"eager","sync":true,"archivable":null,"idFrom":null,"updatedAt":[],"indexes":[],
      "fields":[{"name":"id","kind":"id","nullable":false,"default":null,"indexed":false,"hash":"a"},
      {"name":"authorId","kind":"uuid","nullable":false,"default":{"kind":"viewer"},"indexed":true,"hash":"b"},
      {"name":"body","kind":"string","nullable":false,"default":null,"indexed":false,"hash":"c"}]}],"relations":[]}
      """
    let code = try Generator(schemaJSON: json).generate()
    #expect(code.contains("var authorId: String"))
    #expect(code.contains("init(id: String? = nil, body: String)"))
    #expect(!code.contains("self.authorId = authorId"))
  }
}
