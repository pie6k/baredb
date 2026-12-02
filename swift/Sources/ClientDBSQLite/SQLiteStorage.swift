import ClientDB
import ClientDBCore
import Foundation
import GRDB

/// SQLite storage on GRDB with a schema-independent layout: `rows(model, id, row, revision, groups, fieldGroups)`,
/// `meta(key, value)` and an `outbox` journal with one record per transaction. WAL mode, one write
/// transaction per persist delta. App extensions and widgets can open the same file read-only.
public final class SQLiteStorage: ClientStorage {
  public let writer: any DatabaseWriter

  /// Opens (or creates) the database at `path`.
  public convenience init(path: String) throws {
    var config = Configuration()
    config.prepareDatabase { db in try db.execute(sql: "PRAGMA synchronous = NORMAL") }
    try self.init(writer: DatabasePool(path: path, configuration: config))
  }

  /// `Application Support/<name>`, creating the directory when needed.
  public convenience init(applicationSupport name: String) throws {
    let dir = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    try self.init(path: dir.appendingPathComponent(name).path)
  }

  /// An in-memory database (tests).
  public static func inMemory() throws -> SQLiteStorage { try SQLiteStorage(writer: DatabaseQueue()) }

  public init(writer: any DatabaseWriter) throws {
    self.writer = writer
    var migrator = DatabaseMigrator()
    migrator.registerMigration("v1") { db in
      try db.execute(
        sql: """
          CREATE TABLE rows (model TEXT NOT NULL, id TEXT NOT NULL, row TEXT NOT NULL, revision INTEGER NOT NULL, groups TEXT, PRIMARY KEY (model, id)) WITHOUT ROWID;
          CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) WITHOUT ROWID;
          CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, transactionId TEXT NOT NULL UNIQUE, tx TEXT NOT NULL);
          """)
    }
    migrator.registerMigration("v2") { db in
      try db.execute(sql: "ALTER TABLE rows ADD COLUMN fieldGroups TEXT")
    }
    try migrator.migrate(writer)
  }

  public func load() async throws -> StoredState? {
    try await writer.read { db in
      var meta: [String: String] = [:]
      for row in try Row.fetchAll(db, sql: "SELECT key, value FROM meta") { meta[row["key"]] = row["value"] }
      guard let clientId = meta["clientId"] else { return nil }
      var rows: [String: [WireRow]] = [:]
      let cursor = try Row.fetchCursor(db, sql: "SELECT model, row, revision, groups, fieldGroups FROM rows")
      while let row = try cursor.next() {
        let model: String = row["model"]
        var wire = try JSONValue.parse(row["row"] as String).arrayValue ?? []
        wire.append(.number(Double(row["revision"] as Int)))
        wire.append(try (row["groups"] as String?).map(JSONValue.parse) ?? .null)
        if let fieldGroups = row["fieldGroups"] as String? { wire.append(try JSONValue.parse(fieldGroups)) }
        rows[model, default: []].append(wire)
      }
      let outbox = try String.fetchAll(db, sql: "SELECT tx FROM outbox ORDER BY seq").map { try WireTransaction(json: JSONValue.parse($0)) }
      var hashes: [String: String] = [:]
      for (model, hash) in try meta["modelHashes"].map(JSONValue.parse)?.objectValue ?? [:] { hashes[model] = hash.stringValue }
      let groups = try meta["groups"].map(JSONValue.parse)?.arrayValue?.compactMap(\.stringValue) ?? []
      return StoredState(
        clientId: clientId, schemaHash: meta["schemaHash"] ?? "", modelHashes: hashes,
        snapshot: ReplicaSnapshot(rows: rows, groups: groups, syncId: meta["syncId"], outbox: outbox),
        session: try meta["session"].map { SessionState(json: try JSONValue.parse($0)) })
    }
  }

  public func write(_ delta: PersistDelta) async throws {
    try await writer.write { db in
      let upsert = try db.cachedStatement(sql: "INSERT OR REPLACE INTO rows (model, id, row, revision, groups, fieldGroups) VALUES (?, ?, ?, ?, ?, ?)")
      let delete = try db.cachedStatement(sql: "DELETE FROM rows WHERE model = ? AND id = ?")
      for persisted in delta.rows {
        if let row = persisted.row {
          let groups = persisted.groups.map { JSONValue.array($0.map(JSONValue.string)).serialized() }
          let fieldGroups = persisted.fieldGroups.map { fieldGroupsJSON($0).serialized() }
          try upsert.execute(arguments: [persisted.model, persisted.id, JSONValue.array(row).serialized(), persisted.revision, groups, fieldGroups])
        } else {
          try delete.execute(arguments: [persisted.model, persisted.id])
        }
      }
      try Self.setMeta(db, "groups", JSONValue.array(delta.groups.map(JSONValue.string)).serialized())
      if let syncId = delta.syncId { try Self.setMeta(db, "syncId", syncId) } else { try db.execute(sql: "DELETE FROM meta WHERE key = 'syncId'") }
    }
  }

  public func writeIdentity(clientId: String, schemaHash: String, modelHashes: [String: String]) async throws {
    try await writer.write { db in
      try Self.setMeta(db, "clientId", clientId)
      try Self.setMeta(db, "schemaHash", schemaHash)
      let hashes = JSONObject(modelHashes.sorted { $0.key < $1.key }.map { ($0.key, JSONValue.string($0.value)) })
      try Self.setMeta(db, "modelHashes", JSONValue.object(hashes).serialized())
    }
  }

  public func writeSession(_ session: SessionState) async throws {
    try await writer.write { db in try Self.setMeta(db, "session", session.json.serialized()) }
  }

  public func dropModels(_ models: [String]) async throws {
    guard !models.isEmpty else { return }
    try await writer.write { db in
      for model in models { try db.execute(sql: "DELETE FROM rows WHERE model = ?", arguments: [model]) }
    }
  }

  public func outboxPut(_ transaction: WireTransaction) async throws {
    try await writer.write { db in
      try db.execute(
        sql: "INSERT OR REPLACE INTO outbox (transactionId, tx) VALUES (?, ?)", arguments: [transaction.clientTransactionId, transaction.json.serialized()])
    }
  }

  public func outboxDelete(_ transactionIds: [String]) async throws {
    guard !transactionIds.isEmpty else { return }
    try await writer.write { db in
      for id in transactionIds { try db.execute(sql: "DELETE FROM outbox WHERE transactionId = ?", arguments: [id]) }
    }
  }

  public func clear() async throws {
    try await writer.write { db in
      try db.execute(sql: "DELETE FROM rows; DELETE FROM meta; DELETE FROM outbox")
    }
  }

  private static func setMeta(_ db: Database, _ key: String, _ value: String) throws {
    try db.execute(sql: "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", arguments: [key, value])
  }
}
