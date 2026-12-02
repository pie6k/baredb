import ClientDB
import ClientDBCore
import Foundation
import Observation
import Testing

/// Deterministic ids and clock.
func testEnvironment() -> ClientEnvironment {
  let counter = Counter()
  return ClientEnvironment(now: { 1_000_000 }, newId: { "id-\(counter.next())" })
}

final class Counter: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0
  func next() -> Int {
    lock.lock()
    defer { lock.unlock() }
    value += 1
    return value
  }
}

@MainActor
func seeded() throws -> (ClientDB, Team, User) {
  let db = ClientDB(schema: .generated, clientId: "c1", environment: testEnvironment())
  let team = try db.teams.create(.init(name: "Core"))
  let alice = try db.users.create(.init(name: "Alice"))
  return (db, team, alice)
}

/// Records whether reading `read` is invalidated by the next change.
@MainActor
final class ChangeProbe {
  var fired = false
  init(_ read: @escaping @MainActor () -> Void) {
    withObservationTracking { read() } onChange: { [weak self] in
      MainActor.assumeIsolated { self?.fired = true }
    }
  }
}

@MainActor
@Suite("Typed client API")
struct ClientTests {
  @Test func createUpdateDeleteUndo() throws {
    let (db, team, alice) = try seeded()
    let issue = try db.issues.create(.init(teamId: team.id, title: "First", assigneeId: alice.id))
    #expect(issue.title == "First")
    #expect(issue.hidden == false)
    #expect(issue.updatedAt == Date(timeIntervalSince1970: 1000))
    #expect(issue.team === team)
    #expect(issue.assignee === alice)
    #expect(team.issues.rows.map(\.id) == [issue.id])
    #expect(db.issues[issue.id] === issue)

    try issue.update { $0.title = "Renamed" }
    #expect(issue.title == "Renamed")
    #expect(issue.hasPendingWrites)
    try db.undo()
    #expect(issue.title == "First")
    try db.redo()
    #expect(issue.title == "Renamed")

    // The issue's comments are a partial model that was never loaded, so the delete can't be undone
    // (spec/replica.md §4: unloaded descendants).
    try issue.delete()
    #expect(!issue.exists)
    #expect(team.issues.rows.isEmpty)
    #expect(db.issues[issue.id] == nil)

    let member = try db.teamMembers.create(.init(userId: alice.id, teamId: team.id, role: .admin))
    #expect(member.role == .admin)
    #expect(team.members.rows.first === member)
    try member.delete()
    #expect(!member.exists)
    try db.undo()
    #expect(member.exists)
    #expect(team.members.rows.first === member)
  }

  @Test func perFieldObservation() throws {
    let (db, team, _) = try seeded()
    let issue = try db.issues.create(.init(teamId: team.id, title: "A"))
    let titleProbe = ChangeProbe { _ = issue.title }
    let hiddenProbe = ChangeProbe { _ = issue.hidden }
    try issue.update { $0.title = "B" }
    #expect(titleProbe.fired)
    #expect(!hiddenProbe.fired)

    let query = team.issues
    let rowsProbe = ChangeProbe { _ = query.rows }
    try issue.update { $0.title = "C" }
    #expect(!rowsProbe.fired, "a field change that keeps the window doesn't re-publish rows")
    _ = try db.issues.create(.init(teamId: team.id, title: "D"))
    #expect(rowsProbe.fired)
  }

  @Test func sortedLimitedRangeQuery() throws {
    let (db, team, _) = try seeded()
    for (i, title) in ["c", "a", "d", "b", "e"].enumerated() {
      try db.issues.create(.init(id: "i\(i)", teamId: team.id, title: title, updatedAt: Date(timeIntervalSince1970: Double(i))))
    }
    let q = db.issues.query(.where(\.teamId == team.id, \.title >= "b").sorted(by: \.title).limit(3))
    #expect(q.rows.map(\.title) == ["b", "c", "d"])
    #expect(q.count == 4)
    try db.issues["i1"]!.update { $0.title = "z" }
    #expect(q.rows.map(\.title) == ["b", "c", "d"])
    #expect(q.count == 5)
    try db.issues["i0"]!.update { $0.title = "a" }
    #expect(q.rows.map(\.title) == ["b", "d", "e"])
    let desc = db.issues.query(Query<Issue>.all.sorted(by: \.updatedAt, .descending))
    #expect(desc.rows.map(\.id) == ["i4", "i3", "i2", "i1", "i0"])
    #expect(db.query(Issue.self, .where(\.teamId == team.id, \.title >= "b").sorted(by: \.title).limit(3)) === q, "interned by spec")
    #expect(db.issues.query(.where(.oneOf(\.title, ["a", "z"]))).count == 2)
    #expect(db.issues.query(.where(\.assigneeId == nil)).count == 5)
  }

