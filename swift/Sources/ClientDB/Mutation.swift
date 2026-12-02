import ClientDBCore
import Foundation

/// A committed local transaction. It is visible immediately; `confirmed()` waits for the server.
@MainActor
public struct Mutation: Sendable {
  public let transactionId: String
  weak var db: ClientDB?

  /// Waits until the server confirms the transaction; throws its `TransactionRejection` when it was rejected
  /// (the local effects are already rolled back by then).
  public func confirmed() async throws {
    guard let db else { return }
    try await db.waitForSettlement(transactionId)
  }

  public var isPending: Bool { db?.replica.isPending(transactionId) ?? false }
}

/// Fields an undo or redo left alone because someone else changed them since.
public struct UndoResult: Sendable {
  public let mutation: Mutation?
  public let skipped: [SkippedField]
}

/// Builds one transaction from several writes: `try db.transaction { tx in … }`. Each write is applied
/// immediately, so later writes see earlier ones.
@MainActor
public struct Transaction {
  let db: ClientDB

  @discardableResult
  public func create<T: Entity>(_ type: T.Type = T.self, _ insert: T.Insert) throws -> T {
    let (op, id) = try db.createOp(T.modelName, insert._data)
    try db.replica.apply(op)
    return db.entity(T.self, db.replica.get(T.modelName, id)!)
  }

  public func update<T: Entity>(_ entity: T, _ change: (inout T.Changes) throws -> Void) throws {
    guard let meta = db.schema[T.modelName] else { return }
    var changes = T.Changes(_storage: ChangeStorage(meta: meta, current: entity._row.state.data))
    try change(&changes)
    try db.replica.apply(.update(model: T.modelName, id: entity.id, data: changes._storage.changed))
  }

  public func delete<T: Entity>(_ entity: T) throws { try db.replica.apply(.delete(model: T.modelName, id: entity.id)) }

  public func archive<T: Entity>(_ entity: T, at date: Date = Date(), by memberId: String? = nil) throws {
    try db.replica.apply(.archive(model: T.modelName, id: entity.id, archivedAt: date.json.doubleValue!, archivedBy: memberId))
  }

  public func unarchive<T: Entity>(_ entity: T) throws { try db.replica.apply(.unarchive(model: T.modelName, id: entity.id)) }

  /// Includes the entity's unsaved draft values.
  public func save<T: Entity>(_ entity: T) throws { try db.replica.includeDraft(T.modelName, entity.id) }

  /// A custom server mutator (no local effect).
  public func call(_ name: String, _ args: JSONValue) throws { try db.replica.apply(.call(name: name, args: args)) }

  /// Any protocol op.
  public func apply(_ op: WriteOperation) throws { try db.replica.apply(op) }
}
