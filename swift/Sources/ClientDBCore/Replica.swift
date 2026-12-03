import Foundation

// MARK: - State

/// One row. `data` is the visible state (server base, then pending transactions in order, then the
/// unsaved draft); `base` is the last server-confirmed state, nil when the server has no copy.
/// A row object stays the same while the row is known, so shells can hold on to it.
public final class RowState: Hashable {
  public unowned let table: Table
  public let id: String
  public internal(set) var data: [JSONValue]
  public internal(set) var base: [JSONValue]?
  public internal(set) var revision: Int
  public internal(set) var visible: Bool
  public internal(set) var groups: [String]?
  /// The restricted fields the viewer reads, with their groups (rows of models with restricted fields).
  public internal(set) var fieldGroups: FieldGroups?
  /// Effectively archived: its own `archivedAt` is set, or a cascading parent (transitively) is archived.
  public internal(set) var archived = false
  /// Reserved for the shell. The core never reads it.
  public var slot: AnyObject?
  var transactions: [LocalTransaction]?
  var draft: OrderedDictionary<Int, JSONValue>?
  /// Generation of the last model reload that saw this row.
  var seen = 0
  /// The replica's server clock when the server last sent this row.
  var stamp = 0

  init(table: Table, id: String, data: [JSONValue], base: [JSONValue]?, revision: Int, visible: Bool) {
    self.table = table
    self.id = id
    self.data = data
    self.base = base
    self.revision = revision
    self.visible = visible
  }

  public var model: String { table.meta.name }
  public var hasDraft: Bool { draft != nil }
  public var hasPendingWrites: Bool { transactions?.contains { $0.sealed && $0.mode != .preview } ?? false }

  public subscript(field: String) -> JSONValue? { table.meta.fieldIndex[field].map { data[$0] } }

  /// A restricted field the viewer doesn't read: its value is not on the device (it reads as null).
  public func isHidden(_ field: String) -> Bool {
    guard let fieldGroups, table.meta.field(field)?.restricted == true else { return false }
    return fieldGroups[field]?.isEmpty ?? true
  }

  public static func == (left: RowState, right: RowState) -> Bool { left === right }
  public func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(self)) }
}

final class FieldIndex {
  var buckets: [JSONValue: OrderedSet<RowState>] = [:]

  func add(_ row: RowState, _ key: JSONValue) { buckets[key, default: OrderedSet()].insert(row) }

  func remove(_ row: RowState, _ key: JSONValue) {
    guard buckets[key] != nil else { return }
    buckets[key]!.remove(row)
    if buckets[key]!.isEmpty { buckets[key] = nil }
  }
}

public final class Table {
  public let meta: ModelMeta
  /// Every known row (visible or not), in insertion order.
  public internal(set) var rows = OrderedDictionary<String, RowState>()
  /// field → key → rows. Buckets hold every known row keyed by its latest data.
  var indexes: [(field: Int, index: FieldIndex)] = []
  public let archivedAt: Int
  public internal(set) var visibleCount = 0
  var generation = 0
  /// The generation of a reload that replaces the server's rows whatever their revisions (0: none).
  var replacing = 0

  init(meta: ModelMeta) {
    self.meta = meta
    archivedAt = meta.archivable ? meta.fieldIndex["archivedAt"] ?? -1 : -1
    for index in meta.indexes { _ = ensureIndex(meta.fieldIndex[index[0]]!) }
  }

  public var name: String { meta.name }

  func ensureIndex(_ field: Int) -> FieldIndex {
    if let found = indexes.first(where: { $0.field == field }) { return found.index }
    let index = FieldIndex()
    for (_, row) in rows { index.add(row, row.data[field]) }
    indexes.append((field, index))
    return index
  }

  /// Known rows (visible or not) whose `field` equals `key`, in insertion order.
  public func bucket(_ field: Int, _ key: JSONValue) -> [RowState] {
    if field == 0 { return key.stringValue.flatMap { rows[$0] }.map { [$0] } ?? [] }
    return ensureIndex(field).buckets[key]?.elements ?? []
  }

  public func bucket(_ field: String, _ key: JSONValue) -> [RowState] {
    guard let index = meta.fieldIndex[field] else { return [] }
    return bucket(index, key)
  }

  public var visibleRows: [RowState] { rows.values.filter(\.visible) }
}

enum Effect {
  case create([JSONValue])
  case set([(Int, JSONValue)])
  case delete
}

/// An undo step: the inverse op, applied only where the row still looks like the transaction left it.
enum UndoStep {
  case update(model: String, id: String, before: RowData, after: RowData, silent: Bool)
  case delete(model: String, id: String)
  case restore(rows: [RestoreRow])
  case archive(model: String, id: String, archivedAt: Double, archivedBy: String?)
  case unarchive(model: String, id: String)
}

/// `preview`: a local-only transaction (an action's optimistic preview, `spec/replica.md` §4.3). It changes
/// visible rows like any other, but is never in the outbox, never persisted, never undoable and never settled;
/// `discardPreview` removes it.
public enum TransactionMode: String, Sendable {
  case normal, undo, redo, replay, preview
}

public final class LocalTransaction {
  public let id: String
  /// The client that created it (another session's id for transactions restored from storage).
  public let clientId: String
  public internal(set) var operations: [WriteOperation] = []
  var effects = OrderedDictionary<RowState, [Effect]>()
  /// Inverse steps in application order (undo applies them from the last to the first).
  var undo: [UndoStep] = []
  var draftRows = OrderedSet<RowState>()
  public let mode: TransactionMode
  public internal(set) var undoable = true
  public internal(set) var sealed = false
  /// The sync id when it was first sent (`WireTransaction.base`); nil until then.
  public internal(set) var base: String?

  init(id: String, clientId: String, mode: TransactionMode) {
    self.id = id
    self.clientId = clientId
    self.mode = mode
  }

  /// Rows this transaction touches.
  public var rows: [RowState] { effects.keys }
}

final class UndoEntry {
  var transactionIds: Set<String>
  var steps: [UndoStep]
  init(transactionIds: Set<String>, steps: [UndoStep]) {
    self.transactionIds = transactionIds
    self.steps = steps
  }
}

// MARK: - Change sets

public struct RowChange {
  public let row: RowState
  /// State before this change set; the current state is on `row`.
  public let previousData: [JSONValue]
  public let previousVisible: Bool
  public let previousArchived: Bool
}

public struct PersistRow: Sendable, Hashable {
  public let model: String
  public let id: String
  /// Server-confirmed row, or nil when the row is gone.
  public let row: [JSONValue]?
  public let revision: Int
  public let groups: [String]?
  /// Set for rows of models with restricted fields.
  public let fieldGroups: FieldGroups?

  public init(model: String, id: String, row: [JSONValue]?, revision: Int, groups: [String]?, fieldGroups: FieldGroups? = nil) {
    self.model = model
    self.id = id
    self.row = row
    self.revision = revision
    self.groups = groups
    self.fieldGroups = fieldGroups
  }

  /// The row as stored: `[...fields, revision, groups]`, then its field groups when it has them.
  public var wireRow: WireRow? {
    guard let row else { return nil }
    var wire = row + [.number(Double(revision)), groups.map { .array($0.map(JSONValue.string)) } ?? .null]
    if let fieldGroups { wire.append(fieldGroupsJSON(fieldGroups)) }
    return wire
  }
}

public struct PersistDelta: Sendable {
  public let rows: [PersistRow]
  public let syncId: String?
  public let groups: [String]

