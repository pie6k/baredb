import ClientDB
import ClientDBCore
import ClientDBSQLite
import Foundation
import Testing

@MainActor
@Suite("SQLite storage")
struct StorageTests {
  func tempPath() -> String {
    FileManager.default.temporaryDirectory.appendingPathComponent("clientdb-\(UUID().uuidString).sqlite").path
  }

  func eventually(_ condition: @MainActor () -> Bool) async {
    for _ in 0..<400 where !condition() { try? await Task.sleep(for: .milliseconds(5)) }
  }

  @Test func rowsAndOutboxSurviveRestart() async throws {
    let path = tempPath()
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.seed("issue", ["id": "i1", "teamId": "t1", "title": "Server", "hidden": false, "updatedAt": 1, "archivedAt": nil, "archivedBy": nil])

    // 1. Online: bootstrap into SQLite.
    var db: ClientDB? = try await ClientDB.open(schema: .generated, storage: SQLiteStorage(path: path), sync: SyncOptions(transport: server, pollInterval: nil))
    await eventually { db!.syncStatus == .online }
    let clientId = db!.clientId
    await db!.close()

    // 2. Offline: a local write lands in the outbox journal.
    db = try await ClientDB.open(schema: .generated, storage: SQLiteStorage(path: path))
    #expect(db!.clientId == clientId)
    #expect(db!.replica.syncId == "2")
    let issue = db!.issues["i1"]!
    #expect(issue.title == "Server")
    try issue.update { $0.title = "Offline edit" }
    let transactionId = db!.replica.outbox()[0].clientTransactionId
    await db!.close()
    db = nil

    // 3. Back online: the outbox is restored (re-expanded against the stored rows) and pushed.
    let storage = try SQLiteStorage(path: path)
    let stored = try await storage.load()
    #expect(stored?.snapshot.outbox.map(\.clientTransactionId) == [transactionId])
    let online = try await ClientDB.open(schema: .generated, storage: storage, sync: SyncOptions(transport: server, pollInterval: nil))
    #expect(online.issues["i1"]?.title == "Offline edit")
    await eventually { online.pendingCount == 0 && online.syncStatus == .online }
    #expect(await server.field("issue", "i1", 2) == "Offline edit")
    await online.flushStorage()
    #expect(try await storage.load()?.snapshot.outbox.isEmpty == true)
    await online.close()
  }

  @Test func changedModelIsRefetched() async throws {
    let path = tempPath()
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.seed("issue", ["id": "i1", "teamId": "t1", "title": "A", "hidden": false, "updatedAt": 1, "archivedAt": nil, "archivedBy": nil])
    let first = try await ClientDB.open(schema: .generated, storage: SQLiteStorage(path: path), sync: SyncOptions(transport: server, pollInterval: nil))
    await eventually { first.syncStatus == .online }
    await first.close()

    // Pretend the stored issue rows were written by an older schema version.
    let storage = try SQLiteStorage(path: path)
    var hashes = Dictionary(uniqueKeysWithValues: Schema.generated.models.map { ($0.name, $0.hash) })
    hashes["issue"] = "old"
    try await storage.writeIdentity(clientId: first.clientId, schemaHash: "old", modelHashes: hashes)

    let offline = try await ClientDB.open(schema: .generated, storage: SQLiteStorage(path: path))
    #expect(offline.issues["i1"] == nil, "rows of the changed model are dropped")
    #expect(offline.teams["t1"] != nil, "other models stay")
    await offline.close()

    let online = try await ClientDB.open(schema: .generated, storage: SQLiteStorage(path: path), sync: SyncOptions(transport: server, pollInterval: nil))
    await eventually { online.issues["i1"] != nil }
    #expect(online.issues["i1"]?.title == "A")
    await online.close()
  }

  @Test func hiddenFieldsTokensThePlanAndTheSessionAreStored() async throws {
    let path = tempPath()
    let storage = try SQLiteStorage(path: path)
    try await storage.writeIdentity(clientId: "c1", schemaHash: "h", modelHashes: [:])
    let row = PersistRow(model: "license", id: "l1", row: ["l1", "t1", "pro", .null], stamp: 3, hidden: ["key"])
    let plan = try AccessPlan(json: ["hash": "p1", "models": ["license": ["read": [["atoms": [["type": "public"]]]], "fields": [:]]]])
    try await storage.write(PersistDelta(rows: [row], syncId: "5", tokens: ["public|*"], plan: plan))
    let session = SessionState(viewer: SessionViewer(model: "user", id: "u1"), claims: ["staff": .granted, "currentTeam": .value("t1")], readOnly: true)
    try await storage.writeSession(session)

    let stored = try #require(try await SQLiteStorage(path: path).load())
    #expect(stored.snapshot.rows["license"] == [["l1", "t1", "pro", .null, 3, ["key"]]])
    #expect(stored.snapshot.syncId == "5")
    #expect(stored.snapshot.tokens == ["public|*"])
    #expect(stored.snapshot.plan?.hash == "p1")
    #expect(stored.session == session)

    try await storage.clear()
    #expect(try await storage.load() == nil)
  }
}