  @Test func archiveHidesOwnedChildren() throws {
    let (db, team, _) = try seeded()
    let issue = try db.issues.create(.init(teamId: team.id, title: "A"))
    let comment = try db.comments.create(.init(issueId: issue.id, body: "hi"))
    let all = db.comments.all
    #expect(all.rows.count == 1)
    try issue.archive(at: Date(timeIntervalSince1970: 5))
    #expect(issue.isArchived)
    #expect(comment.isArchived)
    #expect(all.rows.isEmpty)
    #expect(db.comments.query(Query<Comment>.all.archived(.only)).rows.first === comment)
    try issue.unarchive()
    #expect(all.rows.count == 1)
  }

  @Test func draftsAndTransactions() throws {
    let (db, team, alice) = try seeded()
    let issue = try db.issues.create(.init(teamId: team.id, title: "A"))
    try issue.edit { $0.title = "Draft" }
    #expect(issue.title == "Draft")
    #expect(issue.isDirty)
    #expect(issue.draftFields == ["title"])
    issue.revert()
    #expect(issue.title == "A")
    #expect(!issue.isDirty)
    try issue.edit { $0.title = "Saved" }
    try issue.save()
    #expect(!issue.isDirty)
    #expect(db.replica.outbox().last?.operations == [.update(model: "issue", id: issue.id, data: ["title": "Saved"])])

    let before = db.pendingCount
    try db.transaction { tx in
      let other = try tx.create(Issue.self, .init(teamId: team.id, title: "B"))
      try tx.update(other) { $0.assigneeId = alice.id }
    }
    #expect(db.pendingCount == before + 1)
    #expect(alice.assignedIssues.rows.map(\.title) == ["B"])

    // restrict: a team with issues can't be deleted; the transaction is rolled back.
    #expect(throws: CoreError.self) {
      try db.transaction { tx in
        try tx.update(issue) { $0.title = "rolled back" }
        try tx.delete(team)
      }
    }
    #expect(issue.title == "Saved")
    #expect(db.pendingCount == before + 1)

    // setNull + undo group
    try db.undoGroup {
      try alice.delete()
    }
    #expect(alice.assignedIssues.rows.isEmpty)
    #expect(db.issues.query(.where(\.title == "B")).first?.assigneeId == nil)
    let result = try db.undo()
    #expect(result?.skipped == [])
    #expect(db.issues.query(.where(\.title == "B")).first?.assigneeId == alice.id)
  }
}

@MainActor
@Suite("Sync driver")
struct SyncTests {
  func open(_ server: FakeServer, storage: any ClientStorage = MemoryStorage()) async throws -> ClientDB {
    try await ClientDB.open(schema: .generated, storage: storage, sync: SyncOptions(transport: server, pollInterval: nil, pushDelay: .zero), environment: testEnvironment())
  }

  func eventually(_ condition: @MainActor () -> Bool) async {
    for _ in 0..<200 where !condition() { try? await Task.sleep(for: .milliseconds(5)) }
  }

  @Test func bootstrapPushConfirmReject() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.seed("issue", ["id": "i1", "teamId": "t1", "title": "Server", "hidden": false, "updatedAt": 1, "archivedAt": nil, "archivedBy": nil])
    let db = try await open(server)
    await eventually { db.syncStatus == .online }
    #expect(db.syncStatus == .online)
    #expect(db.replica.syncId == "2")
    #expect(db.issues["i1"]?.title == "Server")

    let issue = db.issues["i1"]!
    let mutation = try issue.update { $0.title = "Local" }
    try await mutation.confirmed()
    #expect(issue.title == "Local")
    #expect(!issue.hasPendingWrites)
    #expect(db.pendingCount == 0)
    #expect(await server.field("issue", "i1", 2) == "Local")