  public init(rows: [PersistRow], syncId: String?, groups: [String]) {
    self.rows = rows
    self.syncId = syncId
    self.groups = groups
  }
}

public struct Settled: Sendable, Hashable {
  public let transactionId: String
  public let rejection: TransactionRejection?
}

public struct SkippedField: Sendable, Hashable {
  public let model: String
  public let id: String
  public let field: String
}

public struct ChangeSet {
  public let rows: [RowChange]
  /// Models that received many new rows at once (bulk ingest): rebuild instead of applying per row.
  public let resets: [String]
  public let settled: [Settled]
  /// Rows whose unsaved draft changed.
  public let drafts: [RowState]
  /// Coverage keys that were added or removed.
  public let coverage: [String]
  /// The viewer's groups changed: what the server answered under the old ones (server queries) may be stale.
  public let groups: Bool
  /// Models the server invalidated: re-fetch them (`startReload` … `finishReload`).
  public let reload: [String]
  public let persist: PersistDelta?

  public var isEmpty: Bool {
    rows.isEmpty && resets.isEmpty && settled.isEmpty && drafts.isEmpty && coverage.isEmpty && !groups && reload.isEmpty && persist == nil
  }
}

/// What a storage load restores.
public struct ReplicaSnapshot: Sendable {
  public var rows: [String: [WireRow]]
  public var groups: [String]
  public var syncId: String?
  public var outbox: [WireTransaction]

  public init(rows: [String: [WireRow]], groups: [String], syncId: String?, outbox: [WireTransaction]) {
    self.rows = rows
    self.groups = groups
    self.syncId = syncId
    self.outbox = outbox
  }
}

private struct Previous {
  let data: [JSONValue]
  let visible: Bool
  let archived: Bool
}

/// One answered load (a batch of load keys, or a server query's pages): what `evict` drops as a unit.
public struct TrackedLoad {
  public let id: Int
  /// Coverage keys it completed that no bootstrap or `markCovered` made permanent.
  public internal(set) var keys = Set<String>()
  /// Rows its answers delivered.
  public internal(set) var rows = Set<RowState>()
  /// Higher is more recent (`touchLoad`, `touchCoverage`, `touchRow`).
  public internal(set) var lastUsed: Int
}

// MARK: - Replica

/// The client-side replica as a pure state machine (`spec/replica.md`). No IO, timers, concurrency or
/// reactivity: shells feed it local transactions and server packets and apply the returned change sets.
/// Not thread-safe; confine it to one actor.
public final class Replica {
  public let schema: Schema
  public let clientId: String
  public let tables: [Table]
  /// `.lazy`: every model is treated as lazy (a client that bootstraps no rows). `.all`: every model is treated as
  /// eager (a client that bootstraps every model). `.schema`: each model's own `load`.
  public let load: LoadMode
  private let tableByName: [String: Table]
  public private(set) var groups = OrderedSet<String>()
  public private(set) var syncId: String?
  private var pending: [LocalTransaction] = []
  private var open: LocalTransaction?
  /// `model:id` → revision of the server delete.
  private var tombstones: [String: Int] = [:]
  /// `model:id` → revision of a moved delete: older copies of the row may still be on their way.
  private var moves: [String: Int] = [:]
  /// Counts server inputs; a load answer drops only rows the server sent before the load was asked.
  private var serverClock = 0
  /// Coverage key → the load it stands for.
  private var covered = OrderedDictionary<String, LoadKey>()
  /// Loads requested and not answered yet.
  private var loadsInFlight = 0
  /// Upserts ignored while loads were in flight: a load's answer may cover them (§7).
  private var ignoredUpserts: [SyncAction] = []
  public let trackLoads: Bool
  /// Coverage keys no eviction removes (bootstraps, `markCovered`). Only kept while tracking loads.
  private var permanent = Set<String>()
  private var loads: [Int: TrackedLoad] = [:]
  /// Coverage key → tracked loads that completed it.
  private var keyHolders: [String: Set<Int>] = [:]
  /// Row → tracked loads that delivered it.
  private var rowHolders: [RowState: Set<Int>] = [:]
  private var nextLoadId = 1
  private var usage = 0
  private var undoStack: [UndoEntry] = []
  private var redoStack: [UndoEntry] = []
  private var undoGroupEntry: UndoEntry?
  private let undoLimit: Int

  private var changed = OrderedDictionary<RowState, Previous>()
  private var resets = OrderedSet<String>()
  private var settled: [Settled] = []
  private var drafts = OrderedSet<RowState>()
  private var coverageChanged = OrderedSet<String>()
  private var groupsChanged = false
  private var reloads: [String] = []
  private var persistRows = OrderedSet<RowState>()
  private var persistDeleted: [PersistRow] = []
  private var persistMeta = false

  /// `load`: see `load`. `trackLoads`: record the load keys and rows each load brought, so `evict` can drop loads as
  /// units.
  public init(schema: Schema, clientId: String, undoLimit: Int = 100, load: LoadMode = .schema, trackLoads: Bool = false) {
    self.schema = schema
    self.clientId = clientId
    self.undoLimit = undoLimit
    self.load = load
    self.trackLoads = trackLoads
    tables = schema.models.map(Table.init(meta:))
    var byName: [String: Table] = [:]
    for table in tables { byName[table.name] = table }
    tableByName = byName
  }

  public func table(_ model: String) throws -> Table {
    guard let table = tableByName[model] else { throw CoreError(.validation, "Unknown model \"\(model)\"") }
    return table
  }

  public func tableIfExists(_ model: String) -> Table? { tableByName[model] }

  /// The visible row, if any.
  public func get(_ model: String, _ id: String) -> RowState? {
    guard let row = tableByName[model]?.rows[id], row.visible else { return nil }
    return row
  }

  // MARK: Change collection

  private func touch(_ row: RowState) {
    if changed[row] == nil { changed[row] = Previous(data: row.data, visible: row.visible, archived: row.archived) }
  }

  private func persist(_ row: RowState) { persistRows.insert(row) }

  private func persistRow(_ row: RowState) -> PersistRow {
    PersistRow(model: row.model, id: row.id, row: row.base, revision: row.revision, groups: row.groups, fieldGroups: row.fieldGroups)
  }

  /// Returns everything that changed since the last call.
  public func take() -> ChangeSet {
    var rows: [RowChange] = []
    for (row, previous) in changed {
      if previous.visible == row.visible, previous.archived == row.archived, previous.data == row.data { continue }
      rows.append(RowChange(row: row, previousData: previous.data, previousVisible: previous.visible, previousArchived: previous.archived))
    }
    var persist: PersistDelta?
    if !persistRows.isEmpty || !persistDeleted.isEmpty || persistMeta {
      var out = persistDeleted
      for row in persistRows { out.append(persistRow(row)) }
      persist = PersistDelta(rows: out, syncId: syncId, groups: groups.elements)
    }
    let result = ChangeSet(
      rows: rows, resets: resets.elements, settled: settled, drafts: drafts.elements, coverage: coverageChanged.elements, groups: groupsChanged,
      reload: reloads, persist: persist)
    changed = OrderedDictionary()
    resets.removeAll()
    settled = []
    drafts.removeAll()
    coverageChanged.removeAll()
    groupsChanged = false
    reloads = []
    persistRows.removeAll()
    persistDeleted = []
    persistMeta = false
    return result
  }

  // MARK: Visible state

