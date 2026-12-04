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
  /// The stream position (or load head) of the server copy in `base`.
  public internal(set) var stamp: Int
  public internal(set) var visible: Bool
  /// Restricted fields the viewer can't read (null in `base`); nil when it reads every field.
  public internal(set) var hidden: [String]?
  /// Effectively archived: its own `archivedAt` is set, or a cascading parent (transitively) is archived.
  public internal(set) var archived = false
  /// Reserved for the shell. The core never reads it.
  public var slot: AnyObject?
  var transactions: [LocalTransaction]?
  var draft: OrderedDictionary<Int, JSONValue>?
  /// Generation of the last replacing reload that saw this row.
  var seen = 0
  /// `base` as the access plan reads it, built when evaluation first needs it.
  var access: AccessRow?

  init(table: Table, id: String, data: [JSONValue], base: [JSONValue]?, stamp: Int, visible: Bool) {
    self.table = table
    self.id = id
    self.data = data
    self.base = base
    self.stamp = stamp
    self.visible = visible
  }

  public var model: String { table.meta.name }
  public var hasDraft: Bool { draft != nil }
  public var hasPendingWrites: Bool { transactions?.contains { $0.sealed && $0.mode != .preview } ?? false }

  public subscript(field: String) -> JSONValue? { table.meta.fieldIndex[field].map { data[$0] } }

  /// A restricted field the viewer doesn't read: its value is not on the device (it reads as null).
  public func isHidden(_ field: String) -> Bool { hidden?.contains(field) ?? false }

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
  /// The generation of a reload that replaces the server's rows whatever their stamps (0: none).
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
  /// The sync id when it was first sent (`WireTransaction.baseSyncId`); nil until then.
  public internal(set) var baseSyncId: String?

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
  public let stamp: Int
  /// Restricted fields the viewer can't read, when there are any.
  public let hidden: [String]?

  public init(model: String, id: String, row: [JSONValue]?, stamp: Int, hidden: [String]? = nil) {
    self.model = model
    self.id = id
    self.row = row
    self.stamp = stamp
    self.hidden = hidden
  }

  /// The row as stored: `[...fields, stamp]`, then its hidden fields when it has any.
  public var wireRow: WireRow? {
    guard let row else { return nil }
    var wire = row + [.number(Double(stamp))]
    if let hidden { wire.append(.array(hidden.map(JSONValue.string))) }
    return wire
  }
}

public struct PersistDelta: Sendable {
  public let rows: [PersistRow]
  public let syncId: String?
  public let tokens: [String]
  public let plan: AccessPlan?

