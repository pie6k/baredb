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

    // The issue's comments are a lazy model that was never loaded, so the delete can't be undone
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

  @Test func chainedQueries() throws {
    let (db, team, _) = try seeded()
    for (index, title) in ["c", "a", "d", "b", "e"].enumerated() {
      try db.issues.create(.init(id: "i\(index)", teamId: team.id, title: title, updatedAt: Date(timeIntervalSince1970: Double(index))))
    }
    let query = db.issues.where(\.teamId == team.id, \.title >= "b").sorted(by: \.title).limit(3)
    #expect(query.rows.map(\.title) == ["b", "c", "d"])
    #expect(query.count == 4)
    try db.issues["i1"]!.update { $0.title = "z" }
    #expect(query.rows.map(\.title) == ["b", "c", "d"])
    #expect(query.count == 5)
    try db.issues["i0"]!.update { $0.title = "a" }
    #expect(query.rows.map(\.title) == ["b", "d", "e"])
    #expect(db.issues.sorted(by: \.updatedAt, .descending).rows.map(\.id) == ["i4", "i3", "i2", "i1", "i0"])
    #expect(db.live(Query<Issue>.where(\.teamId == team.id, \.title >= "b").sorted(by: \.title).limit(3)) === query, "interned by spec")
    #expect(db.issues.where(.oneOf(\.title, ["a", "z"])).count == 2)
    #expect(db.issues.where(\.assigneeId == nil).count == 5)
    #expect(db.issues.where(.contains(\.title, "Z", caseInsensitive: true)).rows.map(\.id) == ["i1"])
    #expect(db.issues.where(.contains(\.title, "Z")).isEmpty)
    #expect(db.issues.where(.startsWith(\.title, "b")).rows.map(\.id) == ["i3"])
    #expect(db.issues.where(.endsWith(\.title, "e")).rows.map(\.id) == ["i4"])
    #expect(team.issues.where(\.title < "c").sorted(by: \.title, .descending).rows.map(\.title) == ["b", "a"])
    #expect(db.issues.where(\.updatedAt > Date(timeIntervalSince1970: 2)).count == 2)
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
    #expect(db.comments.archived.rows.first === comment)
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
    try db.transaction { transaction in
      let other = try transaction.create(Issue.self, .init(teamId: team.id, title: "B"))
      try transaction.update(other) { $0.assigneeId = alice.id }
    }
    #expect(db.pendingCount == before + 1)
    #expect(alice.assignedIssues.rows.map(\.title) == ["B"])

    // restrict: a team with issues can't be deleted; the transaction is rolled back.
    #expect(throws: CoreError.self) {
      try db.transaction { transaction in
        try transaction.update(issue) { $0.title = "rolled back" }
        try transaction.delete(team)
      }
    }
    #expect(issue.title == "Saved")
    #expect(db.pendingCount == before + 1)

    // setNull + undo group
    try db.undoGroup {
      try alice.delete()
    }
    #expect(alice.assignedIssues.rows.isEmpty)
    #expect(db.issues.where(\.title == "B").first?.assigneeId == nil)
    let result = try db.undo()
    #expect(result?.skipped == [])
    #expect(db.issues.where(\.title == "B").first?.assigneeId == alice.id)
  }

  @Test func readOnlyDatabaseRefusesWritesButPreviews() throws {
    let db = ClientDB(schema: .generated, environment: testEnvironment(), readOnly: true)
    #expect(db.session.readOnly)
    #expect(db.isReadOnly)
    #expect(throws: CoreError.self) { try db.teams.create(.init(name: "Core")) }
    do {
      try db.teams.create(.init(name: "Core"))
    } catch let error as CoreError {
      #expect(error.code == .readOnly)
    }
    #expect(db.teams.count == 0)
    #expect(db.pendingCount == 0)

    let preview = try db.preview {
      try db.teams.create(.init(id: "t1", name: "Preview"))
    }
    #expect(preview != nil)
    #expect(db.teams["t1"]?.name == "Preview")
    #expect(db.pendingCount == 0, "previews are never sent")
    #expect(!db.canUndo)
    db.discardPreview(preview!)
    #expect(db.teams["t1"] == nil)
  }

  @Test func previewsJoinWritesAndAreDiscarded() throws {
    let (db, team, _) = try seeded()
    let issue = try db.issues.create(.init(teamId: team.id, title: "A"))
    let pending = db.pendingCount
    let preview = try db.preview {
      try issue.update { $0.title = "Previewed" }
      try db.transaction { transaction in try transaction.create(Issue.self, .init(id: "p1", teamId: team.id, title: "New")) }
    }
    #expect(issue.title == "Previewed")
    #expect(db.issues["p1"] != nil)
    #expect(db.pendingCount == pending)
    #expect(db.replica.outbox().count == pending)
    db.discardPreview(preview!)
    #expect(issue.title == "A")
    #expect(db.issues["p1"] == nil)
    #expect(try db.preview {} == nil, "a preview that wrote nothing")
  }

  @Test func undoIgnoresAPreviewOfTheSameField() throws {
    let (db, team, _) = try seeded()
    let issue = try db.issues.create(.init(teamId: team.id, title: "A"))
    try issue.update { $0.title = "Mine" }
    let preview = try db.preview { try issue.update { $0.title = "Previewed" } }
    let result = try db.undo()
    #expect(result?.skipped == [])
    db.discardPreview(preview!)
    #expect(issue.title == "A")
  }

  @Test func actionsWithoutSyncRunAndDropTheirPreview() async throws {
    let (db, team, _) = try seeded()
    let result = try await db.action(optimistic: { db in try db.issues.create(.init(id: "a1", teamId: team.id, title: "Optimistic")) }) {
      #expect(db.issues["a1"]?.title == "Optimistic")
      return 42
    }
    #expect(result == 42)
    #expect(db.issues["a1"] == nil)

    struct Failed: Error {}
    await #expect(throws: Failed.self) {
      try await db.action(optimistic: { db in try db.issues.create(.init(id: "a2", teamId: team.id, title: "Optimistic")) }) { () async throws -> Int in
        throw Failed()
      }
    }
    #expect(db.issues["a2"] == nil, "a failed action's preview is undone")
  }
}