  private func replay(_ row: RowState, withDraft: Bool, withPreviews: Bool = true) -> (exists: Bool, data: [JSONValue]) {
    var exists = row.base != nil
    var data = row.base ?? row.data
    for transaction in row.transactions ?? [] where withPreviews || transaction.mode != .preview {
      for effect in transaction.effects[row] ?? [] {
        switch effect {
        case .create(let created):
          exists = true
          data = created
        case .delete:
          exists = false
        case .set(let fields):
          if exists { for (field, value) in fields { data[field] = value } }
        }
      }
    }
    if withDraft, exists, let draft = row.draft { for (field, value) in draft { data[field] = value } }
    return (exists, data)
  }

  private func recompute(_ row: RowState) {
    if row.transactions == nil, row.draft == nil {
      if let base = row.base { setVisible(row, base, true) } else { drop(row) }
      return
    }
    let (exists, data) = replay(row, withDraft: true)
    if !exists, row.draft != nil, !(row.transactions?.contains { $0.mode == .preview } ?? false) {
      row.draft = nil
      drafts.insert(row)
    }
    setVisible(row, data, exists)
  }

  /// The single place where visible data changes: keeps indexes, counts and archived flags consistent.
  private func setVisible(_ row: RowState, _ data: [JSONValue], _ visible: Bool) {
    let old = row.data
    let sameData = old == data
    if sameData, row.visible == visible {
      updateArchived(row)
      return
    }
    touch(row)
    let table = row.table
    if !sameData {
      for (field, index) in table.indexes where old[field] != data[field] {
        index.remove(row, old[field])
        index.add(row, data[field])
      }
    }
    if row.visible != visible { table.visibleCount += visible ? 1 : -1 }
    row.data = data
    row.visible = visible
    updateArchived(row)
  }

  private func computeArchived(_ row: RowState) -> Bool {
    guard row.visible else { return false }
    let table = row.table
    if table.archivedAt >= 0, !row.data[table.archivedAt].isNull { return true }
    return table.meta.cascadingParents.contains { relation in
      guard let parentId = row.data[table.meta.fieldIndex[relation.fk]!].stringValue,
        let parent = tableByName[relation.parent]!.rows[parentId], parent.visible
      else { return false }
      return parent.archived
    }
  }

  private func updateArchived(_ row: RowState) {
    let next = computeArchived(row)
    if next == row.archived { return }
    touch(row)
    row.archived = next
    propagateArchived(row)
  }

  private func propagateArchived(_ row: RowState) {
    for child in row.table.meta.cascadingChildren {
      let childTable = tableByName[child.child]!
      for childRow in childTable.bucket(childTable.meta.fieldIndex[child.fk]!, .string(row.id)) { updateArchived(childRow) }
    }
  }

  private func drop(_ row: RowState) {
    if row.visible { setVisible(row, row.data, false) } else { touch(row) }
    let table = row.table
    for (field, index) in table.indexes { index.remove(row, row.data[field]) }
    table.rows[row.id] = nil
  }

  private func newRow(_ table: Table, _ id: String, _ data: [JSONValue], base: [JSONValue]?, revision: Int) -> RowState {
    let row = RowState(table: table, id: id, data: data, base: base, revision: revision, visible: false)
    table.rows[id] = row
    for (field, index) in table.indexes { index.add(row, data[field]) }
    return row
  }

  // MARK: Drafts

  /// Records unsaved field values. Inside an open transaction they are saved when it seals; inside a preview they
  /// apply at once as an update, so the row's own unsaved draft stays out of the preview.
  public func setDraft(_ model: String, _ id: String, _ data: RowData) throws {
    guard let row = get(model, id) else { throw CoreError(.notFound, "Cannot modify deleted \(model) \(id)") }
    if open?.mode == .preview {
      try apply(.update(model: model, id: id, data: data))
      return
    }
    let meta = row.table.meta
    var draft = row.draft ?? OrderedDictionary()
    for (name, value) in data {
      guard let field = meta.fieldIndex[name] else { throw CoreError(.validation, "Unknown field \"\(name)\" on \(meta.name)") }
      if field == 0 { throw CoreError(.validation, "Cannot change the id of \(meta.name)") }
      try assertNotGenerated(meta, name)
      draft[field] = value
    }
    row.draft = draft
    drafts.insert(row)
    open?.draftRows.insert(row)
    recompute(row)
  }

  public func revertDraft(_ model: String, _ id: String) {
    guard let row = tableByName[model]?.rows[id], row.draft != nil else { return }
    row.draft = nil
    drafts.insert(row)
    recompute(row)
  }

  /// Field names with unsaved values.
  public func draftFields(_ row: RowState) -> [String] { row.draft?.keys.map { row.table.meta.fieldNames[$0] } ?? [] }

  /// Includes a row's draft in the open transaction (saved when it seals).
  public func includeDraft(_ model: String, _ id: String) throws {
    guard let open else { throw CoreError(.validation, "No open transaction") }
    if let row = tableByName[model]?.rows[id], row.draft != nil, open.mode != .preview { open.draftRows.insert(row) }
  }

  // MARK: Local transactions

  public var inTransaction: Bool { open != nil }

  public func begin(_ id: String, mode: TransactionMode = .normal, clientId: String? = nil) throws {
    if open != nil { throw CoreError(.validation, "A transaction is already open") }
    let transaction = LocalTransaction(id: id, clientId: clientId ?? self.clientId, mode: mode)
    open = transaction
    pending.append(transaction)
  }

  private func addEffect(_ transaction: LocalTransaction, _ row: RowState, _ effect: Effect) {
    if transaction.effects[row] == nil {
      transaction.effects[row] = [effect]
      if row.transactions == nil { row.transactions = [] }
      row.transactions!.append(transaction)
    } else {
      transaction.effects[row]!.append(effect)
    }
  }

  /// Expands and applies one op to the open transaction. Returns the number of unloaded descendants of a delete.
  @discardableResult
  public func apply(_ operation: WriteOperation) throws -> Int {
    guard let transaction = open else { throw CoreError(.validation, "No open transaction") }
    var touched = OrderedSet<RowState>()
    let unloaded = try expand(transaction, operation, &touched)
    transaction.operations.append(operation)
    for row in touched { recompute(row) }
    return unloaded
  }