    await server.setReject { _ in "no" }
    let rejected = try issue.update { $0.title = "Nope" }
    #expect(issue.title == "Nope")
    await #expect(throws: TransactionRejection.self) { try await rejected.confirmed() }
    #expect(issue.title == "Local")
    #expect(!db.canRedo)
    await db.close()
  }

  @Test func remoteChangesArriveOnSync() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await open(server)
    await eventually { db.syncStatus == .online }
    let issues = db.issues.all
    #expect(issues.rows.isEmpty)
    await server.seed("issue", ["id": "i2", "teamId": "t1", "title": "Remote", "hidden": false, "updatedAt": 1, "archivedAt": nil, "archivedBy": nil])
    try await db.sync()
    #expect(issues.rows.map(\.title) == ["Remote"])
    await db.close()
  }

  @Test func partialModelsLoadOnDemand() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.seed("issue", ["id": "i1", "teamId": "t1", "title": "A", "hidden": false, "updatedAt": 1, "archivedAt": nil, "archivedBy": nil])
    await server.seed("comment", ["id": "c1", "issueId": "i1", "body": "hello"])
    let db = try await open(server)
    await eventually { db.syncStatus == .online }
    let comments = db.issues["i1"]!.comments
    #expect(comments.status == .partial)
    // Reading the rows fetches them; they fill in when they arrive.
    #expect(comments.rows.isEmpty)
    await eventually { comments.status == .complete }
    #expect(comments.rows.map(\.body) == ["hello"])
    #expect(await server.partialRequests == [["comment.issueId=i1"]])
    await db.close()
  }

  @Test func readsOfOneTurnAreOneRequestAndEachCoverageIsFetchedOnce() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    for i in 1...3 {
      await server.seed("issue", ["id": .string("i\(i)"), "teamId": "t1", "title": "A", "hidden": false, "updatedAt": .number(Double(i)), "archivedAt": nil, "archivedBy": nil])
      await server.seed("comment", ["id": .string("c\(i)"), "issueId": .string("i\(i)"), "body": "hello"])
    }
    let db = try await open(server)
    await eventually { db.syncStatus == .online }
    // Like a list whose rows each read a relation.
    let counts = db.issues.all.rows.map { $0.comments.count }
    #expect(counts == [0, 0, 0])
    #expect(db.issues["i1"]!.comments.isLoading, "a read in this turn already counts as loading")
    await eventually { db.issues.all.rows.allSatisfy { $0.comments.status == .complete } }
    #expect(db.issues.all.rows.map { $0.comments.count } == [1, 1, 1])
    #expect(await server.partialRequests == [["comment.issueId=i1", "comment.issueId=i2", "comment.issueId=i3"]])
    _ = db.issues["i1"]!.comments.first
    try await db.issues["i2"]!.comments.preload()
    #expect(await server.partialRequests.count == 1)
    await db.close()
  }

  @Test func preloadFetchesWithoutReadingAndReportsLoading() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.seed("issue", ["id": "i1", "teamId": "t1", "title": "A", "hidden": false, "updatedAt": 1, "archivedAt": nil, "archivedBy": nil])
    await server.seed("comment", ["id": "c1", "issueId": "i1", "body": "hello"])
    let db = try await open(server)
    await eventually { db.syncStatus == .online }
    let comments = db.issues["i1"]!.comments
    let task = Task { try await comments.preload() }
    await eventually { comments.isLoading }
    try await task.value
    #expect(!comments.isLoading)
    #expect(comments.count == 1)
    await db.close()
  }

  @Test func realtimeConnection() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await ClientDB.open(schema: .generated, sync: SyncOptions(transport: server, realtime: true, pollInterval: nil), environment: testEnvironment())
    await eventually { db.isLive }
    #expect(db.isLive)
    #expect(db.syncStatus == .online)

    // Server changes arrive without a pull.
    await server.seed("issue", ["id": "i1", "teamId": "t1", "title": "Pushed", "hidden": false, "updatedAt": 1, "archivedAt": nil, "archivedBy": nil])
    await eventually { db.issues["i1"] != nil }
    #expect(db.issues["i1"]?.title == "Pushed")

    // Local writes go up the socket and are confirmed in a packet.
    try await db.issues["i1"]!.update { $0.title = "Over the socket" }.confirmed()
    #expect(await server.field("issue", "i1", 2) == "Over the socket")
    #expect(await server.pulls.count == 1, "only the initial catch-up pull; writes used the socket")

    // A dropped connection reconnects (pull, then a new socket) and resends pending writes.
    await server.closeLive()
    await eventually { !db.isLive }
    await eventually { db.isLive }
    #expect(db.isLive)
    await db.close()
  }

  @Test func realtimeFallsBackToPolling() async throws {
    let server = FakeServer(schema: .generated)
    await server.setLiveEnabled(false)
    let db = try await ClientDB.open(schema: .generated, sync: SyncOptions(transport: server, realtime: true, pollInterval: nil), environment: testEnvironment())
    await eventually { db.syncStatus == .online }
    #expect(db.syncStatus == .online)
    #expect(!db.isLive)
    await db.close()
  }

  @Test func readyWaitsForDataAndKnowsTheViewer() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await open(server)
    #expect(db.viewerId == nil)
    try await db.ready(.critical)
    #expect(db.teams["t1"]?.name == "Core")
    try await db.ready()
    #expect(db.syncStatus == .online)
    #expect(db.viewer == SessionViewer(model: "user", id: "u-alice"))
    #expect(db.viewerId == "u-alice")
    // A database without sync is ready at once.
    try await ClientDB(schema: .generated).ready()
    await db.close()
  }

  @Test func readyThrowsWhenSyncStops() async throws {
    let server = FakeServer(schema: .generated)
    await server.setSchemaHash("other")
    let db = try await open(server)
    await #expect(throws: (any Error).self) { try await db.ready() }
  }

  @Test func schemaMismatchStopsSync() async throws {
    let server = FakeServer(schema: .generated)
    await server.setSchemaHash("other")
    let db = try await open(server)
    await eventually { if case .outdated = db.syncStatus { true } else { false } }
    guard case .outdated = db.syncStatus else {
      Testing.Issue.record("expected outdated, got \(db.syncStatus)")
      return
    }
  }
}