@MainActor
@Suite("Sync driver")
struct SyncTests {
  func open(
    _ server: FakeServer, storage: any ClientStorage = MemoryStorage(), readOnly: Bool = false, load: LoadMode = .schema,
    environment: ClientEnvironment = testEnvironment()
  ) async throws -> ClientDB {
    try await ClientDB.open(
      schema: .generated, storage: storage, sync: SyncOptions(transport: server, pollInterval: nil, pushDelay: .zero), environment: environment,
      readOnly: readOnly, load: load)
  }

  func eventually(_ condition: @MainActor () -> Bool) async {
    for _ in 0..<400 where !condition() { try? await Task.sleep(for: .milliseconds(5)) }
  }

  func eventually(on server: FakeServer, _ condition: @escaping @Sendable (isolated FakeServer) -> Bool) async {
    for _ in 0..<400 {
      if await server.check(condition) { return }
      try? await Task.sleep(for: .milliseconds(5))
    }
  }

  func seedIssue(_ server: FakeServer, _ id: String, title: String = "A", updatedAt: Double = 1) async {
    await server.seed("issue", ["id": .string(id), "teamId": "t1", "title": .string(title), "hidden": false, "updatedAt": .number(updatedAt), "archivedAt": nil, "archivedBy": nil])
  }

  @Test func bootstrapPushConfirmReject() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await seedIssue(server, "i1", title: "Server")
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