  /// `expand` (`spec/replica.md` §4): one op into row effects plus its undo steps.
  private func expand(_ transaction: LocalTransaction, _ operation: WriteOperation, _ touched: inout OrderedSet<RowState>) throws -> Int {
    switch operation {
    case .create(let model, let id, let input):
      let table = try self.table(model)
      var full = input
      full["id"] = .string(id)
      let data = try toRowArray(table.meta, full)
      let existing = table.rows[id]
      if existing?.visible == true { throw CoreError(.conflict, "\(model) \(id) already exists") }
      let row = existing ?? newRow(table, id, data, base: nil, revision: 0)
      addEffect(transaction, row, .create(data))
      touched.insert(row)
      transaction.undo.append(.delete(model: model, id: id))
      return 0
    case .restore(let rows):
      for entry in rows {
        let table = try self.table(entry.model)
        let data = try toRowArray(table.meta, entry.data)
        let id = data[0].stringValue ?? data[0].jsString
        let row = table.rows[id] ?? newRow(table, id, data, base: nil, revision: 0)
        addEffect(transaction, row, .create(data))
        touched.insert(row)
        transaction.undo.append(.delete(model: entry.model, id: id))
      }
      return 0
    case .update(let model, let id, let input):
      let row = try visibleRow(model, id)
      let meta = row.table.meta
      let current = replay(row, withDraft: false).data
      var fields: [(Int, JSONValue)] = []
      var before = RowData()
      var after = RowData()
      for (name, value) in input {
        guard let field = meta.fieldIndex[name] else { throw CoreError(.validation, "Unknown field \"\(name)\" on \(meta.name)") }
        if field == 0 || meta.idFrom?.contains(name) == true { throw CoreError(.validation, "Cannot change key field \"\(name)\" of \(meta.name)") }
        try assertNotGenerated(meta, name)
        fields.append((field, value))
        before[name] = current[field]
        after[name] = value
      }
      addEffect(transaction, row, .set(fields))
      touched.insert(row)
      transaction.undo.append(.update(model: model, id: id, before: before, after: after, silent: false))
      return 0
    case .archive(let model, let id, _, _), .unarchive(let model, let id):
      let row = try visibleRow(model, id)
      let table = row.table
      guard table.meta.archivable else { throw CoreError(.validation, "\(model) is not archivable") }
      let byField = table.meta.fieldIndex["archivedBy"]!
      let current = replay(row, withDraft: false).data
      if case .archive(_, _, let archivedAt, let archivedBy) = operation {
        addEffect(transaction, row, .set([(table.archivedAt, .number(archivedAt)), (byField, archivedBy.map(JSONValue.string) ?? .null)]))
      } else {
        addEffect(transaction, row, .set([(table.archivedAt, .null), (byField, .null)]))
      }
      touched.insert(row)
      if case .number(let previous) = current[table.archivedAt] {
        transaction.undo.append(.archive(model: model, id: id, archivedAt: previous, archivedBy: current[byField].stringValue))
      } else if case .archive = operation {
        transaction.undo.append(.unarchive(model: model, id: id))
      }
      return 0
    case .delete(let model, let id):
      return try expandDelete(transaction, try visibleRow(model, id), &touched)
    }
  }

  private func visibleRow(_ model: String, _ id: String) throws -> RowState {
    guard let row = get(model, id) else { throw CoreError(.notFound, "\(model) \(id) not found") }
    return row
  }

  private func expandDelete(_ transaction: LocalTransaction, _ root: RowState, _ touched: inout OrderedSet<RowState>) throws -> Int {
    var deleted: [RowState] = []
    var seen = Set<RowState>()
    var nulled: [(row: RowState, field: Int, value: String)] = []
    var unloaded = 0
    func visit(_ target: RowState) throws {
      deleted.append(target)
      seen.insert(target)
      for child in target.table.meta.cascadingChildren where !isCovered(child.child, child.fk, .string(target.id)) { unloaded += 1 }
      for childTable in tables {
        for relation in childTable.meta.forward where relation.parent == target.table.name {
          let field = childTable.meta.fieldIndex[relation.fk]!
          for reference in childTable.bucket(field, .string(target.id)) {
            if !reference.visible || seen.contains(reference) { continue }
            if relation.onDelete == .cascade {
              try visit(reference)
            } else if relation.onDelete == .setNull {
              nulled.append((reference, field, target.id))
            } else {
              throw CoreError(
                .restrict, "Cannot delete \(target.table.name) \(target.id): referenced by \(childTable.name).\(relation.fk) (onDelete: restrict)")
            }
          }
        }
      }
    }
    try visit(root)
    // A restore is a create: the database fills generated fields in again.
    let snapshots = deleted.map {
      RestoreRow(model: $0.model, data: withoutGenerated($0.table.meta, toRowObject($0.table.meta, replay($0, withDraft: false).data)))
    }
    for row in deleted {
      if row.draft != nil, transaction.mode != .preview {
        row.draft = nil
        drafts.insert(row)
      }
      addEffect(transaction, row, .delete)
      touched.insert(row)
    }
    for entry in nulled {
      addEffect(transaction, entry.row, .set([(entry.field, .null)]))
      touched.insert(entry.row)
    }
    if unloaded == 0 {
      // Undo runs steps last-first: rows come back before references to them are restored.
      for entry in nulled {
        let name = entry.row.table.meta.fieldNames[entry.field]
        transaction.undo.append(.update(model: entry.row.model, id: entry.row.id, before: [name: .string(entry.value)], after: [name: .null], silent: true))
      }
      transaction.undo.append(.restore(rows: snapshots))
    } else {
      transaction.undoable = false
    }
    return unloaded
  }

  /// Seals the open transaction: unsaved drafts of the rows it touched become update operations. Returns nil
  /// when it has no operations (nothing to send), otherwise the transaction, now in the outbox.
  @discardableResult
  public func seal() throws -> LocalTransaction? {
    guard let transaction = open else { throw CoreError(.validation, "No open transaction") }
    for row in transaction.draftRows {
      guard let draft = row.draft, row.visible else { continue }
      row.draft = nil
      drafts.insert(row)
      let current = replay(row, withDraft: false).data
      var data = RowData()
      for (field, value) in draft where current[field] != value { data[row.table.meta.fieldNames[field]] = value }
      if !data.isEmpty { try apply(.update(model: row.model, id: row.id, data: data)) } else { recompute(row) }
    }
    open = nil
    if transaction.operations.isEmpty {
      remove(transaction)
      return nil
    }
    transaction.sealed = true
    recordUndo(transaction)
    return transaction
  }

  /// Discards the open transaction and reverts its effects (and the drafts of rows it touched).
  public func abort() {
    guard let transaction = open else { return }
    open = nil
    for row in transaction.draftRows where row.draft != nil {
      row.draft = nil
      drafts.insert(row)
    }
    remove(transaction)
    for row in transaction.draftRows { recompute(row) }
  }

  /// begin + apply each op + seal.
  @discardableResult
  public func commit(_ id: String, _ operations: [WriteOperation], mode: TransactionMode = .normal, clientId: String? = nil) throws -> LocalTransaction? {
    try begin(id, mode: mode, clientId: clientId)
    do {
      for operation in operations { try apply(operation) }
    } catch {
      abort()
      throw error
    }
    return try seal()
  }

  private func remove(_ transaction: LocalTransaction) {
    if let index = pending.firstIndex(where: { $0 === transaction }) { pending.remove(at: index) }
    for row in transaction.effects.keys {
      if row.transactions != nil {
        row.transactions!.removeAll { $0 === transaction }
        if row.transactions!.isEmpty { row.transactions = nil }
      }
      recompute(row)
    }
  }

  /// Sealed transactions for the server: everything sealed except previews.
  private var unsettled: [LocalTransaction] { pending.filter { $0.sealed && $0.mode != .preview } }

  /// Sealed transactions not yet confirmed or rejected, in commit order.
  public func outbox() -> [WireTransaction] {
    unsettled.map { WireTransaction(clientId: $0.clientId, clientTransactionId: $0.id, operations: $0.operations, base: $0.base) }
  }

  /// About to send the outbox: every transaction not sent before takes the current sync id as its `base`. Returns
  /// their ids (none while there is no sync id: nothing is sent before the first bootstrap).
  public func stampBases() -> [String] {
    guard let syncId else { return [] }
    var stamped: [String] = []
    for transaction in unsettled where transaction.base == nil {
      transaction.base = syncId
      stamped.append(transaction.id)
    }
    return stamped
  }

  /// The server refused, unapplied, the request that first sent these transactions: they count as never sent.
  public func unstampBases(_ transactionIds: [String]) {
    let ids = Set(transactionIds)
    for transaction in unsettled where ids.contains(transaction.id) { transaction.base = nil }
  }

