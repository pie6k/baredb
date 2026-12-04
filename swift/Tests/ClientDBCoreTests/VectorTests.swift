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
    #expect(vectorFiles.count >= 60)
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

@Suite("Lazy models")
struct LazyModelTests {
  @Test func loadKeysComeFromTheSchema() throws {
    let schema = try schemaCache.schema("agency.json")
    let comment = schema["comment"]!
    #expect(comment.load == .lazy)
    #expect(comment.loadKeys == ["id", "taskId", "authorId"])
    #expect(schema["task"]!.load == .eager)
  }

  @Test func readsByALoadKeyLoadThatKeyAndOtherReadsLoadTheWholeModel() throws {
    let schema = try schemaCache.schema("agency.json")
    let replica = Replica(schema: schema, clientId: "client")
    let comment = schema["comment"]!
    #expect(replica.coverage(of: comment, field: "authorId", key: "m1") == LoadKey(model: "comment", field: "authorId", key: "m1"))
    #expect(replica.coverage(of: comment, field: "body", key: "hi") == .model("comment"))
    #expect(replica.coverage(of: schema["task"]!, field: "projectId", key: "p1") == nil)
    #expect(Replica(schema: schema, clientId: "client", load: .lazy).coverage(of: schema["task"]!, field: "projectId", key: "p1") != nil)
    replica.markCovered("comment", nil, .null)
    #expect(replica.isCovered("comment", "taskId", "t1"))
  }

  @Test func rejectsOtherSchemaVersionsAndLoadModes() {
    let document = { (version: Int, load: String) in
      #"{"format":"clientdb.schema","version":\#(version),"hash":"h","models":[{"name":"a","hash":"m","load":\#(load),"loadKeys":["id"],"serverOnly":false,"archivable":false,"idFrom":null,"updatedAt":[],"indexes":[],"fields":[{"name":"id","kind":"id","nullable":false,"default":null,"indexed":false,"unique":false,"generated":false,"hash":"x"}]}],"relations":[]}"#
    }
    #expect(throws: SchemaError.self) { try Schema(json: document(1, #""lazy""#)) }
    #expect(throws: SchemaError.self) { try Schema(json: document(2, #""partial""#)) }
    #expect(throws: SchemaError.self) { try Schema(json: document(2, #""eager:critical""#)) }
    #expect(throws: Never.self) { try Schema(json: document(2, #""lazy""#)) }
  }
}

@Suite("Load tracking (eviction)")
struct LoadTrackingTests {
  private func upsert(_ id: String, task: String = "t1") -> SyncAction {
    .upsert(model: "comment", id: id, stamp: 1, row: [.string(id), .string(task), "m1", "hi", false], hidden: nil)
  }

  private func load(_ actions: [SyncAction], covered: [LoadKey] = []) -> LoadResult {
    LoadResult(actions: actions, covered: covered, stamp: 1, tokens: [], planHash: "")
  }

  private func ids(_ replica: Replica) -> [String] { (try? replica.table("comment").rows.keys.sorted()) ?? [] }

  @Test func dropsALoadsRowsUnlessAnotherLoadAPermanentCoverageOrAPendingWriteHoldsThem() throws {
    let replica = Replica(schema: try schemaCache.schema("agency.json"), clientId: "client", trackLoads: true)
    let first = try #require(replica.finishLoad(load([upsert("c1"), upsert("c2")], covered: [LoadKey(model: "comment", field: "id", key: "c1")])).load)
    let second = try #require(replica.finishLoad(load([upsert("c2"), upsert("c3")])).load)
    replica.finishLoad(load([upsert("c4")]))
    replica.markCovered("comment", "id", "c4")
    #expect(replica.rowCount == 4)
    #expect(replica.trackedLoad(first)?.keys == ["comment.id=c1"])

    replica.touchLoad(first)
    #expect(replica.evict(maxRows: 3) { _ in false } == [second])
    #expect(ids(replica) == ["c1", "c2", "c4"])

    _ = try replica.commit("tx1", [.update(model: "comment", id: "c1", data: ["body": "edited"])])
    #expect(replica.evict(maxRows: 0) { _ in false }.count == 2)
    #expect(!replica.isCovered("comment", "id", "c1"))
    // c1 has a pending write; c4 was marked covered for good (a bootstrap's coverage).
    #expect(ids(replica) == ["c1", "c4"])
    #expect(replica.isCovered("comment", "id", "c4"))
  }

  @Test func aRowReadMarksEveryLoadHoldingItAsUsed() throws {
    let replica = Replica(schema: try schemaCache.schema("agency.json"), clientId: "client", trackLoads: true)
    let byTask = try #require(replica.finishLoad(load([upsert("c1")], covered: [LoadKey(model: "comment", field: "taskId", key: "t1")])).load)
    let other = try #require(replica.finishLoad(load([upsert("c2", task: "t2")])).load)
    let row = try #require(replica.get("comment", "c1"))
    #expect(replica.loadsHolding(row) == [byTask])
    replica.touchRow(row)
    #expect(replica.evict(maxRows: 1) { _ in false } == [other])
  }
}