  public init(rows: [PersistRow], syncId: String?, tokens: [String], plan: AccessPlan?) {
    self.rows = rows
    self.syncId = syncId
    self.tokens = tokens
    self.plan = plan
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

/// A read the replica needs (`POST …/revalidate`): answer it with `Replica.answer(id, result)`, or `retry(id)` when it failed.
public struct ReplicaRequest: Sendable {
  public let id: Int
  public let request: RevalidateRequest
}

/// Addresses the stream should now send changes of, and replays of what they received behind the stream.
public struct InterestDelta: Sendable {
  public let add: [String]
  public let replays: [Replay]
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
  /// The viewer's tokens changed: what the server answered under the old ones (server queries) may be stale.
  public let tokens: Bool
  /// Reads to send (see `ReplicaRequest`).
  public let requests: [ReplicaRequest]
  /// New interest for the stream (lazy models), or nil.
  public let interest: InterestDelta?
  public let persist: PersistDelta?

  public var isEmpty: Bool {
    rows.isEmpty && resets.isEmpty && settled.isEmpty && drafts.isEmpty && coverage.isEmpty && !tokens && requests.isEmpty && interest == nil && persist == nil
  }
}

/// What a storage load restores.
public struct ReplicaSnapshot: Sendable {
  public var rows: [String: [WireRow]]
  public var tokens: [String]
  public var plan: AccessPlan?
  public var syncId: String?
  public var outbox: [WireTransaction]

  public init(rows: [String: [WireRow]], tokens: [String], plan: AccessPlan?, syncId: String?, outbox: [WireTransaction]) {
    self.rows = rows
    self.tokens = tokens
    self.plan = plan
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

/// The outcome of a load answer: applied (and the tracked load it recorded), or to be asked again.
public struct LoadOutcome: Sendable {
  public let load: Int?
  /// Read before the viewer's tokens last changed, under a plan this replica left, or while everything is revalidated.
  public let retry: Bool
}

/// A revalidation in flight. `full`: everything held, after a plan change or a pruned log.
private struct RequestRecord {
  let id: Int
  let items: [RevalidateItem]
  let full: Bool
  /// `requestGeneration` when it was sent.
  let askedAt: Int
}

/// What a revalidation asks for: whole models, coverage keys (re-run), held rows by id.
private struct Scope {
  var models: [String] = []
  var keys: [String] = []
  var ids: OrderedDictionary<String, [String]> = OrderedDictionary()
}

/// A replay in flight: the coverage keys and rows of the answer it completes.
private struct ReplayRecord {
  let keys: [String]
  let rows: [RowReference]
}

public struct RowReference: Sendable, Hashable {
  public let model: String
  public let id: String
}

private struct AccessEvents {
  var appeared: [String] = []
  var gained: [String] = []
  /// Tokens the viewer lost: rows a deny atom kept out may be readable now.
  var lost: [String] = []
  var invalidated = OrderedSet<String>()
  var plan = false
}

private func rowKey(_ model: String, _ id: String) -> String { "\(model):\(id)" }

private func splitRowKey(_ key: String) -> (String, String) {
  let colon = key.firstIndex(of: ":")!
  return (String(key[..<colon]), String(key[key.index(after: colon)...]))
}

// MARK: - Replica

/// The client-side replica as a pure state machine (`spec/replica.md`). No IO, timers, concurrency or reactivity:
/// shells feed it local transactions, server packets and answers, apply the returned change sets and send the reads
/// it asks for. Not thread-safe; confine it to one actor.
///
/// Server rows carry the stamp of the action or load that brought them, and removals leave tombstones by stamp, so an
/// older copy never overwrites a newer one. The replica evaluates the access plan over its rows with the viewer's
/// tokens after every batch (`docs/sync-architecture.md` §5.5–§5.8): rows the plan no longer grants are dropped, rows
/// whose parent isn't on the device are staged and read again, and grants, invalidations, new parents and plan changes
/// turn into revalidations.
public final class Replica {
  public let schema: Schema
  public let clientId: String
  public let tables: [Table]
  /// `.lazy`: every model is treated as lazy (a client that bootstraps no rows). `.all`: every model is treated as
  /// eager (a client that bootstraps every model). `.schema`: each model's own `load`.
  public let load: LoadMode
  private let tableByName: [String: Table]
  /// The viewer's tokens (as of `syncId`).
  public private(set) var tokens = OrderedSet<String>()
  public private(set) var syncId: String?
  /// The access plan the replica evaluates (nil: none yet, nothing is evaluated).
  public private(set) var plan: AccessPlan?
  /// Hash of the plan the stream says is current; evaluation waits while `plan` is another.
  public private(set) var planHash: String?
  private var pending: [LocalTransaction] = []
  private var open: LocalTransaction?
  /// model → id → stamp of the last removal.
  private var tombstones: [String: [String: Int]] = [:]
  /// `model:id` of rows a read answered as missing or hidden, at the read's stamp.
  private var absent: [String: Int] = [:]
  /// Rows kept only through a parent that isn't on the device: read again by id.
  private var staged = OrderedSet<String>()
  /// Something evaluation reads changed since it last ran (a row appeared or left, a held row's routing changed, the
  /// tokens or the plan changed, a parent became known gone); otherwise it is skipped.
  private var accessStale = true
  /// The stream position at which the tokens last changed: answers read before it are stale.
  private var tokensChangedAt = 0
  /// The tokens changed in a pull's actions, whose position comes with the pull's end: every answer is stale until then.
  private var tokensChangePending = false
  /// Where evaluation removals are tombstoned: the position of the stream action just applied.
  private var evaluatedAt = 0
  /// Stamp of the last full revalidation: answers read before it are stale.
  private var baseline = 0
  /// Advances with every full revalidation applied and every change of the viewer's tokens. An answer to a request
  /// sent in an earlier generation is asked again: read before the full one or before the tokens changed, possibly at
  /// the same stamp (a session's claim changes at a position without a log entry), it may hold older rows or tokens.
  /// Shells pass it to `finishLoad` as `askedAt`.
  public private(set) var requestGeneration = 0
  /// Called when an answer shows the session that read it holds other tokens than the stream gave this replica (a
  /// claim the requests' session gained or lost, which the open socket's session doesn't know of): the socket should
  /// reconnect, so the server resolves its session again.
  public var onSessionDiverged: (() -> Void)?
  /// A full revalidation is pending: stream packets wait for it, other answers are asked again after it.
  public private(set) var awaitingFull = false
  private var queued: [SyncPacket] = []
  private var deferred: [RequestRecord] = []
  /// Plans this replica moved away from: answers computed under them are asked again.
  private var previousPlans = Set<String>()
  private var knownPlans: [String: AccessPlan] = [:]
  private var inFlight = OrderedDictionary<Int, RequestRecord>()
  private var nextRequestId = 1
  private var replays: [String: ReplayRecord] = [:]
  private var nextReplayId = 1
  /// Coverage key → the load it stands for.
  private var covered = OrderedDictionary<String, LoadKey>()
  public let trackLoads: Bool
  /// Coverage keys no eviction removes (bootstraps, `markCovered`). Only kept while tracking loads.
  private var permanent = Set<String>()
  private var loads = OrderedDictionary<Int, TrackedLoad>()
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
  private var tokensChanged = false
  private var requests: [ReplicaRequest] = []
  private var interestAdded = OrderedSet<String>()
  private var replaysOut: [Replay] = []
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

  /// The stream position the replica reached (the stamp of `syncId`).
  public var cursor: Int { positionStamp(syncId) }

  // MARK: Change collection

  private func touch(_ row: RowState) {
    if changed[row] == nil { changed[row] = Previous(data: row.data, visible: row.visible, archived: row.archived) }
  }

  private func persist(_ row: RowState) { persistRows.insert(row) }

  private func tombstone(_ model: String, _ id: String) -> Int? { tombstones[model]?[id] }

  private func setTombstone(_ model: String, _ id: String, _ stamp: Int) {
    tombstones[model, default: [:]][id] = max(stamp, tombstones[model]?[id] ?? 0)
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
      persist = PersistDelta(rows: out, syncId: syncId, tokens: tokens.elements.sorted { $0.jsLess($1) }, plan: plan)
    }
    let interest = interestAdded.isEmpty && replaysOut.isEmpty ? nil : InterestDelta(add: interestAdded.elements, replays: replaysOut)
    let result = ChangeSet(
      rows: rows, resets: resets.elements, settled: settled, drafts: drafts.elements, coverage: coverageChanged.elements, tokens: tokensChanged,
      requests: requests, interest: interest, persist: persist)
    changed = OrderedDictionary()
    resets.removeAll()
    settled = []
    drafts.removeAll()
    coverageChanged.removeAll()
    tokensChanged = false
    requests = []
    interestAdded.removeAll()
    replaysOut = []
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

  private func newRow(_ table: Table, _ id: String, _ data: [JSONValue], base: [JSONValue]?, stamp: Int) -> RowState {
    let row = RowState(table: table, id: id, data: data, base: base, stamp: stamp, visible: false)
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

  /// A row created here is held from now on: the stream must send a lazy model's row its changes (the confirming upsert first).
  private func wantCreated(_ row: RowState) {
    if row.base == nil, isLazy(row.table.meta) { interestAdded.insert(rowKey(row.table.name, row.id)) }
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
      let row = existing ?? newRow(table, id, data, base: nil, stamp: 0)
      addEffect(transaction, row, .create(data))
      wantCreated(row)
      touched.insert(row)
      transaction.undo.append(.delete(model: model, id: id))
      return 0
    case .restore(let rows):
      for entry in rows {
        let table = try self.table(entry.model)
        let data = try toRowArray(table.meta, entry.data)
        let id = data[0].stringValue ?? data[0].jsString
        let row = table.rows[id] ?? newRow(table, id, data, base: nil, stamp: 0)
        addEffect(transaction, row, .create(data))
        wantCreated(row)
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
    unsettled.map { WireTransaction(clientId: $0.clientId, clientTransactionId: $0.id, operations: $0.operations, baseSyncId: $0.baseSyncId) }
  }

  /// About to send the outbox: every transaction not sent before takes the current sync id as its `base`. Returns
  /// their ids (none while there is no sync id: nothing is sent before the first bootstrap).
  public func stampBases() -> [String] {
    guard let syncId else { return [] }
    var stamped: [String] = []
    for transaction in unsettled where transaction.baseSyncId == nil {
      transaction.baseSyncId = syncId
      stamped.append(transaction.id)
    }
    return stamped
  }

  /// The server refused, unapplied, the request that first sent these transactions: they count as never sent.
  public func unstampBases(_ transactionIds: [String]) {
    let ids = Set(transactionIds)
    for transaction in unsettled where ids.contains(transaction.id) { transaction.baseSyncId = nil }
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

  /// What a read of `(model, field == key)` loads: itself when `field` is a load key of a lazy model, else the whole
  /// model. Nil for eager models: their rows are all on the device.
  public func coverage(of meta: ModelMeta, field: String?, key: JSONValue) -> LoadKey? {
    guard isLazy(meta) else { return nil }
    if let field, meta.loadKeys.contains(field) { return LoadKey(model: meta.name, field: field, key: key) }
    return .model(meta.name)
  }

  public func isCovered(_ model: String, _ field: String?, _ key: JSONValue) -> Bool {
    guard let meta = tableByName[model]?.meta, let coverage = coverage(of: meta, field: field, key: key) else { return true }
    return covered[LoadKey.model(model).coverageKey] != nil || covered[coverage.coverageKey] != nil
  }

  /// Records that every row of `(model, field == key)` the viewer may see is present locally; no eviction removes it.
  public func markCovered(_ model: String, _ field: String?, _ key: JSONValue) {
    cover(LoadKey(model: model, field: field, key: key), holder: nil)
  }

  private func cover(_ load: LoadKey, holder: Int?) {
    let coverageId = load.coverageKey
    if covered[coverageId] == nil {
      covered[coverageId] = load
      coverageChanged.insert(coverageId)
      if let table = tableByName[load.model], isLazy(table.meta) { for address in keyAddresses(coverageId) { interestAdded.insert(address) } }
    }
    guard trackLoads else { return }
    guard let holder else {
      permanent.insert(coverageId)
      keyHolders[coverageId] = nil
      return
    }
    if permanent.contains(coverageId) { return }
    loads[holder]?.keys.insert(coverageId)
    keyHolders[coverageId, default: []].insert(holder)
  }

  /// The loads covered for a model (a reload asks for them again).
  public func coveredLoads(_ model: String) -> [LoadKey] { covered.values.filter { $0.model == model } }

  private func dropCoverage() {
    for coverageId in covered.keys { coverageChanged.insert(coverageId) }
    covered = OrderedDictionary()
    permanent.removeAll()
    keyHolders.removeAll()
  }

  /// Whether a covered load includes this row (by whole model, or by the value of one of its load keys).
  private func coversRow(_ table: Table, _ data: [JSONValue]) -> Bool {
    !covered.isEmpty && rowCoverageKeys(table, data).contains { covered[$0] != nil }
  }

  // MARK: Eviction (trackLoads)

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

  /// Marks the tracked loads that completed the coverage a read of `(model, field == key)` needs as just used.
  public func touchCoverage(_ model: String, _ field: String?, _ key: JSONValue) {
    guard !loads.isEmpty, let meta = tableByName[model]?.meta, let coverage = coverage(of: meta, field: field, key: key) else { return }
    usage += 1
    for coverageId in Set([coverage.coverageKey, LoadKey.model(model).coverageKey]) {
      for id in keyHolders[coverageId] ?? [] { loads[id]?.lastUsed = usage }
    }
  }

  /// Marks the tracked loads that hold the row (they delivered it, or completed a coverage that includes it) as just used.
  public func touchRow(_ row: RowState) {
    guard !loads.isEmpty else { return }
    usage += 1
    for id in loadsHolding(row) { loads[id]?.lastUsed = usage }
  }

  /// The tracked loads whose eviction could remove the row: they delivered it, or completed a coverage that includes it.
  public func loadsHolding(_ row: RowState) -> Set<Int> {
    var out = rowHolders[row] ?? []
    for coverageId in rowCoverageKeys(row.table, row.data) { out.formUnion(keyHolders[coverageId] ?? []) }
    return out
  }

  /// Drops least recently used loads, one at a time, until at most `maxRows` rows are held, skipping those `keep`
  /// returns true for. A dropped load's coverage goes (unless another load or a bootstrap completed it too), and with
  /// it its rows, except rows a remaining coverage or load still holds, rows of eager models, and rows with pending
  /// writes or unsaved drafts. Returns the ids of the dropped loads.
  public func evict(maxRows: Int, keep: (TrackedLoad) -> Bool) -> [Int] {
    var evicted: [Int] = []
    guard rowCount > maxRows else { return evicted }
    for load in loads.values.enumerated().sorted(by: { $0.element.lastUsed == $1.element.lastUsed ? $0.offset < $1.offset : $0.element.lastUsed < $1.element.lastUsed }).map(\.element) {
      if keep(load) { continue }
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
      if rowHolders[row]?.isEmpty ?? true { rowHolders[row] = nil }
      candidates.insert(row)
    }
    for coverageId in load.keys {
      keyHolders[coverageId]?.remove(load.id)
      if !(keyHolders[coverageId]?.isEmpty ?? true) { continue }
      keyHolders[coverageId] = nil
      guard let coverage = covered[coverageId], !permanent.contains(coverageId) else { continue }
      covered[coverageId] = nil
      coverageChanged.insert(coverageId)
      let table = tableByName[coverage.model]!
      if coverage.field == nil {
        for row in table.rows.values { candidates.insert(row) }
      } else if coverage.field == "id" {
        if let row = table.rows[coverage.key.jsString] { candidates.insert(row) }
      } else {
        for row in table.bucket(table.meta.fieldIndex[coverage.field!]!, coverage.key) { candidates.insert(row) }
      }
    }
    for row in candidates {
      let table = row.table
      if table.rows[row.id] !== row || rowHolders[row] != nil || !isLazy(table.meta) { continue }
      if row.transactions != nil || row.draft != nil || coversRow(table, row.data) { continue }
      drop(row)
      persistDeleted.append(PersistRow(model: table.name, id: row.id, row: nil, stamp: 0))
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

  private func hold(_ row: RowState, in load: Int) {
    guard loads[load]?.rows.contains(row) == false else { return }
    loads[load]!.rows.insert(row)
    rowHolders[row, default: []].insert(load)
  }

  // MARK: Loads

  /// The answer to a load (`result`, nil when it failed), read at `result.stamp`; the shell applies it once the stream
  /// reached that stamp. Marks its load keys covered and applies its rows. Held rows of a key it completes that it
  /// doesn't return, and that the server sent at or before its stamp, are gone. An answer read before the viewer's
  /// tokens last changed, under a plan this replica left, or while a full revalidation is pending is not applied: ask
  /// again (`retry`). With `trackLoads`, `load` is the tracked load it recorded (`into`: add to that one while it exists).
  @discardableResult
  public func finishLoad(_ result: LoadResult?, into: Int? = nil, ids requested: (model: String, ids: [String])? = nil, askedAt: Int? = nil) -> LoadOutcome {
    guard let result else { return LoadOutcome(load: nil, retry: false) }
    if awaitingFull || stale(result.stamp, result.planHash) || (askedAt ?? requestGeneration) < requestGeneration { return LoadOutcome(load: nil, retry: true) }
    let record = trackLoads ? recordLoad(into: into) : nil
    for load in result.covered { cover(load, holder: record) }
    var answered = Set<RowState>()
    var appeared: [String] = []
    var rows: [RowReference] = []
    for action in result.actions {
      guard case .upsert(let model, let id, _, let row, let hidden) = action else { continue }
      if applyUpsert(model, id, row, hidden, stamp: result.stamp, authoritative: true, fromStream: false) { appeared.append(rowKey(model, id)) }
      if let held = tableByName[model]?.rows[id], held.base != nil {
        answered.insert(held)
        rows.append(RowReference(model: model, id: id))
        if let record { hold(held, in: record) }
      }
    }
    for load in result.covered { dropMissing(load, answered: answered, stamp: result.stamp) }
    if let requested {
      let returned = Set(rows.filter { $0.model == requested.model }.map(\.id))
      for id in requested.ids where !returned.contains(id) { removeHeld(requested.model, id, stamp: result.stamp, absent: true) }
    }
    let keys = result.covered.map(\.coverageKey)
    replaySince(result.stamp, result.tokens, keys, rows)
    checkSession(result.tokens, stamp: result.stamp)
    var events = AccessEvents(appeared: appeared)
    (events.gained, events.lost) = adoptTokens(result.tokens, repositions: false)
    settleAccess(events)
    var tracked: Int?
    if let record {
      if let load = loads[record], !load.keys.isEmpty || !load.rows.isEmpty { tracked = record } else { loads[record] = nil }
    }
    return LoadOutcome(load: tracked, retry: false)
  }

  /// Whether an answer read at `stamp` under `planHash` must be asked again.
  private func stale(_ stamp: Int, _ planHash: String) -> Bool {
    tokensChangePending || stamp < tokensChangedAt || stamp < baseline || previousPlans.contains(planHash)
  }

  /// The stream reached `next`; a token change waiting for its position takes this one.
  private func move(to next: String) {
    syncId = next
    persistMeta = true
    positionTokenChange()
  }

  /// A token change waiting for its position takes the cursor: the stream confirmed it, at this position or past it
  /// (a pull ends at the position it started from when nothing was logged meanwhile).
  private func positionTokenChange() {
    guard tokensChangePending else { return }
    tokensChangePending = false
    tokensChangedAt = cursor
  }

  private func dropMissing(_ load: LoadKey, answered: Set<RowState>, stamp: Int) {
    guard let table = tableByName[load.model] else { return }
    let field: Int
    if let name = load.field {
      guard let index = table.meta.fieldIndex[name] else { return }
      field = index
    } else {
      field = -1
    }
    let candidates: [RowState]
    if field == -1 {
      candidates = table.rows.values
    } else if field == 0 {
      candidates = table.rows[load.key.jsString].map { [$0] } ?? []
    } else {
      candidates = table.bucket(field, load.key) + table.rows.values.filter { $0.transactions != nil }
    }
    for row in candidates {
      guard let base = row.base, row.stamp <= stamp, !answered.contains(row) else { continue }
      if field != -1 && base[field] != load.key { continue }
      removeHeld(load.model, row.id, stamp: stamp, absent: false)
    }
  }

  // MARK: Server input

  /// The session's tokens and access plan, from a bootstrap's `meta` (rows follow with `ingest`, then a `receive` of
  /// the bootstrap's position evaluates).
  public func setAccess(tokens: [String], planHash: String, plan: AccessPlan?) {
    if let plan { knownPlans[plan.hash] = plan }
    adoptPlan(planHash)
    let next = Set(tokens)
    if next != Set(self.tokens.elements) {
      self.tokens = OrderedSet()
      for token in tokens { self.tokens.insert(token) }
      tokensChanged = true
      accessStale = true
      requestGeneration += 1
    }
    persistMeta = true
  }

  /// Bulk rows from a bootstrap or local storage: `[...fields, stamp]`, then the names of the hidden restricted fields.
  /// A held row updates only from a newer stamp (or the same one, read again).
  public func ingest(_ model: String, _ rows: [WireRow], persist shouldPersist: Bool = true) {
    guard let table = tableByName[model] else { return }
    let width = table.meta.fieldNames.count
    var added = false
    for wire in rows {
      let stamp = wire.count > width ? wire[width].intValue ?? 0 : 0
      let hidden = wire.count > width + 1 ? wire[width + 1].arrayValue?.compactMap(\.stringValue) : nil
      let data = Array(wire.prefix(width))
      let id = data[0].stringValue ?? data[0].jsString
      let existed = table.rows[id]?.base != nil
      if applyServerRow(table, id, data, stamp: stamp, hidden: hidden, authoritative: true, fromStream: false, persist: shouldPersist), !existed { added = true }
    }
    if added { resets.insert(model) }
  }

  /// A newly arrived parent may archive children that arrived before it.
  private func archiveChildren(_ row: RowState) {
    guard row.archived else { return }
    propagateArchived(row)
  }

  /// Marks a row the server sent; returns whether a replacing reload sees it for the first time (its copy wins whatever the stamps).
  private func sighted(_ row: RowState) -> Bool {
    let table = row.table
    let replace = table.replacing != 0 && table.replacing == table.generation && row.seen != table.generation
    row.seen = table.generation
    return replace
  }

  private func applyUpsert(_ model: String, _ id: String, _ row: [JSONValue], _ hidden: [String]?, stamp: Int, authoritative: Bool, fromStream: Bool) -> Bool {
    guard let table = tableByName[model] else { return false }
    return applyServerRow(table, id, row, stamp: stamp, hidden: hidden, authoritative: authoritative, fromStream: fromStream, persist: true)
  }

  /// Applies a server copy of a row read at `stamp`. Older than the held copy or a removal it loses; at the same stamp
  /// only an answer (`authoritative`) wins. A lazy model's row the stream pushes is kept only when a coverage key
  /// includes it (`fromStream`). Returns true when the row appeared on the device, or its routing changed.
  private func applyServerRow(
    _ table: Table, _ id: String, _ input: [JSONValue], stamp: Int, hidden: [String]?, authoritative: Bool, fromStream: Bool, persist shouldPersist: Bool
  ) -> Bool {
    let model = table.name
    let meta = table.meta
    var row = table.rows[id]
    let replace = row.map(sighted) ?? (table.replacing != 0 && table.replacing == table.generation)
    if !replace {
      if let tomb = tombstone(model, id), tomb > stamp || (tomb == stamp && !authoritative) { return false }
      if let held = row, held.base != nil, held.stamp > stamp || (held.stamp == stamp && !authoritative) { return false }
    }
    var data = input
    if data.count < meta.fieldNames.count { data += Array(repeating: .null, count: meta.fieldNames.count - data.count) }
    if fromStream, isLazy(meta), row?.base == nil, row?.transactions == nil, !wanted(table, data) { return false }
    let hiddenFields = hidden?.isEmpty == false ? hidden : nil
    for field in hiddenFields ?? [] { if let index = meta.fieldIndex[field] { data[index] = .null } }
    let key = rowKey(model, id)
    absent[key] = nil
    let previous = row?.base
    if row == nil {
      let created = newRow(table, id, data, base: data, stamp: stamp)
      created.seen = table.generation
      created.hidden = hiddenFields
      if shouldPersist { persist(created) }
      setVisible(created, data, true)
      archiveChildren(created)
      row = created
    } else {
      let held = row!
      held.base = data
      held.stamp = stamp
      held.hidden = hiddenFields
      held.access = nil
      if shouldPersist { persist(held) }
      recompute(held)
      archiveChildren(held)
    }
    guard let previous else {
      if isLazy(meta) { interestAdded.insert(key) }
      accessStale = true
      return true
    }
    let routing = routingChanged(model, previous, data)
    if routing { accessStale = true }
    return routing
  }

  /// The server removed the row (deleted, or out of the viewer's reach) at `stamp`.
  private func applyServerDelete(_ model: String, _ id: String, _ stamp: Int) {
    guard let table = tableByName[model] else { return }
    let row = table.rows[id]
    if let row, row.base != nil, row.stamp > stamp { return }
    setTombstone(model, id, stamp)
    staged.remove(rowKey(model, id))
    accessStale = true
    if let row, row.base != nil { dropBase(row) } else { persistDeleted.append(PersistRow(model: model, id: id, row: nil, stamp: stamp)) }
  }

  /// The server copy is gone; a pending transaction on it that the server may already have applied settles as `AccessLost`.
  private func dropBase(_ row: RowState, accessLost: Bool = false) {
    accessStale = true
    row.base = nil
    row.access = nil
    row.hidden = nil
    persist(row)
    if accessLost {
      for transaction in row.transactions ?? [] where transaction.sealed && transaction.baseSyncId == nil && transaction.mode != .preview {
        settle(transaction.id, TransactionRejection(clientTransactionId: transaction.id, code: "AccessLost", message: "Lost access to \(row.model) \(row.id)"))
      }
    }
    recompute(row)
  }

  /// Removes a held row an answer read at `stamp` doesn't return (unless a newer copy arrived since); `absent` marks an id never held.
  private func removeHeld(_ model: String, _ id: String, stamp: Int, absent markAbsent: Bool) {
    let key = rowKey(model, id)
    staged.remove(key)
    guard let row = tableByName[model]?.rows[id], row.base != nil else {
      if markAbsent {
        absent[key] = stamp
        accessStale = true
      }
      return
    }
    if row.stamp > stamp { return }
    setTombstone(model, id, stamp)
    dropBase(row, accessLost: true)
  }

  /// Lazy: whether an unrequested pushed row belongs on the device (a coverage key includes it, or it is the parent of a covered collection).
  private func wanted(_ table: Table, _ data: [JSONValue]) -> Bool {
    if covered.isEmpty { return false }
    if coversRow(table, data) { return true }
    for load in covered.values {
      if let field = load.field, load.key.jsString == (data[0].stringValue ?? data[0].jsString), relationTarget(tableByName[load.model]!.meta, field) == table.name { return true }
    }
    return false
  }

  /// Applies a stream packet (live or pulled). While a full revalidation is pending, packets wait for its answer.
  public func receive(_ packet: SyncPacket) {
    if let plan = packet.plan { knownPlans[plan.hash] = plan }
    if awaitingFull {
      queued.append(packet)
      return
    }
    var events = AccessEvents()
    var tokensMoved = false
    evaluatedAt = cursor
    for action in packet.actions {
      switch action {
      case .upsert(let model, let id, let stamp, let row, let hidden):
        evaluatedAt = stamp
        if applyUpsert(model, id, row, hidden, stamp: stamp, authoritative: false, fromStream: true) { events.appeared.append(rowKey(model, id)) }
      case .delete(let model, let id, let stamp):
        evaluatedAt = stamp
        applyServerDelete(model, id, stamp)
        // A removed parent cascades now, before later actions could make its dependents look supported again.
        if hasDependents(model, id) { removeUnreadable() }
      case .tokens(let add, let remove):
        tokensMoved = true
        accessStale = true
        for token in add {
          if !tokens.contains(token) { events.gained.append(token) }
          tokens.insert(token)
        }
        for token in remove where tokens.contains(token) {
          tokens.remove(token)
          events.lost.append(token)
        }
        tokensChanged = true
        persistMeta = true
        if !add.isEmpty || !remove.isEmpty { requestGeneration += 1 }
        // What depended on a lost token goes now: if it comes back in the same batch, actions routed while it was gone never reached this replica.
        if !remove.isEmpty { removeUnreadable() }
      case .invalidate(let models, let lazyOnly):
        // `lazyOnly`: rows that may have become readable through a parent; held whole, a model gets them with the parent.
        for model in models where !lazyOnly || tableByName[model].map({ isLazy($0.meta) }) == true { events.invalidated.insert(model) }
      case .plan(let hash):
        adoptPlan(hash)
        events.plan = true
      }
    }
    for id in packet.confirmed { settle(id, nil) }
    for rejection in packet.rejected { settle(rejection.clientTransactionId, rejection) }
    if tokensMoved && packet.syncId == nil { tokensChangePending = true }
    if let next = packet.syncId, positionStamp(next) >= cursor, next != syncId { move(to: next) }
    else if let next = packet.syncId, positionStamp(next) >= cursor { positionTokenChange() }
    if tokensMoved && packet.syncId != nil { tokensChangedAt = cursor }
    evaluatedAt = cursor
    settleAccess(events)
  }

  /// The stream reached `syncId` without anything for this replica (a barrier's answer).
  public func advance(_ next: String) {
    if awaitingFull || positionStamp(next) < cursor { return }
    if positionStamp(next) == cursor { positionTokenChange() } else { move(to: next) }
  }

  private func adoptPlan(_ hash: String) {
    if planHash != hash { accessStale = true }
    if let current = planHash, current != hash { previousPlans.insert(current) }
    planHash = hash
    if let known = knownPlans[hash], plan?.hash != known.hash || plan == nil {
      plan = known
      persistMeta = true
      accessStale = true
    }
  }

  private func hasDependents(_ model: String, _ id: String) -> Bool {
    for table in tables {
      for relation in table.meta.forward where relation.parent == model {
        if table.bucket(table.meta.fieldIndex[relation.fk]!, .string(id)).contains(where: { $0.base != nil }) { return true }
      }
    }
    return false
  }

  // MARK: Evaluation

  /// The viewer's id, from its `user|<id>` token (nil: anonymous).
  private var viewerId: String? {
    for token in tokens where token.hasPrefix("user|") { return String(token.dropFirst(5)) }
    return nil
  }

  /// Whether a parent is known gone for a row: a read answered it missing, or the server removed it, at or after the
  /// row's own copy. A row the server sent later was readable then, so its parent may be back: fetched, not failed.
  private func blocked(_ model: String, _ id: String, _ childModel: String, _ childId: String) -> Bool {
    if tableByName[model]?.rows[id]?.base != nil { return false }
    let gone = max(absent[rowKey(model, id)] ?? -1, tombstone(model, id) ?? -1)
    if gone < 0 { return false }
    guard let child = tableByName[childModel]?.rows[childId], child.base != nil else { return true }
    return child.stamp <= gone
  }

  private func accessRow(_ row: RowState) -> AccessRow {
    if let access = row.access { return access }
    var out = AccessRow()
    for (index, name) in row.table.meta.fieldNames.enumerated() { out[name] = row.base![index] }
    row.access = out
    return out
  }

  /// Evaluates the plan over the held rows; nil without the current plan.
  private func evaluate() -> AccessEvaluation? {
    guard let plan, plan.hash == planHash, accessStale else { return nil }
    accessStale = false
    let source = AccessRowSource(
      rows: { [unowned self] model in tableByName[model]?.rows.values.compactMap { $0.base == nil ? nil : self.accessRow($0) } ?? [] },
      get: { [unowned self] model, id in
        guard let row = tableByName[model]?.rows[id], row.base != nil else { return nil }
        return self.accessRow(row)
      })
    return evaluateRows(plan, source, viewerId: viewerId, tokens: Set(tokens.elements), knownAbsent: blocked)
  }

  /// The removal half of `settleAccess`: rows and fields the plan no longer grants are dropped.
  private func removeUnreadable() {
    guard let evaluation = evaluate() else { return }
    stage(evaluation)
    dropUnreadable(evaluation)
  }

  /// Rows evaluation removed are unreadable as of the stream position just applied: an answer read before it can't
  /// bring them back, later answers and actions can.
  private func dropUnreadable(_ evaluation: AccessEvaluation) {
    let at = max(evaluatedAt, cursor)
    for model in plan?.modelOrder ?? [] {
      guard let visible = evaluation.rows[model], let table = tableByName[model] else { continue }
      for row in table.rows.values where row.base != nil && !visible.contains(row.id) {
        setTombstone(model, row.id, at)
        dropBase(row, accessLost: true)
      }
      let restricted = table.meta.restrictedFields
      if restricted.isEmpty { continue }
      let readable = evaluation.fields[model]
      for row in table.rows.values {
        guard var base = row.base else { continue }
        let fields = readable?[row.id]
        let hide = restricted.filter { !(fields?.contains($0) ?? false) && !(row.hidden?.contains($0) ?? false) }
        if hide.isEmpty { continue }
        for field in hide { base[table.meta.fieldIndex[field]!] = .null }
        row.base = base
        row.access = nil
        row.hidden = (row.hidden ?? []) + hide
        persist(row)
        recompute(row)
      }
    }
  }

  /// Staged rows: kept only through a parent that isn't on the device. While that support was uncertain the row's own
  /// changes may have been routed elsewhere, so the row itself is read again by id and the answer decides.
  private func stage(_ evaluation: AccessEvaluation) {
    for key in staged.elements where !evaluation.pending.contains(key) { staged.remove(key) }
    var reread = OrderedDictionary<String, [String]>()
    for key in evaluation.pending where !staged.contains(key) {
      staged.insert(key)
      let (model, id) = splitRowKey(key)
      reread[model] = (reread[model] ?? []) + [id]
    }
    if !reread.isEmpty { sendRevalidation(Scope(ids: reread), full: false) }
  }

  /// After a batch: evaluation, then the reads it calls for (missing parents, grants, invalidations, new parents, a new plan).
  private func settleAccess(_ events: AccessEvents) {
    if let evaluation = evaluate() {
      stage(evaluation)
      dropUnreadable(evaluation)
      var missing = OrderedDictionary<String, OrderedSet<String>>()
      for key in evaluation.pending {
        let (model, id) = splitRowKey(key)
        guard let row = tableByName[model]?.rows[id], let base = row.base else { continue }
        for relation in row.table.meta.forward {
          let parentId = base[row.table.meta.fieldIndex[relation.fk]!]
          if parentId.isNull { continue }
          let parentKey = parentId.jsString
          // A parent read missing at or after the row's copy stays missing; one read missing before it is asked again.
          if tableByName[relation.parent]?.rows[parentKey]?.base != nil || (absent[rowKey(relation.parent, parentKey)] ?? -1) >= row.stamp { continue }
          var ids = missing[relation.parent] ?? OrderedSet()
          ids.insert(parentKey)
          missing[relation.parent] = ids
        }
      }
      if !missing.isEmpty { request(missing.map { RevalidateItem.ids(model: $0.key, ids: $0.value.elements) }, full: false) }
    }
    if events.plan {
      // A new plan: earlier actions were routed under the old one; nothing more applies until everything is read again.
      requestFullRevalidation(blocking: true)
      return
    }
    let lifted = deniedModels(events.lost)
    var revalidate = events.invalidated
    for model in lifted { revalidate.insert(model) }
    if !revalidate.isEmpty { requestRevalidation(revalidate.elements) }
    if !events.gained.isEmpty {
      let whole = wholeModels()
      let gained = Set(events.gained)
      let heldBefore = tokens.elements.filter { !gained.contains($0) }.sorted { $0.jsLess($1) }
      if !whole.isEmpty { for token in events.gained { request([.token(token, models: whole, heldBefore: heldBefore)], full: false) } }
      let lazy = lazyModels()
      if !lazy.isEmpty { requestRevalidation(lazy) }
    }
    // Rows that appeared: the eager models below them, their held subtrees and the collections under them, read in
    // one request each per batch (a load or catch-up can bring thousands).
    var seen = Set<String>()
    var appeared: [(model: String, id: String)] = []
    for key in events.appeared where seen.insert(key).inserted {
      let (model, id) = splitRowKey(key)
      if tableByName[model]?.rows[id]?.base != nil { appeared.append((model, id)) }
    }
    if appeared.isEmpty { return }
    var subtrees: [RevalidateItem] = []
    var ids = OrderedDictionary<String, [String]>()
    for (model, id) in appeared {
      let whole = modelsBelow(model).filter { !isLazy(tableByName[$0]!.meta) && !tableByName[$0]!.meta.serverOnly }
      if !whole.isEmpty { subtrees.append(.subtree(model: model, id: id, models: whole)) }
      for (below, list) in heldSubtree(model, id) { ids[below] = (ids[below] ?? []) + list }
    }
    let wanted = Set(appeared.map { rowKey($0.model, $0.id) })
    var keys: [String] = []
    for (coverageId, load) in covered {
      guard let field = load.field, let target = relationTarget(tableByName[load.model]!.meta, field) else { continue }
      if wanted.contains(rowKey(target, load.key.jsString)) { keys.append(coverageId) }
    }
    if !subtrees.isEmpty { request(subtrees, full: false) }
    if !keys.isEmpty || !ids.isEmpty { sendRevalidation(Scope(keys: keys, ids: ids), full: false) }
  }

  /// Models a deny atom on one of these tokens' kinds keeps rows out of, and the models below them.
  private func deniedModels(_ lost: [String]) -> OrderedSet<String> {
    var out = OrderedSet<String>()
    guard !lost.isEmpty, let plan else { return out }
    let kinds = Set(lost.map { token in String(token[..<(token.lastIndex(of: "|") ?? token.endIndex)]) })
    for model in plan.modelOrder {
      let denies = plan.models[model]!.read.contains { term in
        term.atoms.contains { atom in
          if case .deny(let token) = atom { return kinds.contains(token.kind) }
          return false
        }
      }
      if !denies || tableByName[model] == nil { continue }
      out.insert(model)
      for below in modelsBelow(model) { out.insert(below) }
    }
    return out
  }

  /// Synced models held whole (every row the viewer reads).
  private func wholeModels() -> [String] { tables.filter { !$0.meta.serverOnly && !isLazy($0.meta) }.map(\.name) }

  private func lazyModels() -> [String] { tables.filter { !$0.meta.serverOnly && isLazy($0.meta) }.map(\.name) }

  /// Models with rows below a row of `model` through foreign keys, transitively.
  private func modelsBelow(_ model: String) -> [String] {
    var out = OrderedSet<String>()
    var pendingModels = [model]
    while let parent = pendingModels.popLast() {
      for table in tables where !out.contains(table.name) && table.meta.forward.contains(where: { $0.parent == parent }) {
        out.insert(table.name)
        pendingModels.append(table.name)
      }
    }
    return out.elements
  }

  /// Held rows below a row through foreign keys, transitively.
  private func heldSubtree(_ model: String, _ id: String) -> OrderedDictionary<String, [String]> {
    var out = OrderedDictionary<String, [String]>()
    var seen: Set<String> = [rowKey(model, id)]
    var queue = [(model, id)]
    var index = 0
    while index < queue.count {
      let (parentModel, parentId) = queue[index]
      index += 1
      for table in tables {
        for relation in table.meta.forward where relation.parent == parentModel {
          for row in table.bucket(table.meta.fieldIndex[relation.fk]!, .string(parentId)) {
            guard row.base != nil, seen.insert(rowKey(table.name, row.id)).inserted else { continue }
            out[table.name] = (out[table.name] ?? []) + [row.id]
            queue.append((table.name, row.id))
          }
        }
      }
    }
    return out
  }

  /// A held row's routing columns (what the plan reads on it) changed: it may have left reach and come back between two states this replica saw.
  private func routingChanged(_ model: String, _ previous: [JSONValue], _ next: [JSONValue]) -> Bool {
    guard let plan else { return false }
    let meta = tableByName[model]!.meta
    let fields = planFields(plan, model)
    for field in fields.routing + fields.parentConditions {
      if let index = meta.fieldIndex[field], previous[index] != next[index] { return true }
    }
    return false
  }

  private var planFieldsCache: (hash: String, fields: [String: (routing: [String], parentConditions: [String])])?

  private func planFields(_ plan: AccessPlan, _ model: String) -> (routing: [String], parentConditions: [String]) {
    if planFieldsCache?.hash != plan.hash { planFieldsCache = (plan.hash, [:]) }
    if let cached = planFieldsCache!.fields[model] { return cached }
    var routing = Set<String>()
    if let access = plan.models[model] {
      for term in access.read + access.fields.values.flatMap({ $0 }) { for atom in term.atoms { atom.fields(into: &routing) } }
    }
    var parentConditions = Set<String>()
    for child in plan.models.values {
      for term in child.read + child.fields.values.flatMap({ $0 }) {
        for atom in term.atoms {
          if case .parent(_, _, let parent, let condition) = atom, parent == model { condition.fields(into: &parentConditions) }
        }
      }
    }
    let fields = (routing: routing.sorted(), parentConditions: parentConditions.sorted())
    planFieldsCache!.fields[model] = fields
    return fields
  }

  // MARK: Revalidation

  /// Revalidates everything held (a plan change, or a log pruned past this replica). `blocking`: stream packets wait for it.
  public func requestFullRevalidation(blocking: Bool = true) {
    if blocking { awaitingFull = true }
    var ids = OrderedDictionary<String, [String]>()
    for table in tables where isLazy(table.meta) {
      let held = table.rows.values.filter { $0.base != nil }.map(\.id)
      if !held.isEmpty { ids[table.name] = held }
    }
    let keys = covered.keys.filter { isLazy(tableByName[covered[$0]!.model]!.meta) }
    sendRevalidation(Scope(models: wholeModels(), keys: keys, ids: ids), full: true)
  }

  /// Revalidates what is held of these models: eager ones whole, lazy ones by coverage key and held id.
  public func requestRevalidation(_ models: [String]) {
    var ids = OrderedDictionary<String, [String]>()
    var whole: [String] = []
    for model in models {
      guard let table = tableByName[model] else { continue }
      if !isLazy(table.meta) {
        whole.append(model)
        continue
      }
      let held = table.rows.values.filter { $0.base != nil }.map(\.id)
      if !held.isEmpty { ids[model] = held }
    }
    let keys = covered.filter { models.contains($0.value.model) && isLazy(tableByName[$0.value.model]!.meta) }.map(\.key)
    sendRevalidation(Scope(models: whole, keys: keys, ids: ids), full: false)
  }

  /// Builds the request's items; the held rows of each key are read again by id too (a row a key no longer returns may have moved).
  private func sendRevalidation(_ scope: Scope, full: Bool) {
    var ids = OrderedDictionary<String, OrderedSet<String>>()
    for (model, list) in scope.ids {
      var set = OrderedSet<String>()
      for id in list { set.insert(id) }
      ids[model] = set
    }
    var items: [RevalidateItem] = scope.models.map { .key(.model($0)) }
    for coverageId in scope.keys {
      guard let load = covered[coverageId] else { continue }
      items.append(.key(load))
      guard let field = load.field else { continue }
      let table = tableByName[load.model]!
      let index = table.meta.fieldIndex[field]!
      for row in table.rows.values {
        guard let base = row.base, base[index] == load.key else { continue }
        var list = ids[load.model] ?? OrderedSet()
        list.insert(row.id)
        ids[load.model] = list
      }
    }
    for (model, list) in ids where !list.isEmpty { items.append(.ids(model: model, ids: list.elements)) }
    // A full revalidation is sent even when nothing is held: its answer is where the stream resumes.
    if items.isEmpty && !full { return }
    request(items, full: full)
  }

  private func request(_ items: [RevalidateItem], full: Bool) {
    let record = RequestRecord(id: nextRequestId, items: items, full: full, askedAt: requestGeneration)
    nextRequestId += 1
    inFlight[record.id] = record
    requests.append(ReplicaRequest(id: record.id, request: revalidateRequest(record)))
  }

  private func revalidateRequest(_ record: RequestRecord) -> RevalidateRequest {
    var digests: [String: String] = [:]
    for (index, item) in record.items.enumerated() {
      if let held = itemRows(item) { digests[String(index)] = digest(held) }
    }
    return RevalidateRequest(items: record.items, digests: digests, planHash: plan?.hash)
  }

  /// The held server rows an item's answer covers (nil for items the server can't compare: token scopes and subtrees).
  private func itemRows(_ item: RevalidateItem) -> [RowState]? {
    switch item {
    case .key(let load):
      guard let table = tableByName[load.model] else { return [] }
      guard let field = load.field else { return table.rows.values.filter { $0.base != nil } }
      guard let index = table.meta.fieldIndex[field] else { return [] }
      return table.rows.values.filter { $0.base != nil && $0.base![index] == load.key }
    case .ids(let model, let ids):
      guard let table = tableByName[model] else { return [] }
      return ids.compactMap { table.rows[$0] }.filter { $0.base != nil }
    case .token, .subtree:
      return nil
    }
  }

  private func digest(_ rows: [RowState]) -> String {
    var digest = Digest()
    for row in rows { digest.add(model: row.model, id: row.id, encoded: canonicalRow(row.table.meta.fieldNames, row.base!, hidden: row.hidden)) }
    return digest.description
  }

  /// A request failed: send it again (with fresh digests).
  public func retry(_ id: Int) {
    guard let record = inFlight[id] else { return }
    inFlight[id] = nil
    request(record.items, full: record.full)
  }

  /// Requests sent and not answered yet.
  public var requestsInFlight: Int { inFlight.count }

  /// The answer to request `id`, read at `result.stamp`; the shell applies it once the stream reached that stamp.
  /// Answers read before the last token change or full revalidation, or under a plan this replica left, are asked
  /// again; while a full revalidation is pending, other answers are asked again after it.
  public func answer(_ id: Int, _ result: RevalidateResult) {
    guard let record = inFlight[id] else { return }
    inFlight[id] = nil
    if let plan = result.plan { knownPlans[plan.hash] = plan }
    if !record.full && awaitingFull {
      deferred.append(record)
      return
    }
    if stale(result.stamp, result.planHash) || record.askedAt < requestGeneration {
      if record.full { requestFullRevalidation(blocking: true) } else { request(record.items, full: false) }
      return
    }
    let stamp = result.stamp
    var returned = Set<String>()
    var appeared: [String] = []
    var rows: [RowReference] = []
    var keys: [String] = []
    var requested: [String: Set<String>] = [:]
    for item in record.items {
      if case .ids(let model, let ids) = item { requested[model, default: []].formUnion(ids) }
    }
    // The cascades' complete keys first: their rows in this answer belong on the device.
    for load in result.covered {
      if let table = tableByName[load.model], isLazy(table.meta) { cover(load, holder: nil) }
    }
    for (index, item) in record.items.enumerated() {
      if case .key(let load) = item { keys.append(load.coverageKey) }
      guard index < result.items.count else { continue }
      switch result.items[index] {
      case .same:
        for row in itemRows(item) ?? [] { returned.insert(rowKey(row.model, row.id)) }
      case .rows(let actions):
        takeAnswer(actions, stamp: stamp, requested: requested, returned: &returned, appeared: &appeared, rows: &rows)
      }
    }
    replaySince(stamp, result.tokens, keys, rows)
    for item in record.items {
      switch item {
      case .key(let load):
        guard let table = tableByName[load.model] else { continue }
        let index: Int
        if let field = load.field {
          guard let found = table.meta.fieldIndex[field] else { continue }
          index = found
        } else {
          index = -1
        }
        for row in table.rows.values {
          guard let base = row.base, !returned.contains(rowKey(table.name, row.id)), index == -1 || base[index] == load.key else { continue }
          removeHeld(table.name, row.id, stamp: stamp, absent: false)
        }
      case .ids(let model, let ids):
        for id in ids where !returned.contains(rowKey(model, id)) { removeHeld(model, id, stamp: stamp, absent: true) }
      default: break
      }
    }
    // A full revalidation read everything held: rows it brought need no reads of their own, except above rows the
    // stream brought newer copies of (the answer didn't replace those, and they were evaluated against older parents).
    let above = record.full ? aboveNewer(stamp) : nil
    var events = AccessEvents(appeared: above.map { above in appeared.filter { above.contains($0) } } ?? appeared)
    checkSession(result.tokens, stamp: stamp)
    (events.gained, events.lost) = adoptTokens(result.tokens, repositions: record.full && stamp >= cursor)
    if record.full {
      baseline = max(baseline, stamp)
      requestGeneration += 1
    }
    if record.full && awaitingFull {
      adoptPlan(result.planHash)
      if stamp >= cursor && result.syncId != syncId { move(to: result.syncId) }
    }
    settleAccess(events)
    if record.full && awaitingFull { finishFull(stamp) }
  }

  /// Held ancestors (through foreign keys) of held rows whose server copy is newer than `stamp`, as row keys.
  private func aboveNewer(_ stamp: Int) -> Set<String> {
    var out = Set<String>()
    var pending: [RowState] = []
    for table in tableByName.values { for row in table.rows.values where row.base != nil && row.stamp > stamp { pending.append(row) } }
    while let row = pending.popLast() {
      guard let base = row.base else { continue }
      for relation in row.table.meta.forward {
        let parentId = base[row.table.meta.fieldIndex[relation.fk]!]
        if parentId.isNull { continue }
        let id = parentId.jsString
        let key = rowKey(relation.parent, id)
        guard let parent = tableByName[relation.parent]?.rows[id], parent.base != nil, !out.contains(key) else { continue }
        out.insert(key)
        pending.append(parent)
      }
    }
    return out
  }

  /// The full revalidation landed: deferred answers are asked again and the packets that waited apply.
  private func finishFull(_ stamp: Int) {
    awaitingFull = false
    baseline = max(baseline, stamp)
    let waiting = deferred
    deferred = []
    for record in waiting { request(record.items, full: false) }
    let packets = queued
    queued = []
    for packet in packets { receive(packet) }
  }

  /// Applies an answer's rows. Lazy models keep only what is still held, covered or asked for by id, plus the parents
  /// those rows need (the answer ships every readable ancestor); rows evicted since the request stay out.
  private func takeAnswer(
    _ actions: [SyncAction], stamp: Int, requested: [String: Set<String>], returned: inout Set<String>, appeared: inout [String], rows: inout [RowReference]
  ) {
    var upserts: [(model: String, id: String, row: [JSONValue], hidden: [String]?)] = []
    for action in actions {
      if case .upsert(let model, let id, _, let row, let hidden) = action, tableByName[model] != nil { upserts.append((model, id, row, hidden)) }
    }
    func keep(_ upsert: (model: String, id: String, row: [JSONValue], hidden: [String]?)) -> Bool {
      let table = tableByName[upsert.model]!
      return !isLazy(table.meta) || table.rows[upsert.id]?.base != nil || requested[upsert.model]?.contains(upsert.id) == true || wanted(table, upsert.row)
    }
    var byKey: [String: (model: String, id: String, row: [JSONValue], hidden: [String]?)] = [:]
    for upsert in upserts { byKey[rowKey(upsert.model, upsert.id)] = upsert }
    let kept = upserts.filter(keep)
    var parents = Set<String>()
    var stack = kept
    while let upsert = stack.popLast() {
      let meta = tableByName[upsert.model]!.meta
      for relation in meta.forward {
        let index = meta.fieldIndex[relation.fk]!
        guard index < upsert.row.count, !upsert.row[index].isNull else { continue }
        let parentKey = rowKey(relation.parent, upsert.row[index].jsString)
        if !parents.insert(parentKey).inserted { continue }
        if let parent = byKey[parentKey] { stack.append(parent) }
      }
    }
    let keptKeys = Set(kept.map { rowKey($0.model, $0.id) })
    for upsert in upserts {
      let key = rowKey(upsert.model, upsert.id)
      returned.insert(key)
      if !keptKeys.contains(key) && !parents.contains(key) { continue }
      if applyUpsert(upsert.model, upsert.id, upsert.row, upsert.hidden, stamp: stamp, authoritative: true, fromStream: false) { appeared.append(key) }
      rows.append(RowReference(model: upsert.model, id: upsert.id))
    }
  }

  // MARK: Interest and replays

  /// Lazy: an answer read behind the stream misses the changes its rows received in between (the stream filtered them
  /// out, the replica had no interest yet). Asks for a replay from the answer's stamp for just those addresses.
  private func replaySince(_ stamp: Int, _ tokens: [String], _ keys: [String], _ rows: [RowReference]) {
    if stamp >= cursor { return }
    let lazyRows = rows.filter { isLazy(tableByName[$0.model]!.meta) }
    let lazyKeys = keys.filter { key in covered[key].map { isLazy(tableByName[$0.model]!.meta) } ?? false }
    if lazyRows.isEmpty && lazyKeys.isEmpty { return }
    var addresses = OrderedSet<String>()
    for row in lazyRows { addresses.insert(rowKey(row.model, row.id)) }
    for key in lazyKeys { for address in keyAddresses(key) { addresses.insert(address) } }
    let id = String(nextReplayId)
    nextReplayId += 1
    replays[id] = ReplayRecord(keys: lazyKeys, rows: lazyRows)
    for address in addresses { interestAdded.insert(address) }
    replaysOut.append(Replay(id: id, addresses: addresses.elements, sinceStamp: stamp, tokens: tokens))
  }

  /// The answer to a replay: what its addresses received after the answer was read.
  public func applyReplay(_ result: ReplayResult) {
    guard let record = replays[result.id] else { return }
    replays[result.id] = nil
    var ids = OrderedDictionary<String, [String]>()
    for row in record.rows { ids[row.model] = (ids[row.model] ?? []) + [row.id] }
    guard let actions = result.actions else {
      requestFullRevalidation(blocking: false)
      return
    }
    var appeared: [String] = []
    // Past the replica's position the stream delivers them (the addresses are in its interest now). Rows the replay
    // brings are the answer's too: a token change or a bulk invalidation in the replay covers them.
    for action in actions {
      switch action {
      case .upsert(let model, let id, let stamp, let row, let hidden):
        if stamp > cursor { continue }
        guard let table = tableByName[model], table.rows[id]?.base != nil || wanted(table, row) else { continue }
        if applyUpsert(model, id, row, hidden, stamp: stamp, authoritative: false, fromStream: false) { appeared.append(rowKey(model, id)) }
        if !(ids[model] ?? []).contains(id) { ids[model] = (ids[model] ?? []) + [id] }
      case .delete(let model, let id, let stamp):
        if stamp > cursor { continue }
        applyServerDelete(model, id, stamp)
      default: break
      }
    }
    // The tokens changed since the answer was read (even lost and regained): what it covers may have been routed elsewhere meanwhile.
    if actions.contains(where: { if case .tokens = $0 { true } else { false } }) { sendRevalidation(Scope(keys: record.keys, ids: ids), full: false) }
    var invalidated = Set<String>()
    for action in actions { if case .invalidate(let models, _) = action { invalidated.formUnion(models) } }
    if !invalidated.isEmpty {
      var invalidatedIds = OrderedDictionary<String, [String]>()
      for (model, list) in ids where invalidated.contains(model) { invalidatedIds[model] = list }
      sendRevalidation(Scope(keys: record.keys.filter { invalidated.contains(covered[$0]?.model ?? "") }, ids: invalidatedIds), full: false)
    }
    settleAccess(AccessEvents(appeared: appeared))
  }

  /// An answer that isn't stale names the viewer's tokens at its stamp: no tokens action came between its stamp and
  /// the cursor (it would be stale), so a difference is the session's own (a claim it gained or lost, which the log
  /// doesn't carry). Tokens it lacks are gone. Tokens it adds come with the stream instead, unless a full revalidation
  /// at the cursor repositions it (`repositions`): rows only they grant would be held without the stream routing
  /// their changes (a socket's session can lag the requests').
  /// An answer no newer than the stream, read after the tokens last changed in it, names the tokens the stream would
  /// have given by then: other tokens mean the stream's session isn't the requests'.
  private func checkSession(_ read: [String], stamp: Int) {
    guard stamp <= cursor, let onSessionDiverged else { return }
    if read.count == tokens.count && read.allSatisfy({ tokens.contains($0) }) { return }
    onSessionDiverged()
  }

  private func adoptTokens(_ read: [String], repositions: Bool) -> (gained: [String], lost: [String]) {
    let next = Set(read)
    let current = Set(tokens.elements)
    let gained = repositions ? read.filter { !current.contains($0) } : []
    let lost = tokens.elements.filter { !next.contains($0) }
    if !gained.isEmpty || !lost.isEmpty {
      if repositions {
        tokens = OrderedSet()
        for token in read { tokens.insert(token) }
      } else {
        for token in lost { tokens.remove(token) }
      }
      tokensChanged = true
      persistMeta = true
      accessStale = true
      requestGeneration += 1
    }
    return (gained, lost)
  }



  /// A coverage key's interest addresses: the key itself and, for a collection under a parent, the parent row.
  private func keyAddresses(_ coverageId: String) -> [String] {
    guard let load = covered[coverageId] else { return [] }
    guard let field = load.field else { return [LoadKey.model(load.model).coverageKey] }
    var out = [field == "id" ? rowKey(load.model, load.key.jsString) : coverageId]
    if let target = relationTarget(tableByName[load.model]!.meta, field) { out.append(rowKey(target, load.key.jsString)) }
    return out
  }

  /// The addresses the stream should send changes of (`Hello.interest`), or nil when it should send everything (no
  /// model is lazy): whole models as `model:*`, held and locally created rows of lazy models, coverage keys and their parents.
  public func interest() -> [String]? {
    let lazy = tables.filter { !$0.meta.serverOnly && isLazy($0.meta) }
    if lazy.isEmpty { return nil }
    var out = OrderedSet<String>()
    for model in wholeModels() { out.insert(LoadKey.model(model).coverageKey) }
    for table in lazy { for id in table.rows.keys { out.insert(rowKey(table.name, id)) } }
    for key in covered.keys { for address in keyAddresses(key) { out.insert(address) } }
    return out.elements
  }

  private func settle(_ transactionId: String, _ rejection: TransactionRejection?) {
    guard let transaction = unsettled.first(where: { $0.id == transactionId }) else { return }
    remove(transaction)
    if rejection != nil { dropUndo(for: transactionId) }
    settled.append(Settled(transactionId: transactionId, rejection: rejection))
  }

  /// Starts replacing the server's rows of a model (the server can't catch this replica up and may have been restored
  /// from a backup): the first copy of each row the reload sees replaces the held one whatever their stamps, the
  /// model's removals are forgotten, and `finishReload` drops the rows it didn't see.
  public func startReload(_ model: String) throws -> Int {
    let table = try self.table(model)
    table.generation += 1
    table.replacing = table.generation
    tombstones[model] = nil
    for key in absent.keys where key.hasPrefix("\(model):") { absent[key] = nil }
    accessStale = true
    return table.generation
  }

  public func finishReload(_ model: String, _ generation: Int) throws {
    let table = try self.table(model)
    guard table.generation == generation else { return }
    table.replacing = 0
    for row in table.rows.values where row.base != nil && row.seen != generation { dropBase(row) }
  }

  // MARK: Persistence

  private func persistRow(_ row: RowState) -> PersistRow {
    PersistRow(model: row.model, id: row.id, row: row.base, stamp: row.stamp, hidden: row.hidden)
  }

  /// Restores persisted state: rows, tokens, plan, sync id, then the outbox (re-expanded against the loaded rows).
  public func load(_ state: ReplicaSnapshot) {
    for table in tables {
      if let rows = state.rows[table.name], !rows.isEmpty { ingest(table.name, rows, persist: false) }
    }
    for token in state.tokens { tokens.insert(token) }
    accessStale = true
    if let plan = state.plan {
      knownPlans[plan.hash] = plan
      adoptPlan(plan.hash)
    }
    syncId = state.syncId
    for wire in state.outbox {
      var transaction: LocalTransaction?
      do {
        transaction = try commit(wire.clientTransactionId, wire.operations, mode: .replay, clientId: wire.clientId)
      } catch {
        // An op that no longer applies locally (e.g. its row is gone) is still sent; the server decides.
        try? begin(wire.clientTransactionId, mode: .replay, clientId: wire.clientId)
        for operation in wire.operations {
          do { try apply(operation) } catch { open?.operations.append(operation) }
        }
        transaction = try? seal()
      }
      transaction?.baseSyncId = wire.baseSyncId
    }
  }

  /// Forgets everything (sign-out, or the server reports another viewer): rows, pending transactions (settled as
  /// `AccessLost`), drafts, undo history, tokens, plan, sync id, tombstones, coverage and reads in flight.
  public func clear() {
    if open != nil { abort() }
    for table in tables { for row in table.rows.values { drop(row) } }
    for transaction in pending where transaction.mode != .preview {
      settled.append(
        Settled(transactionId: transaction.id, rejection: TransactionRejection(clientTransactionId: transaction.id, code: "AccessLost", message: "local data was cleared")))
    }
    pending = []
    undoStack = []
    redoStack = []
    undoGroupEntry = nil
    tokens = OrderedSet()
    plan = nil
    planHash = nil
    syncId = nil
    tombstones = [:]
    absent = [:]
    staged = OrderedSet()
    tokensChangedAt = 0
    tokensChangePending = false
    accessStale = true
    evaluatedAt = 0
    baseline = 0
    awaitingFull = false
    queued = []
    deferred = []
    previousPlans = []
    inFlight = OrderedDictionary()
    replays = [:]
    dropCoverage()
    loads = OrderedDictionary()
    rowHolders = [:]
    requests = []
    interestAdded.removeAll()
    replaysOut = []
    persistRows.removeAll()
    persistDeleted = []
    persistMeta = false
  }

  /// Every server-confirmed row (a full storage dump).
  public func snapshot() -> [PersistRow] {
    tables.flatMap { table in table.rows.values.filter { $0.base != nil }.map(persistRow) }
  }

  /// The row's unsaved draft as field values, if any.
  public func draft(of row: RowState) -> RowData? {
    guard let draft = row.draft else { return nil }
    var out = RowData()
    for (field, value) in draft { out[row.table.meta.fieldNames[field]] = value }
    return out
  }
}

/// The model a foreign key field points at, if it is one.
private func relationTarget(_ meta: ModelMeta, _ field: String) -> String? {
  meta.forward.first { $0.fk == field }?.parent
}

/// The coverage keys that include a row: its whole model, and the value of each of its load keys.
private func rowCoverageKeys(_ table: Table, _ data: [JSONValue]) -> [String] {
  var out = [LoadKey.model(table.name).coverageKey]
  for field in table.meta.loadKeys {
    let value = data[table.meta.fieldIndex[field]!]
    if !value.isNull { out.append(LoadKey(model: table.name, field: field, key: value).coverageKey) }
  }
  return out
}