  public var pendingCount: Int { unsettled.count }

  public func isPending(_ transactionId: String) -> Bool { unsettled.contains { $0.id == transactionId } }

  /// Removes a sealed preview and its effects; rows only it created are gone, the others show their server state again.
  public func discardPreview(_ transactionId: String) {
    if let transaction = pending.first(where: { $0.id == transactionId && $0.mode == .preview }) { remove(transaction) }
  }

  // MARK: Undo / redo

  private func recordUndo(_ transaction: LocalTransaction) {
    if transaction.mode == .replay || transaction.mode == .preview || transaction.undo.isEmpty || !transaction.undoable { return }
    if transaction.mode == .normal, let group = undoGroupEntry {
      group.transactionIds.insert(transaction.id)
      group.steps.append(contentsOf: transaction.undo)
      return
    }
    let entry = UndoEntry(transactionIds: [transaction.id], steps: transaction.undo)
    if transaction.mode == .undo {
      redoStack.append(entry)
    } else {
      undoStack.append(entry)
      if undoStack.count > undoLimit { undoStack.removeFirst() }
      if transaction.mode == .normal { redoStack.removeAll() }
    }
  }

  @discardableResult
  public func beginUndoGroup() -> Bool {
    if undoGroupEntry != nil { return false }
    undoGroupEntry = UndoEntry(transactionIds: [], steps: [])
    return true
  }

  public func endUndoGroup() {
    let entry = undoGroupEntry
    undoGroupEntry = nil
    if let entry, !entry.steps.isEmpty {
      undoStack.append(entry)
      redoStack.removeAll()
    }
  }

  public var canUndo: Bool { !undoStack.isEmpty }
  public var canRedo: Bool { !redoStack.isEmpty }

  /// Commits the inverse of the last undo entry as transaction `transactionId`. Nil when there is nothing to undo.
  public func undo(_ transactionId: String) throws -> (transaction: LocalTransaction?, skipped: [SkippedField])? {
    guard let entry = undoStack.popLast() else { return nil }
    return try invert(entry, transactionId, .undo)
  }

  public func redo(_ transactionId: String) throws -> (transaction: LocalTransaction?, skipped: [SkippedField])? {
    guard let entry = redoStack.popLast() else { return nil }
    return try invert(entry, transactionId, .redo)
  }

  private func invert(_ entry: UndoEntry, _ transactionId: String, _ mode: TransactionMode) throws -> (transaction: LocalTransaction?, skipped: [SkippedField]) {
    var skipped: [SkippedField] = []
    var operations: [WriteOperation] = []
    for step in entry.steps.reversed() {
      switch step {
      case .update(let model, let id, let before, let after, let silent):
        guard let row = get(model, id) else {
          if !silent { skipped.append(SkippedField(model: model, id: id, field: "*")) }
          continue
        }
        // A preview is not a change by someone else: compare with what the row shows without previews.
        let current = row.transactions?.contains { $0.mode == .preview } == true ? replay(row, withDraft: true, withPreviews: false).data : row.data
        var data = RowData()
        for (name, value) in after {
          if current[row.table.meta.fieldIndex[name]!] == value {
            data[name] = before[name] ?? .null
          } else if !silent {
            skipped.append(SkippedField(model: model, id: id, field: name))
          }
        }
        if !data.isEmpty { operations.append(.update(model: model, id: id, data: data)) }
      case .delete(let model, let id):
        if get(model, id) != nil { operations.append(.delete(model: model, id: id)) }
      case .restore(let rows):
        let missing = rows.filter { get($0.model, $0.data["id"]?.stringValue ?? "") == nil }
        if !missing.isEmpty { operations.append(.restore(rows: missing)) }
      case .unarchive(let model, let id):
        if get(model, id) != nil {
          operations.append(.unarchive(model: model, id: id))
        } else {
          skipped.append(SkippedField(model: model, id: id, field: "archivedAt"))
        }
      case .archive(let model, let id, let archivedAt, let archivedBy):
        if get(model, id) != nil { operations.append(.archive(model: model, id: id, archivedAt: archivedAt, archivedBy: archivedBy)) }
      }
    }
    // Each op is applied against the state left by the previous ones, so a cascade that already removed a row is skipped.
    try begin(transactionId, mode: mode)
    do {
      for operation in operations {
        if let model = operation.model, let id = operation.id, get(model, id) == nil {
          if case .create = operation {} else { continue }
        }
        try apply(operation)
      }
    } catch {
      abort()
      throw error
    }
    return (try seal(), skipped)
  }

  private func dropUndo(for transactionId: String) {
    undoStack.removeAll { $0.transactionIds.contains(transactionId) }
    redoStack.removeAll { $0.transactionIds.contains(transactionId) }
  }

  // MARK: Coverage (lazy models)

  /// Whether rows of the model arrive only through loads: a lazy model, or any model of a lazy replica (never of an
  /// `.all` one).
  public func isLazy(_ meta: ModelMeta) -> Bool {
    switch load {
    case .schema: meta.load == .lazy
    case .lazy: true
    case .all: false
    }
  }

  /// What a read of `(model, field = key)` loads: itself when `field` is a load key of a lazy model, else the
  /// whole model (`field` nil). Nil for eager models: their rows are all on the device.
  public func coverage(of meta: ModelMeta, field: String?, key: JSONValue) -> LoadKey? {
    guard isLazy(meta) else { return nil }
    if let field, meta.loadKeys.contains(field) { return LoadKey(model: meta.name, field: field, key: key) }
    return .model(meta.name)
  }

  public func isCovered(_ model: String, _ field: String?, _ key: JSONValue) -> Bool {
    guard let meta = tableByName[model]?.meta, let coverage = coverage(of: meta, field: field, key: key) else { return true }
    return covered[LoadKey.model(model).coverageKey] != nil || covered[coverage.coverageKey] != nil
  }

  /// Records that every row of `(model, field = key)` the viewer may see is present locally; no eviction removes it.
  public func markCovered(_ model: String, _ field: String?, _ key: JSONValue) {
    cover(LoadKey(model: model, field: field, key: key), holder: nil)
  }

  private func cover(_ load: LoadKey, holder: Int?) {
    let coverageKey = load.coverageKey
    if covered[coverageKey] == nil {
      covered[coverageKey] = load
      coverageChanged.insert(coverageKey)
    }
    guard trackLoads else { return }
    guard let holder else {
      permanent.insert(coverageKey)
      keyHolders[coverageKey] = nil
      return
    }
    if permanent.contains(coverageKey) { return }
    loads[holder]?.keys.insert(coverageKey)
    keyHolders[coverageKey, default: []].insert(holder)
  }

  /// The loads that are complete for a model.
  public func coveredLoads(_ model: String) -> [LoadKey] { covered.values.filter { $0.model == model } }

  /// What reloading a lazy model asks for: its coverage, and by id every held row no coverage includes.
  public func reloadLoads(_ model: String) throws -> [LoadKey] {
    var loads = coveredLoads(model)
    let table = try self.table(model)
    for row in table.rows.values {
      if let base = row.base, !coversRow(table, base) { loads.append(LoadKey(model: model, field: "id", key: .string(row.id))) }
    }
    return loads
  }

  private func dropCoverage() {
    for key in covered.keys { coverageChanged.insert(key) }
    covered = OrderedDictionary()
    permanent = []
    keyHolders = [:]
  }