@Suite("Restricted fields")
struct RestrictedFieldTests {
  @Test func fieldsTheViewerDoesNotReadAreHidden() throws {
    let replica = Replica(schema: try schemaCache.schema("license.json"), clientId: "client")
    replica.receive(SyncPacket(syncId: "1", actions: [
      .upsert(model: "license", id: "l1", stamp: 1, row: ["l1", "t1", "pro", "secret"], hidden: nil),
      .upsert(model: "license", id: "l2", stamp: 1, row: ["l2", "t1", "pro", .null], hidden: ["key"]),
    ]))
    let readable = try #require(replica.get("license", "l1"))
    let hidden = try #require(replica.get("license", "l2"))
    #expect(readable["key"] == "secret" && !readable.isHidden("key"))
    #expect(hidden["key"] == .null && hidden.isHidden("key"))
    #expect(!hidden.isHidden("plan"))
  }
}

@Suite("Access evaluation")
struct AccessTests {
  @Test func rowsATokenNoLongerGrantsGoAndUnsentTransactionsOnThemAreRejected() throws {
    let replica = Replica(schema: try schemaCache.schema("issues.json"), clientId: "client")
    let plan = try AccessPlan(json: ["hash": "p1", "models": ["team": ["read": [["atoms": [["type": "id", "kind": "team.member"]]]], "fields": [:]]]])
    replica.setAccess(tokens: ["team.member|t1", "team.member|t2"], planHash: "p1", plan: plan)
    replica.ingest("team", [["t1", "one", 1], ["t2", "two", 1]])
    replica.receive(SyncPacket(syncId: "1"))
    _ = try replica.commit("sent", [.update(model: "team", id: "t1", data: ["name": "sent edit"]), .update(model: "team", id: "t2", data: ["name": "kept"])])
    _ = replica.stampBases()
    _ = try replica.commit("unsent", [.update(model: "team", id: "t1", data: ["name": "unsent edit"])])
    _ = replica.take()
    replica.receive(SyncPacket(syncId: "2", actions: [.tokens(add: [], remove: ["team.member|t1"])]))
    let settled = replica.take().settled
    #expect(settled.map(\.transactionId) == ["unsent"])
    #expect(settled.first?.rejection?.code == "AccessLost")
    #expect(replica.outbox().map(\.clientTransactionId) == ["sent"])
    #expect(replica.get("team", "t2")?.data == ["t2", "kept"])
  }
}

/// `spec/hashes.json`: what every implementation computes alike.
let hashes = try! JSONValue.parse(Data(contentsOf: specURL.appendingPathComponent("hashes.json")))

@Suite("Hashes (spec/hashes.json)")
struct HashTests {
  @Test func interestHashes() {
    let vectors = hashes["interestHashes"]?.arrayValue ?? []
    #expect(vectors.count > 3)
    for vector in vectors {
      #expect(interestHash((vector["addresses"]?.arrayValue ?? []).compactMap(\.stringValue)) == vector["hash"]?.stringValue, "\(vector["name"]?.stringValue ?? "")")
    }
  }

  @Test func rowEncodingsAndDigests() {
    let vectors = hashes["rowDigests"]?.arrayValue ?? []
    #expect(vectors.count > 3)
    for vector in vectors {
      let name = vector["name"]?.stringValue ?? ""
      var digest = Digest()
      for row in vector["rows"]?.arrayValue ?? [] {
        let encoded = canonicalRow(
          (row["fields"]?.arrayValue ?? []).compactMap(\.stringValue), row["values"]?.arrayValue ?? [], hidden: row["hidden"]?.arrayValue?.compactMap(\.stringValue))
        #expect(encoded == row["encoded"]?.stringValue, "\(name)")
        digest.add(model: row["model"]?.stringValue ?? "", id: row["id"]?.stringValue ?? "", encoded: encoded)
      }
      #expect(digest.description == vector["digest"]?.stringValue, "\(name)")
    }
  }

  @Test func schemaIds() throws {
    let vectors = hashes["schemaIds"]?.arrayValue ?? []
    #expect(vectors.count > 4)
    for vector in vectors {
      let manifest = (vector["manifest"]?.objectValue ?? [:]).reduce(into: [String: String]()) { $0[$1.key] = $1.value.stringValue }
      #expect(schemaId(of: manifest) == vector["id"]?.stringValue, "\(vector["name"]?.stringValue ?? "")")
    }
  }

  @Test func namesASchemaByItsSyncedModels() throws {
    let vectors = hashes["schemaIds"]?.arrayValue ?? []
    let issues = try schemaCache.schema("issues.json")
    #expect(issues.id == vectors.first { $0["name"]?.stringValue == "issues.json" }?["id"]?.stringValue)
    #expect(issues.manifest.count == issues.models.filter { !$0.serverOnly }.count)
  }
}
