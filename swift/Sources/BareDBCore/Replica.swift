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
  /// Effectively archived: its own `archivedAt` is set, or its owner (transitively) is archived.
  public internal(set) var archived = false
  /// Reserved for the shell. The core never reads it.
  public var slot: AnyObject?
  var transactions: [LocalTransaction]?
  var draft: OrderedDictionary<Int, JSONValue>?
  /// Generation of the last model reload that saw this row.
  var seen = 0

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
  public var hasPendingWrites: Bool { transactions?.contains { $0.sealed } ?? false }

  public subscript(field: String) -> JSONValue? { table.meta.fieldIndex[field].map { data[$0] } }

  public static func == (a: RowState, b: RowState) -> Bool { a === b }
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
  public func bucket(_ field: Int, _ key: JSONValue) -> [RowState] { ensureIndex(field).buckets[key]?.elements ?? [] }

  public func bucket(_ field: String, _ key: JSONValue) -> [RowState] {
    guard let i = meta.fieldIndex[field] else { return [] }
    return bucket(i, key)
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

public enum TransactionMode: String, Sendable {
  case normal, undo, redo, replay
}

public final class LocalTransaction {
  public let id: String
  public internal(set) var operations: [WriteOperation] = []
  var effects = OrderedDictionary<RowState, [Effect]>()
  /// Inverse steps in application order (undo applies them from the last to the first).
  var undo: [UndoStep] = []
  var draftRows = OrderedSet<RowState>()
  public let mode: TransactionMode
  public internal(set) var undoable = true
  public internal(set) var sealed = false

  init(id: String, mode: TransactionMode) {
    self.id = id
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
  public let prevData: [JSONValue]
  public let prevVisible: Bool
  public let prevArchived: Bool
}

public struct PersistRow: Sendable, Hashable {
  public let model: String
  public let id: String
  /// Server-confirmed row, or nil when the row is gone.
  public let row: [JSONValue]?
  public let revision: Int
  public let groups: [String]?

  public init(model: String, id: String, row: [JSONValue]?, revision: Int, groups: [String]?) {
    self.model = model
    self.id = id
    self.row = row
    self.revision = revision
    self.groups = groups
  }
}

public struct PersistDelta: Sendable {
  public let rows: [PersistRow]
  public let syncId: String?
  public let groups: [String]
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
  public let coverage: [String]
  /// Models the server invalidated: re-fetch them (`startReload` … `finishReload`).
  public let reload: [String]
  public let persist: PersistDelta?

  public var isEmpty: Bool { rows.isEmpty && resets.isEmpty && settled.isEmpty && drafts.isEmpty && coverage.isEmpty && reload.isEmpty && persist == nil }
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

private struct Prev {
  let data: [JSONValue]
  let visible: Bool
  let archived: Bool
}

// MARK: - Replica

/// The client-side replica as a pure state machine (`spec/replica.md`). No IO, timers, concurrency or
/// reactivity: shells feed it local transactions and server packets and apply the returned change sets.
/// Not thread-safe; confine it to one actor.
public final class Replica {
  public let schema: Schema
  public let clientId: String
  public let tables: [Table]
  private let tableByName: [String: Table]
  public private(set) var groups = OrderedSet<String>()
  public private(set) var syncId: String?
  private var pending: [LocalTransaction] = []
  private var open: LocalTransaction?
  private var tombstones: [String: Int] = [:]
  private var covered = Set<String>()
  private var undoStack: [UndoEntry] = []
  private var redoStack: [UndoEntry] = []
  private var undoGroupEntry: UndoEntry?
  private let undoLimit: Int

  private var changed = OrderedDictionary<RowState, Prev>()
  private var resets = OrderedSet<String>()
  private var settled: [Settled] = []
  private var drafts = OrderedSet<RowState>()
  private var coverageChanged = OrderedSet<String>()
  private var reloads: [String] = []
  private var persistRows = OrderedSet<RowState>()
  private var persistDeleted: [PersistRow] = []
  private var persistMeta = false

  public init(schema: Schema, clientId: String, undoLimit: Int = 100) {
    self.schema = schema
    self.clientId = clientId
    self.undoLimit = undoLimit
    tables = schema.models.map(Table.init(meta:))
    var byName: [String: Table] = [:]
    for t in tables { byName[t.name] = t }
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
    if changed[row] == nil { changed[row] = Prev(data: row.data, visible: row.visible, archived: row.archived) }
  }

  private func persist(_ row: RowState) { persistRows.insert(row) }

  /// Returns everything that changed since the last call.
  public func take() -> ChangeSet {
    var rows: [RowChange] = []
    for (row, prev) in changed {
      if prev.visible == row.visible, prev.archived == row.archived, prev.data == row.data { continue }
      rows.append(RowChange(row: row, prevData: prev.data, prevVisible: prev.visible, prevArchived: prev.archived))
    }
    var persist: PersistDelta?
    if !persistRows.isEmpty || !persistDeleted.isEmpty || persistMeta {
      var out = persistDeleted
      for row in persistRows { out.append(PersistRow(model: row.model, id: row.id, row: row.base, revision: row.revision, groups: row.groups)) }
      persist = PersistDelta(rows: out, syncId: syncId, groups: groups.elements)
    }
    let result = ChangeSet(
      rows: rows, resets: resets.elements, settled: settled, drafts: drafts.elements, coverage: coverageChanged.elements, reload: reloads, persist: persist)
    changed = OrderedDictionary()
    resets.removeAll()
    settled = []
    drafts.removeAll()
    coverageChanged.removeAll()
    reloads = []
    persistRows.removeAll()
    persistDeleted = []
    persistMeta = false
    return result
  }

  // MARK: Visible state

  private func replay(_ row: RowState, withDraft: Bool) -> (exists: Bool, data: [JSONValue]) {
    var exists = row.base != nil
    var data = row.base ?? row.data
    if let transactions = row.transactions {
      for tx in transactions {
        for effect in tx.effects[row] ?? [] {
          switch effect {
          case .create(let d):
            exists = true
            data = d
          case .delete:
            exists = false
          case .set(let fields):
            if exists { for (f, v) in fields { data[f] = v } }
          }
        }
      }
    }
    if withDraft, exists, let draft = row.draft { for (f, v) in draft { data[f] = v } }
    return (exists, data)
  }

  private func recompute(_ row: RowState) {
    if row.transactions == nil, row.draft == nil {
      if let base = row.base { setVisible(row, base, true) } else { drop(row) }
      return
    }
    let (exists, data) = replay(row, withDraft: true)
    if !exists, row.draft != nil {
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
    guard let owner = table.meta.owner, let parentId = row.data[table.meta.fieldIndex[owner.fk]!].stringValue else { return false }
    guard let parent = tableByName[owner.parent]!.rows[parentId], parent.visible else { return false }
    return parent.archived
  }

  private func updateArchived(_ row: RowState) {
    let next = computeArchived(row)
    if next == row.archived { return }
    touch(row)
    row.archived = next
    propagateArchived(row)
  }

  private func propagateArchived(_ row: RowState) {
    for child in row.table.meta.ownedChildren {
      let childTable = tableByName[child.child]!
      for c in childTable.bucket(childTable.meta.fieldIndex[child.fk]!, .string(row.id)) { updateArchived(c) }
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

  /// Records unsaved field values. Inside an open transaction they are saved when it seals.
  public func setDraft(_ model: String, _ id: String, _ data: RowData) throws {
    guard let row = get(model, id) else { throw CoreError(.notFound, "Cannot modify deleted \(model) \(id)") }
    let meta = row.table.meta
    if row.draft == nil { row.draft = OrderedDictionary() }
    for (name, value) in data {
      guard let field = meta.fieldIndex[name] else { throw CoreError(.validation, "Unknown field \"\(name)\" on \(meta.name)") }
      if field == 0 { throw CoreError(.validation, "Cannot change the id of \(meta.name)") }
      row.draft![field] = value
    }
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
    if let row = tableByName[model]?.rows[id], row.draft != nil { open.draftRows.insert(row) }
  }

  // MARK: Local transactions

  public var inTransaction: Bool { open != nil }

  public func begin(_ id: String, mode: TransactionMode = .normal) throws {
    if open != nil { throw CoreError(.validation, "A transaction is already open") }
    let tx = LocalTransaction(id: id, mode: mode)
    open = tx
    pending.append(tx)
  }

  private func addEffect(_ tx: LocalTransaction, _ row: RowState, _ effect: Effect) {
    if tx.effects[row] == nil {
      tx.effects[row] = [effect]
      if row.transactions == nil { row.transactions = [] }
      row.transactions!.append(tx)
    } else {
      tx.effects[row]!.append(effect)
    }
  }

  /// Expands and applies one op to the open transaction. Returns the number of unloaded partial descendants of a delete.
  @discardableResult
  public func apply(_ op: WriteOperation) throws -> Int {
    guard let tx = open else { throw CoreError(.validation, "No open transaction") }
    var touched = OrderedSet<RowState>()
    let unloaded = try expand(tx, op, &touched)
    tx.operations.append(op)
    for row in touched { recompute(row) }
    return unloaded
  }

  /// `expand` (`spec/replica.md` §4): one op into row effects plus its undo steps.
  private func expand(_ tx: LocalTransaction, _ op: WriteOperation, _ touched: inout OrderedSet<RowState>) throws -> Int {
    switch op {
    case .create(let model, let id, let input):
      let table = try self.table(model)
      var full = input
      full["id"] = .string(id)
      let data = try toRowArray(table.meta, full)
      let existing = table.rows[id]
      if existing?.visible == true { throw CoreError(.conflict, "\(model) \(id) already exists") }
      let row = existing ?? newRow(table, id, data, base: nil, revision: 0)
      addEffect(tx, row, .create(data))
      touched.insert(row)
      tx.undo.append(.delete(model: model, id: id))
      return 0
    case .restore(let rows):
      for entry in rows {
        let table = try self.table(entry.model)
        let data = try toRowArray(table.meta, entry.data)
        let id = data[0].stringValue ?? data[0].jsString
        let row = table.rows[id] ?? newRow(table, id, data, base: nil, revision: 0)
        addEffect(tx, row, .create(data))
        touched.insert(row)
        tx.undo.append(.delete(model: entry.model, id: id))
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
        fields.append((field, value))
        before[name] = current[field]
        after[name] = value
      }
      addEffect(tx, row, .set(fields))
      touched.insert(row)
      tx.undo.append(.update(model: model, id: id, before: before, after: after, silent: false))
      return 0
    case .archive(let model, let id, _, _), .unarchive(let model, let id):
      let row = try visibleRow(model, id)
      let table = row.table
      guard table.meta.archivable else { throw CoreError(.validation, "\(model) is not archivable") }
      let byField = table.meta.fieldIndex["archivedBy"]!
      let current = replay(row, withDraft: false).data
      if case .archive(_, _, let at, let by) = op {
        addEffect(tx, row, .set([(table.archivedAt, .number(at)), (byField, by.map(JSONValue.string) ?? .null)]))
      } else {
        addEffect(tx, row, .set([(table.archivedAt, .null), (byField, .null)]))
      }
      touched.insert(row)
      if case .number(let previous) = current[table.archivedAt] {
        tx.undo.append(.archive(model: model, id: id, archivedAt: previous, archivedBy: current[byField].stringValue))
      } else if case .archive = op {
        tx.undo.append(.unarchive(model: model, id: id))
      }
      return 0
    case .delete(let model, let id):
      return try expandDelete(tx, try visibleRow(model, id), &touched)
    case .call:
      return 0
    }
  }

  private func visibleRow(_ model: String, _ id: String) throws -> RowState {
    guard let row = get(model, id) else { throw CoreError(.notFound, "\(model) \(id) not found") }
    return row
  }

  private func expandDelete(_ tx: LocalTransaction, _ root: RowState, _ touched: inout OrderedSet<RowState>) throws -> Int {
    var deleted: [RowState] = []
    var seen = Set<RowState>()
    var nulled: [(row: RowState, field: Int, value: String)] = []
    var unloaded = 0
    func visit(_ target: RowState) throws {
      deleted.append(target)
      seen.insert(target)
      for child in target.table.meta.ownedChildren {
        let childTable = try table(child.child)
        if childTable.meta.isPartialSource(child.fk), !covered.contains(coverageKey(child.child, child.fk, .string(target.id))) { unloaded += 1 }
      }
      for childTable in tables {
        for relation in childTable.meta.forward where relation.parent == target.table.name {
          let field = childTable.meta.fieldIndex[relation.fk]!
          for ref in childTable.bucket(field, .string(target.id)) {
            if !ref.visible || seen.contains(ref) { continue }
            if relation.owned || relation.onDelete == .cascade {
              try visit(ref)
            } else if relation.onDelete == .setNull {
              nulled.append((ref, field, target.id))
            } else {
              throw CoreError(
                .restrict, "Cannot delete \(target.table.name) \(target.id): referenced by \(childTable.name).\(relation.fk) (onDelete: restrict)")
            }
          }
        }
      }
    }
    try visit(root)
    let snapshots = deleted.map { RestoreRow(model: $0.model, data: toRowObject($0.table.meta, replay($0, withDraft: false).data)) }
    for row in deleted {
      if row.draft != nil {
        row.draft = nil
        drafts.insert(row)
      }
      addEffect(tx, row, .delete)
      touched.insert(row)
    }
    for n in nulled {
      addEffect(tx, n.row, .set([(n.field, .null)]))
      touched.insert(n.row)
    }
    if unloaded == 0 {
      // Undo runs steps last-first: rows come back before references to them are restored.
      for n in nulled {
        let name = n.row.table.meta.fieldNames[n.field]
        tx.undo.append(.update(model: n.row.model, id: n.row.id, before: [name: .string(n.value)], after: [name: .null], silent: true))
      }
      tx.undo.append(.restore(rows: snapshots))
    } else {
      tx.undoable = false
    }
    return unloaded
  }

  /// Seals the open transaction: unsaved drafts of the rows it touched become update operations. Returns nil
  /// when it has no operations (nothing to send), otherwise the transaction, now in the outbox.
  @discardableResult
  public func seal() throws -> LocalTransaction? {
    guard let tx = open else { throw CoreError(.validation, "No open transaction") }
    for row in tx.draftRows {
      guard let draft = row.draft, row.visible else { continue }
      row.draft = nil
      drafts.insert(row)
      let current = replay(row, withDraft: false).data
      var data = RowData()
      for (field, value) in draft where current[field] != value { data[row.table.meta.fieldNames[field]] = value }
      if !data.isEmpty { try apply(.update(model: row.model, id: row.id, data: data)) } else { recompute(row) }
    }
    open = nil
    if tx.operations.isEmpty {
      remove(tx)
      return nil
    }
    tx.sealed = true
    recordUndo(tx)
    return tx
  }

  /// Discards the open transaction and reverts its effects (and the drafts of rows it touched).
  public func abort() {
    guard let tx = open else { return }
    open = nil
    for row in tx.draftRows where row.draft != nil {
      row.draft = nil
      drafts.insert(row)
    }
    remove(tx)
    for row in tx.draftRows { recompute(row) }
  }

  /// begin + apply each op + seal.
  @discardableResult
  public func commit(_ id: String, _ operations: [WriteOperation], mode: TransactionMode = .normal) throws -> LocalTransaction? {
    try begin(id, mode: mode)
    do {
      for op in operations { try apply(op) }
    } catch {
      abort()
      throw error
    }
    return try seal()
  }

  private func remove(_ tx: LocalTransaction) {
    if let i = pending.firstIndex(where: { $0 === tx }) { pending.remove(at: i) }
    for row in tx.effects.keys {
      if row.transactions != nil {
        row.transactions!.removeAll { $0 === tx }
        if row.transactions!.isEmpty { row.transactions = nil }
      }
      recompute(row)
    }
  }

  /// Sealed transactions not yet confirmed or rejected, in commit order.
  public func outbox() -> [WireTransaction] {
    pending.filter(\.sealed).map { WireTransaction(clientId: clientId, clientTransactionId: $0.id, operations: $0.operations) }
  }

  public var pendingCount: Int { pending.lazy.filter(\.sealed).count }

  public func isPending(_ transactionId: String) -> Bool { pending.contains { $0.id == transactionId && $0.sealed } }

  // MARK: Undo / redo

  private func recordUndo(_ tx: LocalTransaction) {
    if tx.mode == .replay || tx.undo.isEmpty || !tx.undoable { return }
    if tx.mode == .normal, let group = undoGroupEntry {
      group.transactionIds.insert(tx.id)
      group.steps.append(contentsOf: tx.undo)
      return
    }
    let entry = UndoEntry(transactionIds: [tx.id], steps: tx.undo)
    if tx.mode == .undo {
      redoStack.append(entry)
    } else {
      undoStack.append(entry)
      if undoStack.count > undoLimit { undoStack.removeFirst() }
      if tx.mode == .normal { redoStack.removeAll() }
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
        var data = RowData()
        for (name, value) in after {
          if row.data[row.table.meta.fieldIndex[name]!] == value {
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
      case .archive(let model, let id, let at, let by):
        if get(model, id) != nil { operations.append(.archive(model: model, id: id, archivedAt: at, archivedBy: by)) }
      }
    }
    // Each op is applied against the state left by the previous ones, so a cascade that already removed a row is skipped.
    try begin(transactionId, mode: mode)
    do {
      for op in operations {
        switch op {
        case .restore, .create, .call: break
        default: if get(op.model!, op.id!) == nil { continue }
        }
        try apply(op)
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

  // MARK: Coverage

  public func isCovered(_ model: String, _ field: String?, _ key: JSONValue) -> Bool {
    guard let table = tableByName[model] else { return false }
    return !table.meta.isPartialSource(field) || covered.contains(coverageKey(model, field, key))
  }

  /// Records that every row of `(model, field = key)` the viewer may see is present locally.
  public func markCovered(_ model: String, _ field: String?, _ key: JSONValue) {
    let k = coverageKey(model, field, key)
    if covered.insert(k).inserted { coverageChanged.insert(k) }
  }

  private func dropCoverage() {
    for k in covered { coverageChanged.insert(k) }
    covered.removeAll()
  }

  // MARK: Server input

  /// Bulk rows from a bootstrap or local storage: `[...fields, revision, groups]`. Existing rows update only when `revision` is newer.
  public func ingest(_ model: String, _ rows: [WireRow], persist shouldPersist: Bool = true) {
    guard let table = tableByName[model] else { return }
    let width = table.meta.fieldNames.count
    var added = false
    for wire in rows {
      let data = Array(wire.prefix(width))
      let revision = wire.count > width ? wire[width].intValue ?? 1 : 1
      let groups: [String]? = wire.count > width + 1 ? wire[width + 1].arrayValue?.compactMap(\.stringValue) : nil
      let id = data[0].stringValue ?? data[0].jsString
      if let existing = table.rows[id] {
        existing.seen = table.generation
        if applyServer(existing, data, revision) {
          existing.groups = groups
          if shouldPersist { persist(existing) }
          recompute(existing)
        } else if revision == existing.revision, groups != nil {
          existing.groups = groups
          if shouldPersist { persist(existing) }
        }
        continue
      }
      if let tomb = tombstones["\(model):\(id)"], tomb >= revision { continue }
      let row = newRow(table, id, data, base: data, revision: revision)
      row.groups = groups
      row.seen = table.generation
      row.visible = true
      table.visibleCount += 1
      added = true
      if shouldPersist { persist(row) }
      if table.archivedAt >= 0 || table.meta.owner != nil, computeArchived(row) {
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

  private func applyServer(_ row: RowState, _ data: [JSONValue]?, _ revision: Int) -> Bool {
    if revision <= row.revision { return false }
    row.revision = revision
    row.base = data
    return true
  }

  public func receive(_ packet: SyncPacket) {
    for action in packet.actions { receiveAction(action) }
    for id in packet.confirmed { settle(id, nil) }
    for rejection in packet.rejected { settle(rejection.clientTransactionId, rejection) }
    if let id = packet.syncId, id != syncId {
      syncId = id
      persistMeta = true
    }
  }

  private func receiveAction(_ action: SyncAction) {
    switch action {
    case .groups(let add, let remove):
      for g in add { groups.insert(g) }
      for g in remove { groups.remove(g) }
      persistMeta = true
      if !remove.isEmpty { evictUnreachable() }
      // New groups can add rows to partially loaded collections, so their coverage is no longer complete.
      if !add.isEmpty || !remove.isEmpty { dropCoverage() }
    case .invalidate(let model):
      reloads.append(model)
    case .upsert(let model, let id, let revision, let data, let actionGroups):
      guard let table = tableByName[model] else { return }
      if let tomb = tombstones["\(model):\(id)"], tomb >= revision { return }
      guard let row = table.rows[id] else {
        let created = newRow(table, id, data, base: data, revision: revision)
        created.groups = actionGroups
        created.seen = table.generation
        persist(created)
        setVisible(created, data, true)
        archiveChildren(created)
        return
      }
      row.seen = table.generation
      if applyServer(row, data, revision) {
        if let actionGroups { row.groups = actionGroups }
        persist(row)
        recompute(row)
      } else if revision == row.revision, let actionGroups {
        // Same revision re-delivered through another group (e.g. a newly granted one).
        row.groups = actionGroups
        persist(row)
      }
    case .delete(let model, let id, let revision, let moved):
      guard let table = tableByName[model] else { return }
      let row = table.rows[id]
      if moved {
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
    for child in row.table.meta.ownedChildren {
      let childTable = tableByName[child.child]!
      for c in childTable.bucket(childTable.meta.fieldIndex[child.fk]!, .string(row.id)) {
        let key = "\(child.child):\(c.id)"
        tombstones[key] = max(revision, c.revision, tombstones[key] ?? 0)
        serverDelete(c, revision)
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
        for tx in row.transactions ?? [] where tx.sealed {
          settle(tx.id, TransactionRejection(clientTransactionId: tx.id, code: "AccessLost", message: "Lost access to \(table.name) \(row.id)"))
        }
        recompute(row)
      }
    }
  }

  private func settle(_ transactionId: String, _ rejection: TransactionRejection?) {
    guard let tx = pending.first(where: { $0.id == transactionId && $0.sealed }) else { return }
    remove(tx)
    if rejection != nil { dropUndo(for: transactionId) }
    settled.append(Settled(transactionId: transactionId, rejection: rejection))
  }

  /// Starts re-fetching a model after `invalidate`; rows the reload doesn't see are dropped by `finishReload`.
  public func startReload(_ model: String) throws -> Int {
    let table = try self.table(model)
    table.generation += 1
    return table.generation
  }

  public func finishReload(_ model: String, _ generation: Int) throws {
    let table = try self.table(model)
    guard table.generation == generation else { return }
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
    let order = tables.filter { $0.meta.load == .eagerCritical } + tables.filter { $0.meta.load != .eagerCritical }
    for table in order {
      if let rows = state.rows[table.name], !rows.isEmpty { ingest(table.name, rows, persist: false) }
    }
    for g in state.groups { groups.insert(g) }
    syncId = state.syncId
    for wire in state.outbox {
      do {
        try commit(wire.clientTransactionId, wire.operations, mode: .replay)
      } catch {
        // An op that no longer applies locally (e.g. its row is gone) is still sent; the server decides.
        try? begin(wire.clientTransactionId, mode: .replay)
        for op in wire.operations {
          do { try apply(op) } catch { open!.operations.append(op) }
        }
        _ = try? seal()
      }
    }
  }

  /// Every server-confirmed row (a full storage dump).
  public func snapshot() -> [PersistRow] {
    var out: [PersistRow] = []
    for table in tables {
      for (_, row) in table.rows { if let base = row.base { out.append(PersistRow(model: table.name, id: row.id, row: base, revision: row.revision, groups: row.groups)) } }
    }
    return out
  }

  /// Unsaved draft values of a row, field name → value, in the order they were set.
  public func draft(of row: RowState) -> RowData? {
    guard let draft = row.draft else { return nil }
    var out = RowData()
    for (f, v) in draft { out[row.table.meta.fieldNames[f]] = v }
    return out
  }
}

public func coverageKey(_ model: String, _ field: String?, _ key: JSONValue) -> String {
  guard let field else { return "\(model):*" }
  return "\(model).\(field)=\(key.jsString)"
}