  /// Whether a covered load includes this row (by whole model, or by the value of one of its load keys).
  private func coversRow(_ table: Table, _ data: [JSONValue]) -> Bool {
    !covered.isEmpty && rowCoverageKeys(table, data).contains { covered[$0] != nil }
  }

  // MARK: Eviction (`trackLoads`)

  /// Rows held in memory, visible or not.
  public var rowCount: Int { tables.reduce(0) { $0 + $1.rows.count } }

  /// The tracked load, while it hasn't been evicted.
  public func trackedLoad(_ id: Int) -> TrackedLoad? { loads[id] }

  /// Marks a tracked load as just used.
  public func touchLoad(_ id: Int) {
    guard loads[id] != nil else { return }
    usage += 1
    loads[id]!.lastUsed = usage
  }

  /// Marks the tracked loads that completed the coverage a read of `(model, field = key)` needs as just used.
  public func touchCoverage(_ model: String, _ field: String?, _ key: JSONValue) {
    guard !loads.isEmpty, let meta = tableByName[model]?.meta, let coverage = coverage(of: meta, field: field, key: key) else { return }
    touch(holdersOf: Set([coverage.coverageKey, LoadKey.model(model).coverageKey]), rows: [])
  }

  /// Marks the tracked loads that hold the row (they delivered it, or completed a coverage that includes it) as just used.
  public func touchRow(_ row: RowState) {
    guard !loads.isEmpty else { return }
    touch(holdersOf: rowCoverageKeys(row.table, row.data), rows: rowHolders[row] ?? [])
  }

  private func touch(holdersOf coverageKeys: some Sequence<String>, rows holders: Set<Int>) {
    usage += 1
    var ids = holders
    for coverageKey in coverageKeys { ids.formUnion(keyHolders[coverageKey] ?? []) }
    for id in ids { loads[id]?.lastUsed = usage }
  }

  /// The tracked loads whose eviction could remove the row: they delivered it, or completed a coverage that includes it.
  public func loadsHolding(_ row: RowState) -> Set<Int> {
    var ids = rowHolders[row] ?? []
    for coverageKey in rowCoverageKeys(row.table, row.data) { ids.formUnion(keyHolders[coverageKey] ?? []) }
    return ids
  }

  /// Drops least recently used loads, one at a time, until at most `maxRows` rows are held, skipping those `keep`
  /// returns true for. A dropped load's coverage goes (unless another load or a bootstrap completed it too), and with
  /// it its rows, except rows that a remaining coverage or load still holds, rows of eager models (unless every model
  /// is lazy), and rows with pending writes or unsaved drafts. Returns the ids of the dropped loads.
  public func evict(maxRows: Int, keep: (TrackedLoad) -> Bool) -> [Int] {
    var evicted: [Int] = []
    guard rowCount > maxRows else { return evicted }
    for load in loads.values.sorted(by: { $0.lastUsed < $1.lastUsed }) where !keep(load) {
      dropLoad(load)
      evicted.append(load.id)
      if rowCount <= maxRows { break }
    }
    return evicted
  }

  private func dropLoad(_ load: TrackedLoad) {
    loads[load.id] = nil
    var candidates = OrderedSet<RowState>()
    for row in load.rows {
      rowHolders[row]?.remove(load.id)
      if rowHolders[row]?.isEmpty == true { rowHolders[row] = nil }
      candidates.insert(row)
    }
    for coverageKey in load.keys {
      keyHolders[coverageKey]?.remove(load.id)
      if keyHolders[coverageKey]?.isEmpty == false { continue }
      keyHolders[coverageKey] = nil
      guard let coverage = covered[coverageKey], !permanent.contains(coverageKey) else { continue }
      covered[coverageKey] = nil
      coverageChanged.insert(coverageKey)
      let table = tableByName[coverage.model]!
      if let field = coverage.field {
        if field == "id" {
          if let row = table.rows[coverage.key.stringValue ?? coverage.key.jsString] { candidates.insert(row) }
        } else {
          for row in table.bucket(field, coverage.key) { candidates.insert(row) }
        }
      } else {
        for row in table.rows.values { candidates.insert(row) }
      }
    }
    for row in candidates {
      let table = row.table
      if table.rows[row.id] !== row || rowHolders[row] != nil || !isLazy(table.meta) { continue }
      if row.transactions != nil || row.draft != nil || coversRow(table, row.data) { continue }
      drop(row)
      persistDeleted.append(PersistRow(model: table.name, id: row.id, row: nil, revision: 0, groups: nil))
    }
  }

  private func recordLoad(into existing: Int?) -> Int {
    usage += 1
    if let existing, loads[existing] != nil {
      loads[existing]!.lastUsed = usage
      return existing
    }
    let id = nextLoadId
    nextLoadId += 1
    loads[id] = TrackedLoad(id: id, lastUsed: usage)
    return id
  }

  private func hold(_ row: RowState?, in load: Int) {
    guard let row, loads[load]?.rows.contains(row) == false else { return }
    loads[load]!.rows.insert(row)
    rowHolders[row, default: []].insert(load)
  }

  /// A load was requested; upserts of rows it may cover are kept aside until `finishLoad`. Returns the ticket to
  /// finish it with.
  public func beginLoad() -> Int {
    loadsInFlight += 1
    return serverClock
  }

  /// The answer to a load (`result`, with the requested load keys in its `covered`), or nil when it failed. Marks its
  /// load keys covered, applies its rows (a load's rows are always kept), then applies again the upserts ignored
  /// meanwhile, which the new coverage may include. Held rows of a key it completes that it doesn't hold, and that
  /// the server last sent before the load was asked (`ticket`), left that key or the viewer's reach: they are
  /// dropped. With `trackLoads`, returns the id of the tracked load it recorded (`into`: add to that one while it exists).
  @discardableResult
  public func finishLoad(_ ticket: Int, _ result: LoadResult?, into: Int? = nil) -> Int? {
    var tracked: Int?
    if let result {
      serverClock += 1
      let record = trackLoads ? recordLoad(into: into) : nil
      for load in result.covered { cover(load, holder: record) }
      var answered = Set<RowState>()
      for action in result.actions {
        receiveAction(action, filter: false)
        guard case .upsert(let model, let id, _, _, _, _) = action, let row = tableByName[model]?.rows[id] else { continue }
        answered.insert(row)
        if let record { hold(row, in: record) }
      }
      for load in result.covered { dropMissing(load, answered: answered, ticket: ticket) }
      let ignored = ignoredUpserts
      ignoredUpserts = []
      for action in ignored { receiveAction(action, filter: true) }
      if let record, let load = loads[record], load.keys.isEmpty, load.rows.isEmpty { loads[record] = nil } else { tracked = record }
    }
    loadsInFlight = max(0, loadsInFlight - 1)
    if loadsInFlight == 0 { ignoredUpserts = [] }
    return tracked.flatMap { loads[$0] != nil ? $0 : nil }
  }

  private func dropMissing(_ load: LoadKey, answered: Set<RowState>, ticket: Int) {
    guard let table = tableByName[load.model] else { return }
    var field = -1
    if let name = load.field {
      guard let index = table.meta.fieldIndex[name] else { return }
      field = index
    }
    let candidates: [RowState]
    if field == -1 {
      candidates = Array(table.rows.values)
    } else if field == 0 {
      candidates = table.rows[load.key.stringValue ?? load.key.jsString].map { [$0] } ?? []
    } else {
      candidates = table.bucket(field, load.key) + table.rows.values.filter { $0.transactions != nil }
    }
    for row in candidates {
      guard let base = row.base, row.stamp <= ticket, !answered.contains(row) else { continue }
      if field != -1, base[field] != load.key { continue }
      row.base = nil
      row.revision = 0
      persist(row)
      recompute(row)
    }
  }

