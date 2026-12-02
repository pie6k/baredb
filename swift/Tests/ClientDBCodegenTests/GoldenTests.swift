import ClientDBCodegen
import Foundation
import Testing

private let here = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
private let spec = here.appendingPathComponent("../../../spec").standardizedFileURL

/// The generated code for the spec schemas is checked in (`Golden/`). Regenerate with
/// `CLIENTDB_UPDATE_GOLDEN=1 swift test --filter Golden`.
@Suite("Codegen golden files")
struct GoldenTests {
  @Test(arguments: ["issues", "agency", "license"])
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

  /// A v2 field (`spec/schema-ir.schema.json`); `extra` adds or overrides properties.
  private func field(_ name: String, _ kind: String, _ extra: String = "") -> String {
    #"{"name":"\#(name)","kind":"\#(kind)","nullable":false,"default":null,"indexed":false,"unique":false,"generated":false,"hash":"\#(name)"\#(extra)}"#
  }

  private func model(_ name: String, _ fields: [String], serverOnly: Bool = false) -> String {
    #"{"name":"\#(name)","hash":"\#(name)","load":"eager","loadKeys":["id"],"serverOnly":\#(serverOnly),"archivable":false,"idFrom":null,"updatedAt":[],"indexes":[],"fields":[\#(fields.joined(separator: ","))]}"#
  }

  private func schema(_ models: [String], relations: String = "[]") -> String {
    #"{"format":"clientdb.schema","version":2,"hash":"h","models":[\#(models.joined(separator: ","))],"relations":\#(relations)}"#
  }

  @Test func names() throws {
    let json = schema([
      model(
        "time_entry",
        [
          field("id", "id"),
          field("state", "enum", #","default":{"kind":"value","value":"in-progress"},"values":["in-progress","done","2nd"]"#),
          field("default", "string", #","nullable":true"#),
        ])
    ])
    let code = try Generator(schemaJSON: json).generate()
    #expect(code.contains("final class TimeEntry: Entity"))
    #expect(code.contains("var time_entries: ModelCollection<TimeEntry>") || code.contains("var timeEntries"))
    #expect(code.contains("case inProgress = \"in-progress\""))
    #expect(code.contains("case _2nd = \"2nd\""))
    #expect(code.contains("var `default`: String?"))
  }

  @Test func serverOnlyModelsAreSkipped() throws {
    let json = schema(
      [model("team", [field("id", "id")]), model("membership", [field("id", "id"), field("teamId", "uuid")], serverOnly: true)],
      relations:
        #"[{"child":"membership","fk":"teamId","parent":"team","as":"team","inverse":"memberships","nullable":false,"owned":false,"onDelete":"restrict","eager":false}]"#
    )
    let code = try Generator(schemaJSON: json).generate()
    #expect(code.contains("final class Team: Entity"))
    #expect(!code.contains("class Membership"))
    #expect(!code.contains("var memberships"))
  }

  @Test func fieldOptions() throws {
    let json = schema([
      model(
        "invoice",
        [
          field("id", "id", #","prefix":"inv_""#),
          field("total", "decimal"),
          field("number", "number", #","generated":true"#),
          field("note", "string", #","restricted":true"#),
          field("code", "string", #","unique":true"#),
        ])
    ])
    let code = try Generator(schemaJSON: json).generate()
    #expect(code.contains("/// Generated ids start with `inv_`."))
    #expect(code.contains("public internal(set) var total: String {"), "decimals are exact strings")
    #expect(code.contains("public internal(set) var note: String? {"), "restricted fields are nil while hidden")
    #expect(code.contains("public internal(set) var number: Double? {"), "generated fields are nil until the server fills them in")
    let insert = code.components(separatedBy: "struct Insert")[1].components(separatedBy: "struct Changes")[0]
    let changes = code.components(separatedBy: "struct Changes")[1]
    #expect(insert.contains("var total: String") && insert.contains("var note: String") && insert.contains("var code: String"))
    #expect(!insert.contains("number"), "generated fields can't be written")
    #expect(!changes.contains("number"))
    #expect(changes.contains("var note: String {"))
  }
}
