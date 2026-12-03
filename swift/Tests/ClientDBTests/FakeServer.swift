import ClientDB
import ClientDBCore
import Foundation

/// A tiny in-process sync server for driver tests: applies operations naively (no permissions, no cascades),
/// keeps a log, and answers bootstrap / pull / partial / query / live like the real one.
actor FakeServer: SyncTransport {
  let schema: Schema
  var rows: [String: OrderedDictionary<String, (row: [JSONValue], revision: Int)>] = [:]
  var log: [(syncId: Int, action: SyncAction)] = []
  var syncId = 0
  /// Pulls from a position before this answer `reset` (the log was pruned).
  var prunedBefore = 0
  /// Applied transaction ids, each with the sync id it was applied at.
  var applied: [String: Int] = [:]
  /// Transactions first sent from a position before this may have been applied and forgotten: refused `Stale`.
  var transactionsHorizon = 0
  /// Pulls apply what they carry, then fail before the client sees the answer.
  var losesAnswers = false
  var groups = ["g1"]
  var reject: @Sendable (WireTransaction) -> String? = { _ in nil }
  var pulls: [PullRequest] = []
  var bootstraps: [(models: [String]?, load: LoadMode)] = []
  /// The most the fake session lets its client load (`session()`'s `load` on a real server).
  var allowedLoad: LoadMode = .all
  func setAllowedLoad(_ load: LoadMode) { allowedLoad = load }
  func setAllowsForceSync(_ allows: Bool) { allowsForceSync = allows }
  /// A backend changes a row without the server noticing: no log entry, so clients keep the old row.
  func writeBehindTheServersBack(_ model: String, _ id: String, field: Int, _ value: JSONValue) { rows[model]?[id]?.row[field] = value }
  func deleteBehindTheServersBack(_ model: String, _ id: String) { rows[model]?[id] = nil }
  /// Whether the fake session may force sync, and the requests it answered.
  var allowsForceSync = true
  var forceSyncs: [ForceSyncRequest] = []
  /// One entry per partial request: the coverage keys it asked for.
  var partialRequests: [[String]] = []
  var queries: [QueryRequest] = []
  var schemaHash: String
  var session = SessionState(viewer: SessionViewer(model: "user", id: "u-alice"), claims: ["staff"])

  init(schema: Schema) {
    self.schema = schema
    schemaHash = schema.hash
  }

  func field(_ model: String, _ id: String, _ index: Int) -> JSONValue? { rows[model]?[id]?.row[index] }
  func check(_ condition: @Sendable (isolated FakeServer) -> Bool) -> Bool { condition(self) }

  func setReject(_ reject: @escaping @Sendable (WireTransaction) -> String?) { self.reject = reject }
  func setSchemaHash(_ hash: String) { schemaHash = hash }
  func setSession(_ session: SessionState) { self.session = session }
  /// Commits past the client's position and prunes the log up to there.
  func pruneLog() {
    syncId += 1
    prunedBefore = syncId
  }

  /// Forgets the ids of every transaction applied so far.
  func pruneTransactions() {
    transactionsHorizon = max(transactionsHorizon, (applied.values.max() ?? -1) + 1)
    applied = [:]
  }

  func setLosesAnswers(_ loses: Bool) { losesAnswers = loses }

  func invalidate(_ model: String) {
    syncId += 1
    log.append((syncId, .invalidate(model: model)))
    broadcast()
  }

  func seed(_ model: String, _ data: [String: JSONValue]) {
    let meta = schema[model]!
    write(model, meta.fieldNames.map { data[$0] ?? .null })
    broadcast()
  }

  func remove(_ model: String, _ id: String) {
    guard let existing = rows[model]?[id] else { return }
    rows[model]?[id] = nil
    syncId += 1
    log.append((syncId, .delete(model: model, id: id, revision: existing.revision + 1, moved: false)))
  }

  /// Removes a row without logging it (a restore from a backup the client's position doesn't know about).
  func forget(_ model: String, _ id: String) { rows[model]?[id] = nil }

  func grant(_ group: String) {
    groups.append(group)
    syncId += 1
    log.append((syncId, .groups(add: [group], remove: [])))
    broadcast()
  }

  private func write(_ model: String, _ row: [JSONValue]) {
    let id = row[0].stringValue!
    let revision = (rows[model]?[id]?.revision ?? 0) + 1
    rows[model, default: OrderedDictionary()][id] = (row, revision)
    syncId += 1
    log.append((syncId, .upsert(model: model, id: id, revision: revision, row: row, groups: groups, fieldGroups: nil)))
  }

  private func apply(_ transaction: WireTransaction) -> TransactionRejection? {
    if session.readOnly {
      return TransactionRejection(clientTransactionId: transaction.clientTransactionId, code: "ReadOnly", message: "this session is read-only")
    }
    if let message = reject(transaction) {
      return TransactionRejection(clientTransactionId: transaction.clientTransactionId, code: "Forbidden", message: message)
    }
    for operation in transaction.operations {
      switch operation {
      case .create(let model, let id, let data):
        let meta = schema[model]!
        write(model, meta.fieldNames.map { $0 == "id" ? .string(id) : data[$0] ?? .null })
      case .update(let model, let id, let data):
        guard var row = rows[model]?[id]?.row else { continue }
        let meta = schema[model]!
        for (field, value) in data { row[meta.fieldIndex[field]!] = value }
        write(model, row)
      case .delete(let model, let id):
        remove(model, id)
      case .archive(let model, let id, let archivedAt, let archivedBy):
        guard var row = rows[model]?[id]?.row else { continue }
        let meta = schema[model]!
        row[meta.fieldIndex["archivedAt"]!] = .number(archivedAt)
        row[meta.fieldIndex["archivedBy"]!] = archivedBy.map(JSONValue.string) ?? .null
        write(model, row)
      case .unarchive(let model, let id):
        guard var row = rows[model]?[id]?.row else { continue }
        let meta = schema[model]!
        row[meta.fieldIndex["archivedAt"]!] = .null
        row[meta.fieldIndex["archivedBy"]!] = .null
        write(model, row)
      case .restore(let list):
        for restored in list { write(restored.model, schema[restored.model]!.fieldNames.map { restored.data[$0] ?? .null }) }
      }
    }
    return nil
  }

  private func stream(_ messages: [StreamMessage]) -> AsyncThrowingStream<StreamMessage, Error> {
    AsyncThrowingStream { continuation in
      for message in messages { continuation.yield(message) }
      continuation.finish()
    }
  }

  private var meta: StreamMessage {
    .meta(protocol: protocolVersion, syncId: String(syncId), groups: groups, schemaHash: schemaHash, session: session)
  }

  nonisolated func bootstrap(models: [String]?, load: LoadMode) async throws -> AsyncThrowingStream<StreamMessage, Error> {
    try await bootstrapMessages(models, load: load)
  }

  private func bootstrapMessages(_ models: [String]?, load: LoadMode) throws -> AsyncThrowingStream<StreamMessage, Error> {
    bootstraps.append((models, load))
    guard allowedLoad.allows(load) else { throw SyncError.notAllowed(permission: .load, message: "this session may download at most load: \(allowedLoad.rawValue)") }
    var out: [StreamMessage] = [meta]
    let whole = schema.models.filter { load == .all || (load == .schema && $0.load == .eager) }
    for model in whole where models?.contains(model.name) ?? true {
      let list = (rows[model.name] ?? OrderedDictionary()).values.map { $0.row + [.number(Double($0.revision)), .array(groups.map(JSONValue.string))] }
      if !list.isEmpty { out.append(.rows(model: model.name, rows: list)) }
      out.append(.done(model: model.name))
    }
    out.append(.end(syncId: String(syncId), confirmed: [], rejected: []))
    return stream(out)
  }

  /// Pulls fail with this (e.g. `.unauthorized`: the server refuses the session).
  var pullFailure: SyncError?
  func setPullFailure(_ failure: SyncError?) { pullFailure = failure }

  /// Pulls wait here while held.
  private var heldPulls: [CheckedContinuation<Void, Never>]?
  var heldPullCount: Int { heldPulls?.count ?? 0 }
  func holdPulls() { heldPulls = [] }
  func releasePulls() {
    let waiting = heldPulls ?? []
    heldPulls = nil
    for pull in waiting { pull.resume() }
  }
  private func waitWhilePullsHeld() async {
    guard heldPulls != nil else { return }
    await withCheckedContinuation { heldPulls?.append($0) }
  }

  nonisolated func pull(_ request: PullRequest) async throws -> AsyncThrowingStream<StreamMessage, Error> {
    await waitWhilePullsHeld()
    if let failure = await pullFailure { throw failure }
    let allowed = await allowedLoad
    guard allowed.allows(request.hello.load) else { throw SyncError.notAllowed(permission: .load, message: "this session may download at most load: \(allowed.rawValue)") }
    let messages = await pullMessages(request)
    if await losesAnswers { throw URLError(.networkConnectionLost) }
    return messages
  }

  private func settle(_ transactions: [WireTransaction]) -> (confirmed: [String], rejected: [TransactionRejection]) {
    var confirmed: [String] = []
    var rejected: [TransactionRejection] = []
    for transaction in transactions {
      if applied[transaction.clientTransactionId] != nil {
        confirmed.append(transaction.clientTransactionId)
        continue
      }
      if transactionsHorizon > 0, (transaction.base.flatMap { Int($0) } ?? 0) < transactionsHorizon {
        rejected.append(TransactionRejection(clientTransactionId: transaction.clientTransactionId, code: "Stale", message: "may have been applied already"))
        continue
      }
      applied[transaction.clientTransactionId] = syncId
      if let rejection = apply(transaction) { rejected.append(rejection) } else { confirmed.append(transaction.clientTransactionId) }
    }
    return (confirmed, rejected)
  }

  private func pullMessages(_ request: PullRequest) -> AsyncThrowingStream<StreamMessage, Error> {
    pulls.append(request)
    let since = Int(request.hello.since ?? "0") ?? 0
    if since < prunedBefore { return stream([meta, .reset(reason: "pruned")]) }
    let (confirmed, rejected) = settle(request.transactions)
    let actions = log.filter { $0.syncId > since }.map(\.action)
    return stream([meta, .actions(actions, covered: []), .end(syncId: String(syncId), confirmed: confirmed, rejected: rejected)])
  }

  nonisolated func push(clientId: String, transactions: [WireTransaction]) async throws -> [PushResult] { [] }

  /// Partial and query requests wait here while answers are held.
  private var heldRequests: [CheckedContinuation<Void, Never>]?
  var heldCount: Int { heldRequests?.count ?? 0 }
  func holdAnswers() { heldRequests = [] }
  func releaseAnswers() {
    let waiting = heldRequests ?? []
    heldRequests = nil
    for request in waiting { request.resume() }
  }
  /// Answers the `count` oldest held requests and keeps holding the rest.
  func releaseAnswers(first count: Int) {
    let waiting = heldRequests ?? []
    heldRequests = Array(waiting.dropFirst(count))
    for request in waiting.prefix(count) { request.resume() }
  }
  private func waitWhileHeld() async {
    guard heldRequests != nil else { return }
    await withCheckedContinuation { heldRequests?.append($0) }
  }

  nonisolated func partial(_ loads: [LoadKey]) async throws -> LoadResult {
    await waitWhileHeld()
    return await partialResult(loads)
  }

  private func upserts(_ model: String, where matches: ([JSONValue]) -> Bool) -> [SyncAction] {
    (rows[model] ?? OrderedDictionary()).values.filter { matches($0.row) }.map {
      .upsert(model: model, id: $0.row[0].stringValue!, revision: $0.revision, row: $0.row, groups: groups, fieldGroups: nil)
    }
  }

  private func partialResult(_ loads: [LoadKey]) -> LoadResult {
    partialRequests.append(loads.map(\.coverageKey))
    let actions = loads.flatMap { load -> [SyncAction] in
      let meta = schema[load.model]!
      return upserts(load.model) { load.field == nil || $0[meta.fieldIndex[load.field!]!].jsString == load.key.jsString }
    }
    return LoadResult(actions: actions, covered: [])
  }

  nonisolated func forceSync(_ request: ForceSyncRequest) async throws -> ForceSyncResult {
    try await forceSyncResult(request)
  }

  /// Records the requested rows again (a new revision, as the real server does for rows it repairs), then answers
  /// with them as they are now.
  private func forceSyncResult(_ request: ForceSyncRequest) throws -> ForceSyncResult {
    forceSyncs.append(request)
    guard allowsForceSync else { throw SyncError.notAllowed(permission: .forceSync, message: "this session may not force sync rows") }
    for id in request.ids { if let row = rows[request.model]?[id]?.row { write(request.model, row) } }
    broadcast()
    let actions = upserts(request.model) { request.ids.contains($0[0].stringValue!) }
    var held = Set<String>()
    for case .upsert(_, let id, _, _, _, _) in actions { held.insert(id) }
    return ForceSyncResult(load: LoadResult(actions: actions, covered: []), repaired: [], missing: request.ids.filter { !held.contains($0) })
  }

  nonisolated func query(_ request: QueryRequest) async throws -> QueryResult {
    await waitWhileHeld()
    return await queryResult(request)
  }

  private func queryResult(_ request: QueryRequest) -> QueryResult {
    queries.append(request)
    let meta = schema[request.model]!
    let matches = Where.rowMatcher(request.conditions, in: meta)
    let order = request.order.map { (meta.fieldIndex[$0.field]!, $0.descending) } ?? (0, false)
    let kind = meta.fields[order.0].kind
    func less(_ left: [JSONValue], _ right: [JSONValue]) -> Bool {
      let comparison = Where.compare(kind, left[order.0], right[order.0])
      if comparison != 0 { return order.1 ? comparison > 0 : comparison < 0 }
      return Where.compare(.id, left[0], right[0]) < 0
    }
    var sorted = (rows[request.model] ?? OrderedDictionary()).values.map(\.row).filter(matches).sorted(by: less)
    if let after = request.after {
      var position = Array(repeating: JSONValue.null, count: meta.fields.count)
      position[0] = .string(after.id)
      if order.0 != 0 { position[order.0] = after.value }
      sorted = sorted.filter { less(position, $0) }
    }
    let page = Array(sorted.prefix(request.limit))
    let ids = page.map { $0[0].stringValue! }
    let cursor = sorted.count > request.limit ? page.last.map { QueryCursor(value: $0[order.0], id: $0[0].stringValue!) } : nil
    return QueryResult(load: LoadResult(actions: upserts(request.model) { ids.contains($0[0].stringValue!) }, covered: []), ids: ids, cursor: cursor)
  }

  // MARK: Live (WebSocket) connections

  var lives: [(connection: FakeLive, since: Int)] = []
  var liveEnabled = true
  var barriers: [String] = []

  func setLiveEnabled(_ enabled: Bool) { liveEnabled = enabled }

  nonisolated func connect(_ hello: Hello) async throws -> any LiveConnection { try await open(hello) }

  private func open(_ hello: Hello) throws -> FakeLive {
    guard liveEnabled else { throw NSError(domain: NSURLErrorDomain, code: NSURLErrorUnsupportedURL) }
    let live = FakeLive(server: self)
    if Int(hello.since ?? "0") ?? 0 < prunedBefore {
      live.resetting = true
      live.continuation.yield(.reset(reason: "pruned"))
      return live
    }
    live.continuation.yield(.hello(session))
    lives.append((live, Int(hello.since ?? "0") ?? 0))
    broadcast()
    return live
  }

  func received(_ message: ClientMessage, from live: FakeLive) {
    if live.resetting { return }
    switch message {
    case .transactions(let transactions):
      let (confirmed, rejected) = settle(transactions)
      broadcast(to: live, confirmed: confirmed, rejected: rejected)
    case .sync(let id):
      barriers.append(id)
      broadcast()
      live.continuation.yield(.synced(id: id))
    case .hello, .token:
      break
    }
  }

  /// Sends every live connection the actions it hasn't seen (and `target` its settlements).
  private func broadcast(to target: FakeLive? = nil, confirmed: [String] = [], rejected: [TransactionRejection] = []) {
    for index in lives.indices {
      let (live, since) = lives[index]
      let actions = log.filter { $0.syncId > since }.map(\.action)
      let mine = live === target
      if actions.isEmpty && !mine { continue }
      lives[index].since = syncId
      live.continuation.yield(.packet(SyncPacket(syncId: String(syncId), actions: actions, confirmed: mine ? confirmed : [], rejected: mine ? rejected : [])))
    }
  }

  func push() { broadcast() }

  /// Tells every live connection the session changed.
  func sendSession() {
    for (live, _) in lives { live.continuation.yield(.session(session)) }
  }

  func closeLive() {
    for (live, _) in lives { live.continuation.finish() }
    lives = []
  }
}

final class FakeLive: LiveConnection, @unchecked Sendable {
  let server: FakeServer
  let messages: AsyncThrowingStream<ServerMessage, Error>
  let continuation: AsyncThrowingStream<ServerMessage, Error>.Continuation
  /// Answered `reset`: everything sent on it is dropped unapplied.
  var resetting = false

  init(server: FakeServer) {
    self.server = server
    (messages, continuation) = AsyncThrowingStream.makeStream()
  }

  func send(_ message: ClientMessage) async throws { await server.received(message, from: self) }

  func close() { continuation.finish() }
}