  // MARK: Server input

  /// Bulk rows from a bootstrap or local storage: `[...fields, revision, groups]`, then `fieldGroups` for models
  /// with restricted fields. Existing rows update only when `revision` is newer, or with the same revision when
  /// the restricted fields they reveal changed.
  public func ingest(_ model: String, _ rows: [WireRow], persist shouldPersist: Bool = true) {
    guard let table = tableByName[model] else { return }
    let width = table.meta.fieldNames.count
    serverClock += 1
    var added = false
    for wire in rows {
      var data = Array(wire.prefix(width))
      let revision = wire.count > width ? wire[width].intValue ?? 1 : 1
      let groups: [String]? = wire.count > width + 1 ? wire[width + 1].arrayValue?.compactMap(\.stringValue) : nil
      let rowFieldGroups = wire.count > width + 2 ? fieldGroups(wire[width + 2]) : nil
      hideRestricted(table.meta, &data, rowFieldGroups)
      let id = data[0].stringValue ?? data[0].jsString
      if let existing = table.rows[id] {
        if applyServer(existing, data, revision) {
          existing.groups = groups
          existing.fieldGroups = rowFieldGroups
          if shouldPersist { persist(existing) }
          recompute(existing)
        } else if revision == existing.revision, groups != nil {
          existing.groups = groups
          redeliver(existing, data, rowFieldGroups)
          if shouldPersist { persist(existing) }
        }
        continue
      }
      if superseded(model, id, revision) { continue }
      let row = newRow(table, id, data, base: data, revision: revision)
      row.groups = groups
      row.fieldGroups = rowFieldGroups
      sighted(row)
      row.visible = true
      table.visibleCount += 1
      added = true
      if shouldPersist { persist(row) }
      if table.archivedAt >= 0 || !table.meta.cascadingParents.isEmpty, computeArchived(row) {
        row.archived = false
        updateArchived(row)
      }
      archiveChildren(row)
    }
    if added { resets.insert(model) }
  }

  /// A newly arrived parent may archive children that arrived before it.
  private func archiveChildren(_ row: RowState) {
    if row.archived { propagateArchived(row) }
  }

  /// A row re-delivered with its revision: the restricted fields it reveals may have changed.
  private func redeliver(_ row: RowState, _ data: [JSONValue], _ rowFieldGroups: FieldGroups?) {
    guard let rowFieldGroups, row.base != nil else { return }
    let changed = Set(rowFieldGroups.keys) != Set((row.fieldGroups ?? [:]).keys)
    row.fieldGroups = rowFieldGroups
    if !changed { return }
    row.base = data
    recompute(row)
  }

  /// Whether a server delete or move of an unknown row supersedes this copy of it.
  private func superseded(_ model: String, _ id: String, _ revision: Int) -> Bool {
    let key = "\(model):\(id)"
    if let tombstone = tombstones[key], tombstone >= revision { return true }
    if let moved = moves[key], moved > revision { return true }
    return false
  }

  /// Marks a row the server sent; returns whether a replacing reload sees it for the first time (its copy wins
  /// whatever the revisions).
  @discardableResult
  private func sighted(_ row: RowState) -> Bool {
    let table = row.table
    let replace = table.replacing != 0 && table.replacing == table.generation && row.seen != table.generation
    row.seen = table.generation
    row.stamp = serverClock
    return replace
  }

  private func applyServer(_ row: RowState, _ data: [JSONValue]?, _ revision: Int) -> Bool {
    let replace = sighted(row)
    if !replace, revision <= row.revision { return false }
    row.revision = revision
    row.base = data
    return true
  }

  public func receive(_ packet: SyncPacket) {
    serverClock += 1
    var covered = packet.covered.isEmpty
    for action in packet.actions {
      if !covered, !action.isGroups {
        covered = true
        for load in packet.covered { markCovered(load.model, load.field, load.key) }
      }
      receiveAction(action, filter: true)
    }
    if !covered { for load in packet.covered { markCovered(load.model, load.field, load.key) } }
    for id in packet.confirmed { settle(id, nil) }
    for rejection in packet.rejected { settle(rejection.clientTransactionId, rejection) }
    if let id = packet.syncId, id != syncId {
      syncId = id
      persistMeta = true
    }
  }

  /// `filter`: an upsert of a lazy model's row this replica doesn't hold is kept only when a covered load includes it.
  private func receiveAction(_ action: SyncAction, filter: Bool) {
    switch action {
    case .groups(let add, let remove):
      for group in add { groups.insert(group) }
      for group in remove { groups.remove(group) }
      persistMeta = true
      if !remove.isEmpty {
        evictUnreachable()
        hideUnreachableFields()
        pruneIgnoredUpserts()
      }
      // New groups can add rows to lazily loaded collections, so their coverage is no longer complete.
      if !add.isEmpty || !remove.isEmpty {
        dropCoverage()
        groupsChanged = true
      }
    case .invalidate(let model):
      reloads.append(model)
    case .upsert(let model, let id, let revision, let row, let actionGroups, let actionFieldGroups):
      guard let table = tableByName[model] else { return }
      if let tombstone = tombstones["\(model):\(id)"], tombstone >= revision { return }
      var data = row
      hideRestricted(table.meta, &data, actionFieldGroups)
      guard let existing = table.rows[id] else {
        if superseded(model, id, revision) { return }
        if filter, isLazy(table.meta), !coversRow(table, data) {
          if loadsInFlight > 0 { ignoredUpserts.append(action) }
          return
        }
        let created = newRow(table, id, data, base: data, revision: revision)
        created.groups = actionGroups
        created.fieldGroups = actionFieldGroups
        sighted(created)
        persist(created)
        setVisible(created, data, true)
        archiveChildren(created)
        return
      }
      if applyServer(existing, data, revision) {
        if let actionGroups { existing.groups = actionGroups }
        existing.fieldGroups = actionFieldGroups
        persist(existing)
        recompute(existing)
      } else if revision == existing.revision, let actionGroups {
        // Same revision re-delivered through another group (e.g. a newly granted one).
        existing.groups = actionGroups
        redeliver(existing, data, actionFieldGroups)
        persist(existing)
      }
    case .delete(let model, let id, let revision, let moved):
      guard let table = tableByName[model] else { return }
      let row = table.rows[id]
      if moved {
        moves["\(model):\(id)"] = max(revision, moves["\(model):\(id)"] ?? 0)
        if let row, revision > row.revision {
          row.base = nil
          row.revision = revision
          persist(row)
          recompute(row)
        }
        return
      }
      let key = "\(model):\(id)"
      tombstones[key] = max(revision, tombstones[key] ?? 0)
      if let row {
        serverDelete(row, revision)
      } else {
        persistDeleted.append(PersistRow(model: model, id: id, row: nil, revision: revision, groups: nil))
      }
    }
  }

  private func serverDelete(_ row: RowState, _ revision: Int) {
    row.base = nil
    row.revision = max(row.revision, revision)
    persist(row)
    for child in row.table.meta.cascadingChildren {
      let childTable = tableByName[child.child]!
      for childRow in childTable.bucket(childTable.meta.fieldIndex[child.fk]!, .string(row.id)) {
        let key = "\(child.child):\(childRow.id)"
        tombstones[key] = max(revision, childRow.revision, tombstones[key] ?? 0)
        serverDelete(childRow, revision)
      }
    }
    recompute(row)
  }

