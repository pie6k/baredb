import ClientDBCore
import Foundation

/// What a storage restores on launch.
public struct StoredState: Sendable {
  public var clientId: String
  public var schemaHash: String
  /// Hash of each model when its rows were written; models whose hash changed are dropped and refetched.
  public var modelHashes: [String: String]
  public var snapshot: ReplicaSnapshot

  public init(clientId: String, schemaHash: String, modelHashes: [String: String], snapshot: ReplicaSnapshot) {
    self.clientId = clientId
    self.schemaHash = schemaHash
    self.modelHashes = modelHashes
    self.snapshot = snapshot
  }
}

/// Local persistence: a sink for the core's persist deltas plus a per-transaction outbox journal.
/// Calls are made in order from one task.
public protocol ClientStorage: Sendable {
  func load() async throws -> StoredState?
  /// Server-confirmed rows (`row == nil` deletes), the sync id and the viewer's groups.
  func write(_ delta: PersistDelta) async throws
  /// Records the schema and client identity the stored rows belong to.
  func writeIdentity(clientId: String, schemaHash: String, modelHashes: [String: String]) async throws
  /// Drops every stored row of these models (their schema changed).
  func dropModels(_ models: [String]) async throws
  func outboxPut(_ tx: WireTransaction) async throws
  func outboxDelete(_ transactionIds: [String]) async throws
  /// Forgets everything except the outbox (the server asked for a fresh bootstrap).
  func reset() async throws
}

/// Keeps everything in memory (tests, previews, ephemeral sessions).
public actor MemoryStorage: ClientStorage {
  private var clientId: String?
  private var schemaHash = ""
  private var modelHashes: [String: String] = [:]
  private var rows: [String: OrderedDictionary<String, WireRow>] = [:]
  private var syncId: String?
  private var groups: [String] = []
  private var outbox = OrderedDictionary<String, WireTransaction>()

  public init() {}

  public func load() -> StoredState? {
    guard let clientId else { return nil }
    return StoredState(
      clientId: clientId, schemaHash: schemaHash, modelHashes: modelHashes,
      snapshot: ReplicaSnapshot(rows: rows.mapValues { $0.values }, groups: groups, syncId: syncId, outbox: outbox.values))
  }

  public func write(_ delta: PersistDelta) {
    for r in delta.rows {
      if let row = r.row {
        rows[r.model, default: OrderedDictionary()][r.id] = row + [.number(Double(r.revision)), r.groups.map { .array($0.map(JSONValue.string)) } ?? .null]
      } else {
        rows[r.model]?[r.id] = nil
      }
    }
    syncId = delta.syncId
    groups = delta.groups
  }

  public func writeIdentity(clientId: String, schemaHash: String, modelHashes: [String: String]) {
    self.clientId = clientId
    self.schemaHash = schemaHash
    self.modelHashes = modelHashes
  }

  public func dropModels(_ models: [String]) {
    for m in models { rows[m] = nil }
  }

  public func outboxPut(_ tx: WireTransaction) { outbox[tx.clientTransactionId] = tx }

  public func outboxDelete(_ transactionIds: [String]) {
    for id in transactionIds { outbox[id] = nil }
  }

  public func reset() {
    rows = [:]
    syncId = nil
    groups = []
  }
}
