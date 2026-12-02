import BareDB
import BareDBCore
import Foundation

/// A tiny in-process sync server for driver tests: applies ops naively (no permissions, no cascades),
/// keeps a log, and answers bootstrap / pull / partial like the real one.
actor FakeServer: SyncTransport {
  let schema: Schema
  var rows: [String: OrderedDictionary<String, (row: [JSONValue], rev: Int)>] = [:]
  var log: [(syncId: Int, action: SyncAction)] = []
  var syncId = 0
  var applied = Set<String>()
  var groups = ["g1"]
  var reject: @Sendable (WireTransaction) -> String? = { _ in nil }
  var pulls: [PullRequest] = []
  /// One entry per partial request: the coverage keys it asked for.
  var partialRequests: [[String]] = []
  var schemaHash: String
  var viewer: SessionViewer? = SessionViewer(model: "user", id: "u-alice")

  init(schema: Schema) {
    self.schema = schema
    schemaHash = schema.hash
  }

  func field(_ model: String, _ id: String, _ index: Int) -> JSONValue? { rows[model]?[id]?.row[index] }

  func setReject(_ f: @escaping @Sendable (WireTransaction) -> String?) { reject = f }
  func setSchemaHash(_ hash: String) { schemaHash = hash }

  func seed(_ model: String, _ data: [String: JSONValue]) {
    let meta = schema[model]!
    let row = meta.fieldNames.map { data[$0] ?? .null }
    write(model, row)
    broadcast()
  }

  private func write(_ model: String, _ row: [JSONValue]) {
    let id = row[0].stringValue!
    let rev = (rows[model]?[id]?.rev ?? 0) + 1
    rows[model, default: OrderedDictionary()][id] = (row, rev)
    syncId += 1
    log.append((syncId, .upsert(model: model, id: id, rev: rev, row: row, groups: groups)))
  }

  private func remove(_ model: String, _ id: String) {
    guard let existing = rows[model]?[id] else { return }
    rows[model]?[id] = nil
    syncId += 1
    log.append((syncId, .delete(model: model, id: id, rev: existing.rev + 1, moved: false)))
  }

  private func apply(_ tx: WireTransaction) -> TransactionRejection? {
    if let message = reject(tx) { return TransactionRejection(clientTxId: tx.clientTxId, code: "Forbidden", message: message) }
    for op in tx.ops {
      switch op {
      case .create(let model, let id, let data):
        let meta = schema[model]!
        write(model, meta.fieldNames.map { $0 == "id" ? .string(id) : data[$0] ?? .null })
      case .update(let model, let id, let data):
        guard var row = rows[model]?[id]?.row else { continue }
        let meta = schema[model]!
        for (k, v) in data { row[meta.fieldIndex[k]!] = v }
        write(model, row)
      case .delete(let model, let id):
        remove(model, id)
      case .archive(let model, let id, let at, let by):
        guard var row = rows[model]?[id]?.row else { continue }
        let meta = schema[model]!
        row[meta.fieldIndex["archivedAt"]!] = .number(at)
        row[meta.fieldIndex["archivedBy"]!] = by.map(JSONValue.string) ?? .null
        write(model, row)
      case .unarchive(let model, let id):
        guard var row = rows[model]?[id]?.row else { continue }
        let meta = schema[model]!
        row[meta.fieldIndex["archivedAt"]!] = .null
        row[meta.fieldIndex["archivedBy"]!] = .null
        write(model, row)
      case .restore(let list):
        for r in list { write(r.model, schema[r.model]!.fieldNames.map { r.data[$0] ?? .null }) }
      case .call:
        break
      }
    }
    return nil
  }

  private func stream(_ messages: [StreamMessage]) -> AsyncThrowingStream<StreamMessage, Error> {
    AsyncThrowingStream { c in
      for m in messages { c.yield(m) }
      c.finish()
    }
  }

  nonisolated func bootstrap(models: [String]?) async throws -> AsyncThrowingStream<StreamMessage, Error> { await bootstrapMessages(models) }

  private func bootstrapMessages(_ models: [String]?) -> AsyncThrowingStream<StreamMessage, Error> {
    var out: [StreamMessage] = [.meta(protocol: protocolVersion, syncId: String(syncId), groups: groups, schemaHash: schemaHash, viewer: viewer)]
    for meta in schema.models where models?.contains(meta.name) ?? true {
      if meta.isPartialSource(nil) || { if case .partial = meta.load { return true } else { return false } }() { continue }
      let list = (rows[meta.name] ?? OrderedDictionary()).values.map { $0.row + [.number(Double($0.rev)), .array(groups.map(JSONValue.string))] }
      if !list.isEmpty { out.append(.rows(model: meta.name, rows: list)) }
      out.append(.done(model: meta.name))
    }
    out.append(.end(syncId: String(syncId), confirmed: [], rejected: []))
    return stream(out)
  }

  nonisolated func pull(_ request: PullRequest) async throws -> AsyncThrowingStream<StreamMessage, Error> { await pullMessages(request) }

  private func pullMessages(_ request: PullRequest) -> AsyncThrowingStream<StreamMessage, Error> {
    pulls.append(request)
    var confirmed: [String] = []
    var rejected: [TransactionRejection] = []
    for tx in request.txs {
      if applied.contains(tx.clientTxId) {
        confirmed.append(tx.clientTxId)
        continue
      }
      applied.insert(tx.clientTxId)
      if let r = apply(tx) { rejected.append(r) } else { confirmed.append(tx.clientTxId) }
    }
    let since = Int(request.hello.since ?? "0") ?? 0
    let actions = log.filter { $0.syncId > since }.map(\.action)
    return stream([
      .meta(protocol: protocolVersion, syncId: String(syncId), groups: groups, schemaHash: schemaHash, viewer: viewer),
      .actions(actions),
      .end(syncId: String(syncId), confirmed: confirmed, rejected: rejected),
    ])
  }

  nonisolated func push(clientId: String, txs: [WireTransaction]) async throws -> [PushResult] { [] }

  nonisolated func partial(_ loads: [CoverageLoad]) async throws -> [SyncAction] { await partialActions(loads) }

  private func partialActions(_ loads: [CoverageLoad]) -> [SyncAction] {
    partialRequests.append(loads.map { coverageKey($0.model, $0.field, $0.key) })
    return loads.flatMap { load -> [SyncAction] in
      let meta = schema[load.model]!
      return (rows[load.model] ?? OrderedDictionary()).values
        .filter { load.field == nil || $0.row[meta.fieldIndex[load.field!]!] == load.key }
        .map { .upsert(model: load.model, id: $0.row[0].stringValue!, rev: $0.rev, row: $0.row, groups: groups) }
    }
  }

  // MARK: Live (WebSocket) connections

  var lives: [(connection: FakeLive, since: Int)] = []
  var liveEnabled = true

  func setLiveEnabled(_ enabled: Bool) { liveEnabled = enabled }

  nonisolated func connect(_ hello: Hello) async throws -> any LiveConnection { try await open(hello) }

  private func open(_ hello: Hello) throws -> FakeLive {
    guard liveEnabled else { throw NSError(domain: NSURLErrorDomain, code: NSURLErrorUnsupportedURL) }
    let live = FakeLive(server: self)
    lives.append((live, Int(hello.since ?? "0") ?? 0))
    broadcast()
    return live
  }

  func received(_ txs: [WireTransaction], from live: FakeLive) {
    var confirmed: [String] = []
    var rejected: [TransactionRejection] = []
    for tx in txs {
      if applied.insert(tx.clientTxId).inserted, let r = apply(tx) { rejected.append(r) } else { confirmed.append(tx.clientTxId) }
    }
    broadcast(to: live, confirmed: confirmed, rejected: rejected)
  }

  /// Sends every live connection the actions it hasn't seen (and `live` its settlements).
  private func broadcast(to target: FakeLive? = nil, confirmed: [String] = [], rejected: [TransactionRejection] = []) {
    for i in lives.indices {
      let (live, since) = lives[i]
      let actions = log.filter { $0.syncId > since }.map(\.action)
      let mine = live === target
      if actions.isEmpty && !mine { continue }
      lives[i].since = syncId
      live.continuation.yield(.packet(SyncPacket(syncId: String(syncId), actions: actions, confirmed: mine ? confirmed : [], rejected: mine ? rejected : [])))
    }
  }

  func push() { broadcast() }

  func closeLive() {
    for (live, _) in lives { live.continuation.finish() }
    lives = []
  }
}

final class FakeLive: LiveConnection, @unchecked Sendable {
  let server: FakeServer
  let messages: AsyncThrowingStream<ServerMessage, Error>
  let continuation: AsyncThrowingStream<ServerMessage, Error>.Continuation
  var sent: [ClientMessage] = []

  init(server: FakeServer) {
    self.server = server
    (messages, continuation) = AsyncThrowingStream.makeStream()
  }

  func send(_ message: ClientMessage) async throws {
    if case .txs(let txs) = message { await server.received(txs, from: self) }
  }

  func close() { continuation.finish() }
}