  /// Drops rows whose groups no longer intersect the viewer's (demotion, removal) and rejects their pending writes.
  private func evictUnreachable() {
    for table in tables {
      for row in table.rows.values {
        guard let rowGroups = row.groups, row.base != nil else { continue }
        if rowGroups.contains(where: groups.contains) { continue }
        // Eviction is not a server delete: a later re-delivery with the same revision must apply.
        row.base = nil
        row.revision = 0
        persist(row)
        // A sent transaction may already be applied: the server's answer settles it.
        for transaction in row.transactions ?? [] where transaction.sealed && transaction.base == nil && transaction.mode != .preview {
          settle(
            transaction.id, TransactionRejection(clientTransactionId: transaction.id, code: "AccessLost", message: "Lost access to \(table.name) \(row.id)"))
        }
        recompute(row)
      }
    }
  }

  /// Upserts kept aside for loads in flight reach the viewer only through the groups it still holds.
  private func pruneIgnoredUpserts() {
    ignoredUpserts = ignoredUpserts.compactMap { action in
      guard case .upsert(let model, let id, let revision, let row, let actionGroups, let actionFieldGroups) = action else { return action }
      if let actionGroups, !actionGroups.contains(where: groups.contains) { return nil }
      guard let actionFieldGroups else { return action }
      var kept = FieldGroups()
      for (field, fieldGroups) in actionFieldGroups {
        let held = fieldGroups.filter(groups.contains)
        if !held.isEmpty { kept[field] = held }
      }
      return .upsert(model: model, id: id, revision: revision, row: row, groups: actionGroups, fieldGroups: kept)
    }
  }

  /// Hides restricted fields the viewer read only through groups it lost.
  private func hideUnreachableFields() {
    for table in tables where !table.meta.restrictedFields.isEmpty {
      for row in table.rows.values {
        guard let rowFieldGroups = row.fieldGroups, var base = row.base else { continue }
        var kept = FieldGroups()
        var hidden = false
        for (field, fieldGroups) in rowFieldGroups {
          let held = fieldGroups.filter(groups.contains)
          if held.isEmpty { hidden = true } else { kept[field] = held }
        }
        if !hidden { continue }
        row.fieldGroups = kept
        hideRestricted(table.meta, &base, kept)
        row.base = base
        persist(row)
        recompute(row)
      }
    }
  }

  private func settle(_ transactionId: String, _ rejection: TransactionRejection?) {
    guard let transaction = unsettled.first(where: { $0.id == transactionId }) else { return }
    remove(transaction)
    if rejection != nil { dropUndo(for: transactionId) }
    settled.append(Settled(transactionId: transactionId, rejection: rejection))
  }

  /// Starts re-fetching a model after `invalidate`; rows the reload doesn't see are dropped by `finishReload`. With
  /// `replace` (the server can't catch this replica up, and may have been restored from a backup), the first copy of
  /// each row the reload sees replaces the held one whatever their revisions, and the model's deletes and moves are
  /// forgotten.
  public func startReload(_ model: String, replace: Bool = false) throws -> Int {
    let table = try self.table(model)
    table.generation += 1
    if replace {
      table.replacing = table.generation
      let prefix = "\(model):"
      tombstones = tombstones.filter { !$0.key.hasPrefix(prefix) }
      moves = moves.filter { !$0.key.hasPrefix(prefix) }
    }
    return table.generation
  }

  public func finishReload(_ model: String, _ generation: Int) throws {
    let table = try self.table(model)
    guard table.generation == generation else { return }
    table.replacing = 0
    for row in table.rows.values {
      if row.base == nil || row.seen == generation { continue }
      row.base = nil
      row.revision = 0
      persist(row)
      recompute(row)
    }
  }

  // MARK: Persistence

  /// Restores persisted state: rows, groups, sync id, then the outbox (re-expanded against the loaded rows).
  public func load(_ state: ReplicaSnapshot) {
    for table in tables {
      if let rows = state.rows[table.name], !rows.isEmpty { ingest(table.name, rows, persist: false) }
    }
    for group in state.groups { groups.insert(group) }
    syncId = state.syncId
    for wire in state.outbox {
      let transaction: LocalTransaction?
      do {
        transaction = try commit(wire.clientTransactionId, wire.operations, mode: .replay, clientId: wire.clientId)
      } catch {
        // An op that no longer applies locally (e.g. its row is gone) is still sent; the server decides.
        try? begin(wire.clientTransactionId, mode: .replay, clientId: wire.clientId)
        for operation in wire.operations {
          do { try apply(operation) } catch { open!.operations.append(operation) }
        }
        transaction = try? seal()
      }
      transaction?.base = wire.base
    }
  }

  /// Forgets everything (sign-out, or the server reports another viewer): rows, pending transactions (settled as
  /// `AccessLost`), drafts, undo history, groups, sync id, tombstones and coverage. Emits the removals.
  public func clear() {
    if open != nil { abort() }
    for table in tables {
      for row in table.rows.values { drop(row) }
    }
    let cleared = pending
    pending = []
    for transaction in cleared where transaction.mode != .preview {
      settled.append(
        Settled(
          transactionId: transaction.id,
          rejection: TransactionRejection(clientTransactionId: transaction.id, code: "AccessLost", message: "local data was cleared")))
    }
    undoStack = []
    redoStack = []
    undoGroupEntry = nil
    groups.removeAll()
    syncId = nil
    tombstones = [:]
    moves = [:]
    dropCoverage()
    loads = [:]
    rowHolders = [:]
    ignoredUpserts = []
    persistRows.removeAll()
    persistDeleted = []
    persistMeta = false
  }

  /// Every server-confirmed row (a full storage dump).
  public func snapshot() -> [PersistRow] {
    var out: [PersistRow] = []
    for table in tables {
      for (_, row) in table.rows where row.base != nil { out.append(persistRow(row)) }
    }
    return out
  }

  /// Unsaved draft values of a row, field name → value, in the order they were set.
  public func draft(of row: RowState) -> RowData? {
    guard let draft = row.draft else { return nil }
    var out = RowData()
    for (field, value) in draft { out[row.table.meta.fieldNames[field]] = value }
    return out
  }
}

extension SyncAction {
  var isGroups: Bool { if case .groups = self { true } else { false } }
}

/// Hides (null) the restricted fields `fieldGroups` doesn't list; without `fieldGroups` the row is as sent.
private func hideRestricted(_ meta: ModelMeta, _ data: inout [JSONValue], _ fieldGroups: FieldGroups?) {
  guard let fieldGroups else { return }
  for field in meta.restrictedFields where fieldGroups[field]?.isEmpty ?? true { data[meta.fieldIndex[field]!] = .null }
}

public func coverageKey(_ model: String, _ field: String?, _ key: JSONValue) -> String {
  LoadKey(model: model, field: field, key: key).coverageKey
}

/// The coverage keys that include a row: its whole model, and the value of each of its load keys.
private func rowCoverageKeys(_ table: Table, _ data: [JSONValue]) -> [String] {
  var keys = [LoadKey.model(table.name).coverageKey]
  for field in table.meta.loadKeys {
    let value = data[table.meta.fieldIndex[field]!]
    if !value.isNull { keys.append(LoadKey(model: table.name, field: field, key: value).coverageKey) }
  }
  return keys
}
