import ClientDB
import ClientDBCore
import ClientDBSQLite
import Foundation
import Testing

/// End-to-end against the real server (`swift/E2E/run.sh` starts it and sets `CLIENTDB_E2E_URL`).
private let e2eURL = ProcessInfo.processInfo.environment["CLIENTDB_E2E_URL"].flatMap(URL.init(string:))

private enum Seed {
  static let alice = "00000000-0000-7000-8000-00000000000a"
  static let bob = "00000000-0000-7000-8000-00000000000b"
  static let team = "00000000-0000-7000-8000-000000000001"
  static let issue1 = "00000000-0000-7000-8000-000000000101"
  static let hidden = "00000000-0000-7000-8000-000000000102"
}

@MainActor
@Suite("E2E against the v2 server", .enabled(if: e2eURL != nil), .serialized)
struct E2ETests {
  func open(_ user: String, realtime: Bool = false, storage: any ClientStorage = MemoryStorage()) async throws -> ClientDB {
    let db = try await ClientDB.open(schema: .generated, storage: storage, sync: SyncOptions(url: e2eURL!, realtime: realtime, pollInterval: nil, token: { user }))
    try await until("\(user) online") { db.syncStatus == .online }
    return db
  }

  func until(_ what: String, timeout: Duration = .seconds(10), _ condition: @MainActor () -> Bool) async throws {
    let deadline = ContinuousClock.now + timeout
    while !condition() {
      if ContinuousClock.now > deadline { throw E2EError.timeout(what) }
      try await Task.sleep(for: .milliseconds(20))
    }
  }

  enum E2EError: Error { case timeout(String) }

  @Test func bootstrapRespectsPermissions() async throws {
    let bob = try await open(Seed.bob)
    #expect(bob.teams[Seed.team]?.name == "Core")
    #expect(bob.issues[Seed.issue1]?.title == "Seeded")
    #expect(bob.issues[Seed.hidden] == nil, "hidden issues are admin-only")
    #expect(bob.teams[Seed.team]!.members.count == 2)
    #expect(!bob.replica.groups.isEmpty)
    let alice = try await open(Seed.alice)
    #expect(alice.issues[Seed.hidden]?.title == "Admins only")
    await bob.close()
    await alice.close()
  }

  @Test func liveConnectionWhenSupported() async throws {
    let alice = try await open(Seed.alice, realtime: true)
    print("E2E: realtime WebSocket \(alice.isLive ? "connected" : "unavailable on this platform; polling")")
    await alice.close()
  }

  @Test func writesConfirmAndPropagateLive() async throws {
    let bob = try await open(Seed.bob)
    let alice = try await open(Seed.alice, realtime: true)

    let created = try bob.issues.create(.init(teamId: Seed.team, title: "From Swift"))
    #expect(created.hasPendingWrites)
    let id = created.id
    try await bob.issues[id]!.update { $0.title = "From Swift (edited)" }.confirmed()
    #expect(!created.hasPendingWrites)
    #expect(bob.pendingCount == 0)

    // Without WebSocket support (Linux with an older libcurl) the client polls instead; pull explicitly.
    if !alice.isLive { try await alice.sync() }
    try await until("alice sees bob's issue") { alice.issues[id]?.title == "From Swift (edited)" }

    // Alice (realtime) edits; Bob (HTTP) sees it on his next pull.
    try await alice.issues[id]!.update { $0.title = "Alice was here" }.confirmed()
    try await bob.sync()
    #expect(bob.issues[id]?.title == "Alice was here")

    // Delete with undo round-trips through the server too.
    let comment = try bob.comments.create(.init(issueId: id, body: "note"))
    try await bob.issues[id]!.comments.preload()
    try await bob.issues[id]!.delete().confirmed()
    #expect(!comment.exists)
    if !alice.isLive { try await alice.sync() }
    try await until("alice sees the delete") { alice.issues[id] == nil }
    await bob.close()
    await alice.close()
  }

  @Test func forbiddenWritesRollBack() async throws {
    let bob = try await open(Seed.bob)
    let issue = bob.issues[Seed.issue1]!
    let mutation = try issue.update { $0.hidden = true }
    #expect(issue.hidden)
    do {
      try await mutation.confirmed()
      Testing.Issue.record("expected a rejection")
    } catch let rejection as TransactionRejection {
      #expect(rejection.code == "Forbidden")
    }
    #expect(!issue.hidden)
    #expect(bob.pendingCount == 0)
    await bob.close()
  }

  @Test func partialCommentsLoadOnDemand() async throws {
    let bob = try await open(Seed.bob)
    let comments = bob.issues[Seed.issue1]!.comments
    try await comments.preload()
    #expect(comments.status == .complete)
    #expect(comments.rows.map(\.body).contains("first comment"))
    await bob.close()
  }

  @Test func offlineWritesSurviveRestart() async throws {
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("clientdb-e2e-\(UUID().uuidString).sqlite").path
    let first = try await open(Seed.bob, storage: SQLiteStorage(path: path))
    await first.close()

    // Offline: no sync configured; the write waits in the SQLite outbox.
    let offline = try await ClientDB.open(schema: .generated, storage: SQLiteStorage(path: path))
    let issue = try offline.issues.create(.init(teamId: Seed.team, title: "Written offline"))
    let id = issue.id
    await offline.close()

    let online = try await open(Seed.bob, storage: SQLiteStorage(path: path))
    try await until("outbox drained") { online.pendingCount == 0 }
    let check = try await open(Seed.alice)
    #expect(check.issues[id]?.title == "Written offline")
    await online.close()
    await check.close()
  }

  @Test func wrongTokenIsUnauthorized() async throws {
    let db = try await ClientDB.open(schema: .generated, sync: SyncOptions(url: e2eURL!, pollInterval: nil, token: { "nobody" }))
    try await until("offline") { if case .offline = db.syncStatus { true } else { false } }
    await db.close()
  }
}
