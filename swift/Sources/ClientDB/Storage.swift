import ClientDBCore
import Foundation

/// What a storage restores on launch.
public struct StoredState: Sendable {
  public var clientId: String
  public var schemaHash: String
  /// Hash of each model when its rows were written; models whose hash changed are dropped and refetched.
  public var modelHashes: [String: String]
  public var snapshot: ReplicaSnapshot
  /// The session the stored rows belong to (nil until the server verified one).
  public var session: SessionState?

  public init(clientId: String, schemaHash: String, modelHashes: [String: String], snapshot: ReplicaSnapshot, session: SessionState? = nil) {
    self.clientId = clientId
    self.schemaHash = schemaHash
    self.modelHashes = modelHashes
    self.snapshot = snapshot
    self.session = session
  }
}

/// Local persistence: a sink for the core's persist deltas plus a per-transaction outbox journal.
/// Calls are made in order from one task.
public protocol ClientStorage: Sendable {
  func load() async throws -> StoredState?
  /// Server-confirmed rows (`row == nil` deletes), the sync id, the viewer's tokens and the access plan.
  func write(_ delta: PersistDelta) async throws
  /// Records the schema and client identity the stored rows belong to.
  func writeIdentity(clientId: String, schemaHash: String, modelHashes: [String: String]) async throws
  /// Records the session the server verified for the stored rows.
  func writeSession(_ session: SessionState) async throws
  /// Drops every stored row of these models (their schema changed).
  func dropModels(_ models: [String]) async throws
  func outboxPut(_ transaction: WireTransaction) async throws
  func outboxDelete(_ transactionIds: [String]) async throws
  /// Forgets everything: rows, sync state, session, outbox and identity (sign-out, or another viewer's data).
  func clear() async throws
}

/// Keeps everything in memory (tests, previews, ephemeral sessions).
public actor MemoryStorage: ClientStorage {
  private var clientId: String?
  private var schemaHash = ""
  private var modelHashes: [String: String] = [:]
  private var rows: [String: OrderedDictionary<String, WireRow>] = [:]
  private var syncId: String?
  private var tokens: [String] = []
  private var plan: AccessPlan?
  private var session: SessionState?
  private var outbox = OrderedDictionary<String, WireTransaction>()

  public init() {}

  public func load() -> StoredState? {
    guard let clientId else { return nil }
    return StoredState(
      clientId: clientId, schemaHash: schemaHash, modelHashes: modelHashes,
      snapshot: ReplicaSnapshot(rows: rows.mapValues { $0.values }, tokens: tokens, plan: plan, syncId: syncId, outbox: outbox.values), session: session)
  }

  public func write(_ delta: PersistDelta) {
    for persisted in delta.rows {
      if let wire = persisted.wireRow {
        rows[persisted.model, default: OrderedDictionary()][persisted.id] = wire
      } else {
        rows[persisted.model]?[persisted.id] = nil
      }
    }
    syncId = delta.syncId
    tokens = delta.tokens
    plan = delta.plan
  }

  public func writeIdentity(clientId: String, schemaHash: String, modelHashes: [String: String]) {
    self.clientId = clientId
    self.schemaHash = schemaHash
    self.modelHashes = modelHashes
  }

  public func writeSession(_ session: SessionState) { self.session = session }

  public func dropModels(_ models: [String]) {
    for model in models { rows[model] = nil }
  }

  public func outboxPut(_ transaction: WireTransaction) { outbox[transaction.clientTransactionId] = transaction }

  public func outboxDelete(_ transactionIds: [String]) {
    for id in transactionIds { outbox[id] = nil }
  }

  public func clear() {
    clientId = nil
    schemaHash = ""
    modelHashes = [:]
    rows = [:]
    syncId = nil
    tokens = []
    plan = nil
    session = nil
    outbox = OrderedDictionary()
  }
}
