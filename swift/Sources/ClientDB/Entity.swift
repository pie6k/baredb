import ClientDBCore
import Foundation
import Observation

/// A generated model class (`@Observable final class Issue: Entity`). The code generator emits the
/// stored properties, relations, `Insert` and `Changes`; app logic goes in extensions.
@MainActor
public protocol Entity: AnyObject, Identifiable, Observable where ID == String {
  associatedtype Insert: EntityInsert
  associatedtype Changes: EntityChanges

  static var modelName: String { get }
  /// Field name of a stored property, for queries (`\.teamId` → `"teamId"`).
  static var fieldNames: [PartialKeyPath<Self>: String] { get }

  var id: String { get }
  /// Runtime state shared with the store. Not for app use.
  var _row: EntityRow { get }
  init(_row: EntityRow)
  /// Updates the stored properties whose value changed (each assignment notifies its observers).
  func _apply(_ data: [JSONValue])
}

/// Values for a new row. Fields left nil take their schema default (or null when nullable).
public protocol EntityInsert {
  var _data: RowData { get }
}

/// Typed field setters recorded as an update (`issue.update { $0.title = "New" }`).
public protocol EntityChanges {
  init(_storage: ChangeStorage)
  var _storage: ChangeStorage { get }
}

public struct ChangeStorage {
  public let meta: ModelMeta
  public private(set) var current: [JSONValue]
  public private(set) var changed = RowData()

  init(meta: ModelMeta, current: [JSONValue]) {
    self.meta = meta
    self.current = current
  }

  public func get<V: FieldValue>(_ field: Int) -> V { V(json: current[field]) }

  public mutating func set<V: FieldValue>(_ field: Int, _ value: V) {
    current[field] = value.json
    changed[meta.fieldNames[field]] = value.json
  }
}

/// Per-row runtime state behind an entity: the store, the core row, and observable status flags.
@MainActor
@Observable
public final class EntityRow {
  @ObservationIgnored public private(set) weak var db: ClientDB?
  @ObservationIgnored public let model: String
  @ObservationIgnored public let id: String
  @ObservationIgnored var state: RowState
  /// False once the row is deleted locally or on the server (or no longer visible to the viewer).
  public internal(set) var exists: Bool
  /// Archived itself or through a cascading parent.
  public internal(set) var isArchived: Bool
  /// Has unsaved draft values.
  public internal(set) var isDirty: Bool
  /// Has local writes the server has not confirmed yet.
  public internal(set) var hasPendingWrites: Bool

  init(db: ClientDB, state: RowState) {
    self.db = db
    self.state = state
    model = state.model
    id = state.id
    exists = state.visible
    isArchived = state.archived
    isDirty = state.hasDraft
    hasPendingWrites = state.hasPendingWrites
  }

  public var data: [JSONValue] { state.data }

  /// A restricted field the viewer may not read (its value is nil).
  public func isHidden(_ field: String) -> Bool { state.isHidden(field) }

  func refreshStatus() {
    if exists != state.visible { exists = state.visible }
    if isArchived != state.archived { isArchived = state.archived }
    if isDirty != state.hasDraft { isDirty = state.hasDraft }
    if hasPendingWrites != state.hasPendingWrites { hasPendingWrites = state.hasPendingWrites }
  }
}

extension Entity {
  public var exists: Bool { _row.exists }
  public var isArchived: Bool { _row.isArchived }
  public var isDirty: Bool { _row.isDirty }
  public var hasPendingWrites: Bool { _row.hasPendingWrites }

  /// Whether a restricted field is hidden from the viewer (then it reads as nil), rather than null.
  public func isHidden<V>(_ keyPath: KeyPath<Self, V>) -> Bool {
    guard let field = Self.fieldNames[keyPath] else { return false }
    return _row.isHidden(field)
  }

  private var db: ClientDB {
    get throws {
      guard let db = _row.db else { throw CoreError(.validation, "The ClientDB of this \(Self.modelName) was closed") }
      return db
    }
  }

  /// Asks the server to repair this row and its eager-relation children from its database, for when a backend
  /// changed them without clientdb noticing: every device that can see them receives the fix. Returns once the
  /// repaired rows are on this device. Needs `forceSync: true` on the server's session (`SyncError.notAllowed`).
  @discardableResult
  public func forceSync() async throws -> ForceSyncOutcome { try await db.forceSync(Self.modelName, ids: [id]) }

  /// Commits an update built with typed setters: `try issue.update { $0.title = "New" }`.
  @discardableResult
  public func update(_ change: (inout Changes) throws -> Void) throws -> Mutation {
    let db = try db
    return try db.commit([.update(model: Self.modelName, id: id, data: try db.changeSet(self, change))])
  }

  /// Deletes the row (with the rows whose relation to it says `cascade`; `setNull` references are cleared).
  @discardableResult
  public func delete() throws -> Mutation { try db.commit([.delete(model: Self.modelName, id: id)]) }

  /// `by`: who archived it (default: the signed-in viewer).
  @discardableResult
  public func archive(at date: Date = Date(), by memberId: String? = nil) throws -> Mutation {
    let db = try db
    return try db.commit([.archive(model: Self.modelName, id: id, archivedAt: date.json.doubleValue!, archivedBy: memberId ?? db.session.viewerId)])
  }

  @discardableResult
  public func unarchive() throws -> Mutation { try db.commit([.unarchive(model: Self.modelName, id: id)]) }

  /// Records unsaved values (a form being edited). `save()` commits them, `revert()` drops them.
  public func edit(_ change: (inout Changes) throws -> Void) throws {
    let db = try db
    try db.setDraft(Self.modelName, id, try db.changeSet(self, change))
  }

  /// Commits the unsaved values as one update. Nil when there was nothing to save.
  @discardableResult
  public func save() throws -> Mutation? { try db.saveDrafts([(Self.modelName, id)]) }

  public func revert() {
    guard let db = _row.db else { return }
    db.replica.revertDraft(Self.modelName, id)
    db.flush()
  }

  /// Names of fields with unsaved values.
  public var draftFields: [String] { _row.db?.replica.draftFields(_row.state) ?? [] }
}