  @Test func syncWaitsForAPullThatStartedAfterTheCall() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await open(server)
    try await db.ready()
    let issues = db.issues.all
    #expect(issues.rows.isEmpty)
    await seedIssue(server, "i2", title: "Remote")
    let before = await server.pulls.count
    async let first: Void = db.sync()
    async let second: Void = db.sync()
    _ = try await (first, second)
    #expect(issues.rows.map(\.title) == ["Remote"])
    #expect(await server.pulls.count - before <= 2, "concurrent calls share the pulls")
    await db.close()
  }

  @Test func lazyModelsLoadOnDemand() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await seedIssue(server, "i1")
    await server.seed("comment", ["id": "c1", "issueId": "i1", "body": "hello"])
    let db = try await open(server)
    try await db.ready()
    let comments = db.issues["i1"]!.comments
    #expect(comments.status == .partial)
    // Reading the rows fetches them; they fill in when they arrive.
    #expect(comments.rows.isEmpty)
    await eventually { comments.status == .complete }
    #expect(comments.rows.map(\.body) == ["hello"])
    #expect(await server.partialRequests == [["comment.issueId=i1"]])
    // Reading by another field loads the whole model.
    let byBody = db.comments.where(\.body == "hello")
    #expect(byBody.status == .partial)
    try await byBody.preload()
    #expect(await server.partialRequests.last == ["comment:*"])
    #expect(db.comments.all.status == .complete)
    await db.close()
  }

  @Test func readsOfOneTurnAreOneRequestAndEachLoadKeyIsFetchedOnce() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    for index in 1...3 {
      await seedIssue(server, "i\(index)", updatedAt: Double(index))
      await server.seed("comment", ["id": .string("c\(index)"), "issueId": .string("i\(index)"), "body": "hello"])
    }
    let db = try await open(server)
    try await db.ready()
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
    await seedIssue(server, "i1")
    await server.seed("comment", ["id": "c1", "issueId": "i1", "body": "hello"])
    let db = try await open(server)
    try await db.ready()
    let comments = db.issues["i1"]!.comments
    let task = Task { try await comments.preload() }
    await eventually { comments.isLoading }
    try await task.value
    #expect(!comments.isLoading)
    #expect(comments.count == 1)
    await db.close()
  }

  @Test func lazyDatabaseBootstrapsNoRowsAndLoadsWhatItReads() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.seed("team", ["id": "t2", "name": "Other"])
    await seedIssue(server, "i1")
    let db = try await open(server, load: .lazy)
    try await db.ready()
    #expect(await server.bootstraps.first?.load == .lazy)
    #expect(db.teams.count == 0)
    // A read by id loads that row; a read of the whole model loads every row. Reads of one turn share a request.
    #expect(db.teams["t1"] == nil)
    await eventually { db.teams["t1"] != nil }
    #expect(db.teams["t1"]?.name == "Core")
    #expect(db.teams["t2"] == nil)
    try await db.teams.all.preload()
    #expect(db.teams.all.rows.map(\.id) == ["t1", "t2"])
    #expect(await server.partialRequests == [["team.id=t1"], ["team.id=t2", "team:*"]])
    // Every model is lazy: issues aren't on the device until read.
    #expect(db.issues.all.status == .partial)
    await db.close()
  }

  @Test func loadAllHoldsEveryModelWhole() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await seedIssue(server, "i1")
    await server.seed("comment", ["id": "c1", "issueId": "i1", "body": "hi"])
    let db = try await open(server, load: .all)
    try await db.ready()
    #expect(await server.bootstraps.first?.load == .all)
    // Comments are lazy in the schema; with load: .all they arrive at startup and every read is complete.
    #expect(db.comments["c1"]?.body == "hi")
    #expect(db.comments.all.status == .complete)
    try await db.sync()
    #expect(await server.pulls.last?.hello.load == .all)
    await db.close()
  }

  @Test func aLoadTheSessionDoesNotAllowStopsSync() async throws {
    let server = FakeServer(schema: .generated)
    await server.setAllowedLoad(.lazy)
    let db = try await open(server, load: .all)
    await #expect(throws: SyncError.notAllowed(permission: .load, message: "this session may download at most load: lazy")) { try await db.ready() }
    let bootstraps = await server.bootstraps.count
    try? await Task.sleep(for: .milliseconds(100))
    #expect(await server.bootstraps.count == bootstraps, "a refused load isn't retried")
    await db.close()
    await #expect(throws: CoreError.self) { _ = try await ClientDB.open(schema: .generated, load: .all, eviction: .maxRows(10)) }
  }

  @Test func forceSyncAppliesTheServersRowsAndDropsMissingOnes() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await seedIssue(server, "i1", title: "Old")
    await seedIssue(server, "i2")
    let db = try await open(server)
    try await db.ready()
    #expect(db.issues["i1"]?.title == "Old")
    await server.writeBehindTheServersBack("issue", "i1", field: 2, "Fixed")
    await server.deleteBehindTheServersBack("issue", "i2")
    let issue = try #require(db.issues["i1"])
    let one = try await issue.forceSync()
    #expect(one.missing.isEmpty)
    #expect(issue.title == "Fixed")
    let many = try await db.issues.forceSync(["i1", "i2"])
    #expect(many.missing == ["i2"])
    #expect(db.issues["i2"] == nil)
    #expect(await server.forceSyncs.map(\.ids) == [["i1"], ["i1", "i2"]])

    await server.setAllowsForceSync(false)
    await #expect(throws: SyncError.notAllowed(permission: .forceSync, message: "this session may not force sync rows")) { try await issue.forceSync() }
    await db.close()
  }

  @Test func evictionDropsTheLoadsUsedLongestAgoThatNothingHolds() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    for index in 1...3 {
      await seedIssue(server, "i\(index)")
      await server.seed("comment", ["id": .string("c\(index)"), "issueId": .string("i\(index)"), "body": "hi"])
    }
    // Four eager rows plus two comments.
    let db = try await ClientDB.open(
      schema: .generated, sync: SyncOptions(transport: server, pollInterval: nil, pushDelay: .zero), environment: testEnvironment(),
      eviction: .maxRows(6))
    try await db.ready()
    func comments(of issue: String) -> LiveQuery<Comment> { db.comments.where(\.issueId == issue) }
    func onDevice(_ id: String) -> Bool { db.replica.get("comment", id) != nil }

    try await comments(of: "i1").preload()
    try await comments(of: "i2").preload()
    try await comments(of: "i3").preload()
    #expect(db.replica.rowCount == 6)
    #expect(!onDevice("c1") && onDevice("c2") && onDevice("c3"), "the load used longest ago goes whole")
    #expect(comments(of: "i1").status == .partial)
    #expect(db.teams["t1"] != nil, "eager rows stay")

    // A held live query keeps its load; reading it marks it used.
    var held: LiveQuery<Comment>? = comments(of: "i2")
    try await comments(of: "i1").preload()
    #expect(onDevice("c1") && onDevice("c2") && !onDevice("c3"))

    // A held entity keeps the load that brought its row.
    let comment = try #require(db.comments["c1"])
    held = nil
    try await comments(of: "i3").preload()
    #expect(onDevice("c1") && !onDevice("c2") && onDevice("c3"))
    #expect(comment.body == "hi")
    #expect(held == nil)

    // A held server query keeps its pages (here the only thing holding c2).
    var search: ServerQuery<Comment>? = db.comments.query(where: \.issueId == "i2", limit: 1)
    try await search?.preload()
    #expect(onDevice("c1") && onDevice("c2") && !onDevice("c3"))
    try await comments(of: "i3").preload()
    #expect(onDevice("c2") && onDevice("c3"))
    #expect(search?.status == .complete)
    search = nil
    // Reading the search marked its pages used after c3's load: that load goes first, then the pages.
    try await comments(of: "i4").preload()
    #expect(onDevice("c2") && !onDevice("c3"))
    try await comments(of: "i3").preload()
    #expect(!onDevice("c2") && onDevice("c3"))
    await db.close()
  }

  @Test func answersRequestedBeforeAClearAreDiscarded() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await open(server, load: .lazy)
    try await db.ready()
    let search = db.teams.query(limit: 5)
    await server.holdAnswers()
    _ = db.teams["t1"]
    _ = search.rows
    for _ in 0..<400 where await server.heldCount < 2 { try? await Task.sleep(for: .milliseconds(5)) }
    #expect(await server.heldCount == 2)
    await db.clear()
    await server.releaseAnswers(first: 2)
    try? await Task.sleep(for: .milliseconds(50))
    #expect(db.replica.get("team", "t1") == nil)
    #expect(search.status != .complete)
    await server.releaseAnswers()
    try await search.preload()
    #expect(search.rows.map(\.id) == ["t1"])
    await db.close()
  }

  @Test func heldLazyReadsRevalidateWhenTheTokensChange() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await open(server, load: .lazy)
    try await db.ready()
    let teams = db.teams.all
    try await teams.preload()
    let search = db.teams.query(limit: 5)
    try await search.preload()
    #expect(teams.status == .complete && search.status == .complete)
    let requests = await server.partialRequests.count

    // A new token makes another team readable; nobody reads `rows` again.
    await server.grant("team.member|t2")
    await server.seed("team", ["id": "t2", "name": "Shared"])
    try await db.sync()
    await eventually { teams.status == .complete && db.replica.get("team", "t2") != nil }
    #expect(await server.partialRequests.count == requests)
    #expect(await server.revalidations.contains { $0.items.contains(.key(.model("team"))) })
    await eventually(on: server) { $0.queries.count == 2 }
    #expect(await server.queries.count == 2)
    #expect(teams.rows.map(\.id) == ["t1", "t2"])
    #expect(search.rows.map(\.id) == ["t1", "t2"])

    // A load answered before the tokens changed is asked again.
    await server.holdAnswers()
    let comments = db.comments.all
    #expect(comments.rows.isEmpty)
    await eventually(on: server) { $0.heldCount == 1 }
    await server.grant("team.member|t3")
    try await db.sync()
    await server.releaseAnswers()
    await eventually { comments.status == .complete }
    await eventually(on: server) { $0.partialRequests.filter { $0 == ["comment:*"] }.count == 2 }
    #expect(await server.partialRequests.filter { $0 == ["comment:*"] }.count == 2)
    await db.close()
  }

  @Test func invalidatedModelsReload() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.seed("team", ["id": "t2", "name": "Gone"])
    let db = try await open(server)
    try await db.ready()
    #expect(db.teams.count == 2)
    await server.forget("team", "t2")
    await server.invalidate("team")
    try await db.sync()
    await eventually { db.teams["t2"] == nil }
    #expect(db.teams.all.rows.map(\.id) == ["t1"])
    #expect(await server.revalidations.map(\.items) == [[.key(.model("team"))]])
    #expect(await server.partialRequests.isEmpty)
    await db.close()
  }

  @Test func aPrunedLogRevalidatesEverythingHeldAndResumes() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.seed("team", ["id": "t2", "name": "Gone"])
    let db = try await open(server)
    try await db.ready()
    await server.forget("team", "t2")
    await server.pruneLog()
    try await db.sync()
    await eventually { db.teams["t2"] == nil }
    #expect(db.teams.all.rows.map(\.id) == ["t1"])
    #expect(await server.revalidations.count == 1)
    #expect(await server.bootstraps.count == 1, "nothing is downloaded afresh")
    await server.seed("team", ["id": "t3", "name": "New"])
    try await db.sync()
    #expect(db.teams["t3"]?.name == "New")
    await db.close()
  }

  @Test func resetReplacesServerStateAndKeepsPendingWrites() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.seed("team", ["id": "t2", "name": "Restored away"])
    let db = try await open(server)
    try await db.ready()
    await server.forget("team", "t2")
    await server.restoreFromBackup()
    try db.teams["t1"]!.update { $0.name = "Renamed" }
    try await db.sync()
    #expect(db.teams["t2"] == nil, "rows the fresh bootstrap doesn't deliver are dropped")
    #expect(db.teams["t1"]?.name == "Renamed")
    await eventually { db.pendingCount == 0 }
    #expect(await server.field("team", "t1", 1) == "Renamed")
    #expect(await server.bootstraps.count == 2)
    await db.close()
  }

  /// Framecast: Olga renames a team on a train; the server applies it but the answer is lost. Max renames it after
  /// her. By the time Olga is back the server pruned its log and the ids of applied transactions.
  @Test func aResendTheServerMayHaveAppliedIsStaleNeverAppliedTwice() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let storage = MemoryStorage()
    let olga = try await open(server, storage: storage)
    try await olga.ready()
    let max = try await open(server, environment: ClientEnvironment(now: { 1_000_000 }, newId: { UUID().uuidString }))
    try await max.ready()

    await server.setLosesAnswers(true)
    let rename = try olga.teams["t1"]!.update { $0.name = "Olga's name" }
    await eventually(on: server) { $0.field("team", "t1", 1) == "Olga's name" }
    #expect(rename.isPending)
    let stored = await storage.load()?.snapshot.outbox.first { $0.clientTransactionId == rename.transactionId }
    #expect(stored?.baseSyncId != nil, "stored with its baseSyncId before it was sent")
    await server.setLosesAnswers(false)

    try await max.teams["t1"]!.update { $0.name = "Max's name" }.confirmed()
    await server.restoreFromBackup()
    await server.pruneTransactions()

    try await olga.sync()
    do {
      try await rename.confirmed()
      Testing.Issue.record("the resend was confirmed")
    } catch let rejection as TransactionRejection {
      #expect(rejection.code == "Stale")
    }
    #expect(await server.field("team", "t1", 1) == "Max's name", "Olga's rename is not applied a second time over Max's")
    #expect(olga.teams["t1"]?.name == "Max's name")
    #expect(olga.pendingCount == 0)
    await olga.close()
    await max.close()
  }

  /// A write first sent in a pull the server answers `reset` was not applied: it is sent again from the fresh position.
  @Test func aWriteFirstSentInAResetPullIsApplied() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let olga = try await open(server)
    try await olga.ready()
    let max = try await open(server, environment: ClientEnvironment(now: { 1_000_000 }, newId: { UUID().uuidString }))
    try await max.ready()
    try await max.teams["t1"]!.update { $0.name = "Max's name" }.confirmed()
    await server.restoreFromBackup()
    await server.pruneTransactions()

    let rename = try olga.teams["t1"]!.update { $0.name = "Olga's name" }
    try await olga.sync()
    try await rename.confirmed()
    #expect(await server.field("team", "t1", 1) == "Olga's name")
    #expect(await server.bootstraps.count > 2, "Olga loaded afresh")
    await olga.close()
    await max.close()
  }

  @Test func realtimeConnection() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await ClientDB.open(schema: .generated, sync: SyncOptions(transport: server, realtime: true, pollInterval: nil), environment: testEnvironment())
    await eventually { db.isLive }
    #expect(db.isLive)
    #expect(db.syncStatus == .online)

    // Server changes arrive without a pull.
    await seedIssue(server, "i1", title: "Pushed")
    await eventually { db.issues["i1"] != nil }
    #expect(db.issues["i1"]?.title == "Pushed")

    // Local writes go up the socket and are confirmed in a packet.
    try await db.issues["i1"]!.update { $0.title = "Over the socket" }.confirmed()
    #expect(await server.field("issue", "i1", 2) == "Over the socket")
    #expect(await server.pulls.count == 1, "only the initial catch-up pull; writes used the socket")

    // `sync()` is a barrier on the socket, not a pull.
    try await db.sync()
    #expect(await server.barriers.count == 1)
    #expect(await server.pulls.count == 1)

    // A dropped connection reconnects (pull, then a new socket) and resends pending writes.
    await server.closeLive()
    await eventually { !db.isLive }
    await eventually { db.isLive }
    #expect(db.isLive)
    await db.close()
  }

  @Test func answersReadUnderAnotherSessionReconnectTheSocket() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await seedIssue(server, "i1")
    await server.seed("comment", ["id": "c1", "issueId": "i1", "body": "hello"])
    let db = try await ClientDB.open(schema: .generated, sync: SyncOptions(transport: server, realtime: true, pollInterval: nil), environment: testEnvironment())
    await eventually { db.isLive }
    #expect(await server.connects == 1)
    // The requests' session lost the staff claim (credentials switched); the socket's still has it.
    await server.setTokens(["public|*", "authenticated|*", "user|u-alice"])
    let comments = db.issues["i1"]!.comments
    _ = comments.rows
    await eventually(on: server) { $0.connects == 2 }
    #expect(await server.connects == 2)
    await eventually { db.isLive }
    #expect(!db.replica.tokens.contains("claim:staff|*"))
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

  @Test func readyWaitsForDataAndKnowsTheSession() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.seed("user", ["id": "u-alice", "name": "Alice"])
    let db = try await open(server)
    #expect(db.session.viewerId == nil)
    try await db.ready()
    #expect(db.teams["t1"]?.name == "Core")
    #expect(db.session.viewer == SessionViewer(model: "user", id: "u-alice"))
    #expect(db.session.viewerId == "u-alice")
    #expect(db.session.claims == ["staff": .granted, "currentTeam": .value("t1")])
    #expect(db.session.claim(Claim("staff")))
    #expect(!db.session.claim(Claim("admin")))
    #expect(db.session.claim(Claim("currentTeam").uuid()) == "t1")
    #expect(db.session.claim(Claim("region").string()) == nil)
    #expect(!db.session.readOnly)
    #expect(db.viewer(User.self)?.name == "Alice")
    #expect(db.viewer(Team.self) == nil)
    // A database without sync is ready at once.
    try await ClientDB(schema: .generated).ready()
    await db.close()
  }

  @Test func readOnlySessionRefusesWrites() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.setSession(SessionState(viewer: SessionViewer(model: "user", id: "u-alice"), readOnly: true))
    let db = try await open(server)
    try await db.ready()
    #expect(db.session.readOnly)
    #expect(throws: CoreError.self) { try db.teams["t1"]!.update { $0.name = "Nope" } }
    #expect(throws: CoreError.self) { try db.teams["t1"]!.edit { $0.name = "Nope" } }
    #expect(db.teams["t1"]?.name == "Core")
    #expect(db.pendingCount == 0)
    await db.close()
  }

  @Test func readOnlySessionArrivingLiveRefusesWrites() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await ClientDB.open(schema: .generated, sync: SyncOptions(transport: server, realtime: true, pollInterval: nil), environment: testEnvironment())
    await eventually { db.isLive }
    await server.setSession(SessionState(viewer: SessionViewer(model: "user", id: "u-alice"), claims: [:], readOnly: true))
    await server.sendSession()
    await eventually { db.session.readOnly }
    #expect(db.session.claims == [:])
    #expect(throws: CoreError.self) { try db.teams["t1"]!.update { $0.name = "Nope" } }
    await db.close()
  }

  @Test func anotherViewerClearsLocalData() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let storage = MemoryStorage()
    let first = try await open(server, storage: storage)
    try await first.ready()
    await first.flushStorage()
    await first.close()
    #expect(await storage.load()?.session?.viewer?.id == "u-alice")

    await server.setSession(SessionState(viewer: SessionViewer(model: "user", id: "u-bob")))
    await server.setReject { _ in "never sent" }
    let second = try await ClientDB.open(schema: .generated, storage: storage, environment: testEnvironment())
    #expect(second.teams["t1"] != nil, "offline, the stored rows show")
    try second.teams.create(.init(id: "t-local", name: "Alice's pending write"))
    await second.close()

    let online = try await open(server, storage: storage)
    await eventually { online.session.viewerId == "u-bob" && online.syncStatus == .online }
    #expect(online.session.viewerId == "u-bob")
    #expect(online.teams["t-local"] == nil, "the other viewer's pending writes are dropped")
    #expect(online.teams["t1"] != nil, "and the new viewer's rows loaded")
    #expect(await server.bootstraps.count == 2)
    #expect(await server.field("team", "t-local", 0) == nil)
    await online.close()
  }

  @Test func answersAfterCloseAreDropped() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await server.holdPulls()
    let storage = MemoryStorage()
    let first = try await open(server, storage: storage)
    try await first.ready()
    await eventually(on: server) { $0.heldPullCount == 1 }
    await first.close()

    // The pull sent before close is answered for another viewer: the closed database must not act on it.
    await server.setSession(SessionState(viewer: SessionViewer(model: "user", id: "u-bob")))
    await server.releasePulls()
    try await Task.sleep(for: .milliseconds(50))
    await first.flushStorage()
    #expect(await server.bootstraps.count == 1)
    #expect(first.teams["t1"] != nil)
    #expect(first.syncStatus == .closed)
    let stored = await storage.load()
    #expect(stored?.session?.viewer?.id == "u-alice")
    #expect(stored?.snapshot.rows["team"]?.isEmpty == false)
  }

  @Test func clearForgetsLocalDataAndStartsOver() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let storage = MemoryStorage()
    let db = try await open(server, storage: storage)
    try await db.ready()
    await db.close()
    let offline = try await ClientDB.open(schema: .generated, storage: storage, sync: nil, environment: testEnvironment())
    try offline.teams.create(.init(name: "Pending"))
    await offline.clear()
    #expect(offline.teams.count == 0)
    #expect(offline.pendingCount == 0)
    #expect(offline.session.viewerId == nil)
    let stored = await storage.load()
    #expect(stored?.snapshot.rows.isEmpty == true)
    #expect(stored?.snapshot.outbox.isEmpty == true)
    #expect(stored?.clientId == offline.clientId)
  }

  @Test func serverQueriesTakeAlternatives() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await seedIssue(server, "i1")
    for (index, body) in ["apple", "banana", "avocado", "cherry"].enumerated() {
      await server.seed("comment", ["id": .string("c\(index)"), "issueId": "i1", "body": .string(body)])
    }
    let db = try await open(server)
    try await db.ready()
    let query = db.comments.query(where: .or([.startsWith(\.body, "ban")], [.contains(\.body, "RR", caseInsensitive: true)]), sortedBy: \.body, limit: 5)
    await eventually { query.status == .complete }
    #expect(query.rows.map(\.body) == ["banana", "cherry"])
    let request = try #require(await server.queries.last)
    #expect(request.json["where"] == [["or": [[["field": "body", "op": "startsWith", "value": "ban"]], [["field": "body", "op": "contains", "value": "RR", "mode": "insensitive"]]]]])
    // A read by id loads that row, not the whole (lazy) model.
    let byId = db.comments.where(\.id == "c2")
    await eventually { byId.rows.map(\.body) == ["avocado"] }
    let partials = await server.partialRequests
    #expect(partials.last == ["comment.id=c2"], "\(partials)")
    #expect(db.comments.where(.or([\.body == "banana"], [\.body == "cherry"])).rows.count == 2)
    await db.close()
  }

  @Test func serverQueriesPageThroughTheServer() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    await seedIssue(server, "i1")
    for (index, body) in ["apple", "banana", "avocado", "apricot"].enumerated() {
      await server.seed("comment", ["id": .string("c\(index)"), "issueId": "i1", "body": .string(body)])
    }
    let db = try await open(server)
    try await db.ready()
    try await db.sync()
    let query = db.comments.query(where: .startsWith(\.body, "a"), sortedBy: \.body, limit: 2)
    #expect(db.comments.query(where: .startsWith(\.body, "a"), sortedBy: \.body, limit: 2) === query, "interned by request")
    #expect(query.status == .loading, "the first read asks the server")
    await eventually { query.status == .complete }
    #expect(query.rows.map(\.body) == ["apple", "apricot"])
    #expect(query.hasMore)
    try await query.loadMore()
    #expect(query.rows.map(\.body) == ["apple", "apricot", "avocado"])
    #expect(!query.hasMore)
    // A page whose answer arrives after a full revalidation or a token change it predates is asked again, so the
    // first page may have been asked twice; the second page follows from the first page's cursor.
    let requests = await server.queries
    #expect(requests.count == 2 || (requests.count == 3 && requests[1].after == nil), "\(requests)")
    #expect(requests[0].clauses == [.condition(QueryCondition(field: "body", op: .startsWith, value: "a"))])
    #expect(requests[0].order == QueryOrder(field: "body"))
    #expect(requests.last?.after == QueryCursor(value: "apricot", id: "c3"))

    // Local writes that match show up live.
    try db.comments.create(.init(id: "c9", issueId: "i1", body: "aardvark"))
    #expect(query.rows.first?.body == "aardvark")

    // The session's groups changed: the answer may be stale, so it reads as partial and asks again.
    let asked = await server.queries.count
    await server.holdAnswers()
    await server.grant("g2")
    try await db.sync()
    #expect(query.status == .partial)
    await server.releaseAnswers()
    await eventually { query.status == .complete }
    #expect(await server.queries.count == asked + 2, "both loaded pages are asked again")
    try await query.refresh()
    #expect(await server.queries.count == asked + 4)
    await db.close()
  }

  @Test func actionsWaitForASyncAndReplaceTheirPreview() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await open(server, readOnly: true)
    try await db.ready()
    let name = try await db.action(optimistic: { db in try db.teams["t1"]!.update { $0.name = "Renaming…" } }) {
      #expect(db.teams["t1"]?.name == "Renaming…")
      // The app's own endpoint writes on the server.
      await server.seed("team", ["id": "t1", "name": "Renamed on the server"])
      return "done"
    }
    #expect(name == "done")
    #expect(db.teams["t1"]?.name == "Renamed on the server")
    #expect(db.pendingCount == 0)
    await db.close()
  }

  @Test func actionsDropTheirPreviewWhenSyncStops() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await open(server)
    try await db.ready()
    try await db.action(optimistic: { db in try db.teams["t1"]!.update { $0.name = "Renaming…" } }) {
      await server.setPullFailure(SyncError.unauthorized)
    }
    await eventually { db.teams["t1"]?.name == "Core" }
    #expect(db.teams["t1"]?.name == "Core", "no later sync would remove the preview")
    #expect(db.syncStatus == .offline("Unauthorized"))
    await db.close()
  }

  @Test func readyThrowsWhenSyncStops() async throws {
    let server = FakeServer(schema: .generated)
    await server.setCompatibility(.reloadRequired)
    let db = try await open(server)
    await #expect(throws: (any Error).self) { try await db.ready() }
  }

  @Test func schemaMismatchStopsSync() async throws {
    let server = FakeServer(schema: .generated)
    await server.setCompatibility(.reloadRequired)
    let db = try await open(server)
    await eventually { if case .outdated = db.syncStatus { true } else { false } }
    guard case .outdated = db.syncStatus else {
      Testing.Issue.record("expected outdated, got \(db.syncStatus)")
      return
    }
  }

  @Test func messagesOfAnotherProtocolVersionStopSyncAsOutdated() async throws {
    let server = FakeServer(schema: .generated)
    let db = try await open(server)
    try await db.ready()
    await server.setPullFailure(ProtocolError("Unknown stream message {\"type\":\"bogus\"}", mismatch: true))
    await #expect(throws: (any Error).self) { try await db.sync() }
    await eventually { if case .outdated = db.syncStatus { true } else { false } }
    guard case .outdated = db.syncStatus else {
      Testing.Issue.record("expected outdated, got \(db.syncStatus)")
      return
    }
  }

  @Test func actionsOfUnknownTypesAreDroppedAndEverythingHeldRevalidated() async throws {
    let server = FakeServer(schema: .generated)
    await server.seed("team", ["id": "t1", "name": "Core"])
    let db = try await open(server)
    try await db.ready()
    let revalidations = await server.revalidations.count
    await server.setExtraPullLines([.actions([], droppedUnknownActions: true)])
    try await db.sync()
    await eventually(on: server) { $0.revalidations.count > revalidations }
    #expect(await server.revalidations.count > revalidations)
    #expect(db.teams["t1"]?.name == "Core")
    await db.close()
  }

  @Test func loadsAndForceSyncsAreSplitByTheServersLimits() async throws {
    let server = FakeServer(schema: .generated)
    await server.setLimits(Limits(loads: 2, forceSyncIds: 1, bodyBytes: 1024))
    await server.seed("team", ["id": "t1", "name": "Core"])
    for index in 1...3 {
      await seedIssue(server, "i\(index)", updatedAt: Double(index))
      await server.seed("comment", ["id": .string("c\(index)"), "issueId": .string("i\(index)"), "body": "hello"])
    }
    let db = try await open(server)
    try await db.ready()
    _ = db.issues.all.rows.map { $0.comments.count }
    await eventually { db.issues.all.rows.allSatisfy { $0.comments.status == .complete } }
    #expect(db.issues.all.rows.map { $0.comments.count } == [1, 1, 1])
    #expect(await server.partialRequests.sorted { $0.count > $1.count } == [["comment.issueId=i1", "comment.issueId=i2"], ["comment.issueId=i3"]])
    let outcome = try await db.issues.forceSync(["i1", "i2", "missing"])
    #expect(outcome.missing == ["missing"])
    #expect(await server.forceSyncs.map(\.ids).sorted { $0[0] < $1[0] } == [["i1"], ["i2"], ["missing"]])
    await db.close()
  }

  @Test func newerServerWithUnchangedModelsKeepsSyncing() async throws {
    let server = FakeServer(schema: .generated)
    await server.setCompatibility(.updateAvailable)
    let db = try await open(server)
    try await db.ready()
    #expect(db.version == .updateAvailable)
    _ = try db.teams.create(.init(name: "Still writable"))
    await db.close()
  }

  @Test func changedModelRequiresReloadAndRefusesWrites() async throws {
    let server = FakeServer(schema: .generated)
    await server.setCompatibility(.reloadRequired)
    let calls = ReloadCalls()
    let db = try await ClientDB.open(
      schema: .generated, storage: MemoryStorage(),
      sync: SyncOptions(transport: server, pollInterval: nil, pushDelay: .zero, onReloadRequired: { calls.count += 1 }),
      environment: testEnvironment())
    await #expect(throws: (any Error).self) { try await db.ready() }
    #expect(db.version == .reloadRequired)
    #expect(calls.count == 1)
    #expect(throws: SyncError.self) { try db.teams.create(.init(name: "Refused")) }
    await db.close()
  }
}

@MainActor
final class ReloadCalls {
  var count = 0
}
