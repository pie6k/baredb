import ClientDBCore
import Foundation
import Testing

let specURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../spec").standardizedFileURL

private let vectorFiles: [String] = {
  let dir = specURL.appendingPathComponent("vectors")
  return ((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []).filter { $0.hasSuffix(".json") }.sorted()
}()

private let schemaCache = SchemaCache()

final class SchemaCache: @unchecked Sendable {
  private let lock = NSLock()
  private var schemas: [String: Schema] = [:]

  func schema(_ file: String) throws -> Schema {
    lock.lock()
    defer { lock.unlock() }
    if let s = schemas[file] { return s }
    let s = try Schema(data: Data(contentsOf: specURL.appendingPathComponent("schemas/\(file)")))
    schemas[file] = s
    return s
  }
}

@Suite("Conformance vectors (spec/vectors)")
struct VectorTests {
  @Test func hasVectors() {
    #expect(vectorFiles.count >= 53)
  }

  @Test func detectsMismatches() throws {
    var vector = try JSONValue.parse(Data(contentsOf: specURL.appendingPathComponent("vectors/rebase.json"))).objectValue!
    var steps = vector["steps"]!.arrayValue!
    var last = steps[steps.count - 1].objectValue!
    var expect = last["expect"]!.objectValue!
    expect["syncId"] = "tampered"
    last["expect"] = .object(expect)
    steps[steps.count - 1] = .object(last)
    vector["steps"] = .array(steps)
    let mismatch = try Conformance.check(vector: .object(vector), schema: try schemaCache.schema("issues.json"))
    #expect(mismatch?.step == steps.count - 1)
  }

  @Test(arguments: vectorFiles)
  func vector(_ file: String) throws {
    let vector = try JSONValue.parse(Data(contentsOf: specURL.appendingPathComponent("vectors/\(file)")))
    let schema = try schemaCache.schema(vector["schema"]?.stringValue ?? "")
    let mismatch = try Conformance.check(vector: vector, schema: schema)
    #expect(mismatch == nil, "\(mismatch.map(String.init(describing:)) ?? "")")
  }
}

@Suite("Partial models")
struct PartialModelTests {
  @Test func everyRelationForeignKeyIsALoadKey() throws {
    let comment = try schemaCache.schema("agency.json")["comment"]!
    #expect(comment.load == .partial)
    #expect(comment.loadKeys == ["taskId", "authorId"])
    #expect(comment.isPartialSource("authorId"))
    #expect(!comment.isPartialSource("body"))
    #expect(!comment.isPartialSource(nil))
    #expect(try schemaCache.schema("agency.json")["task"]!.loadKeys == [])
  }

  @Test func rejectsTheOldShapeAndPartialModelsWithoutRelations() {
    let model = { (load: String) in
      #"{"format":"clientdb.schema","version":1,"hash":"h","models":[{"name":"a","hash":"m","load":\#(load),"sync":true,"archivable":null,"idFrom":null,"updatedAt":[],"indexes":[],"fields":[{"name":"id","kind":"id","nullable":false,"default":null,"indexed":false,"hash":"x"}]}],"relations":[]}"#
    }
    #expect(throws: SchemaError.self) { try Schema(json: model(#"{"partial":["bId"]}"#)) }
    #expect(throws: SchemaError.self) { try Schema(json: model(#""partial""#)) }
    #expect(throws: Never.self) { try Schema(json: model(#""lazy""#)) }
  }
}
