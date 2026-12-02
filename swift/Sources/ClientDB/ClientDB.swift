import ClientDBCore
import Foundation
import Observation

/// How far `ClientDB.ready(_:)` waits.
public enum ReadyLevel: Sendable, Hashable {
  /// Models loaded `eager:critical` are usable.
  case critical
  /// Every eagerly loaded model is usable.
  case all
}

/// The local database: a replica of the viewer's rows, typed entities and live queries over it, local
/// transactions with undo, and (optionally) persistence and sync. Lives on the main actor; IO runs in
/// the background and lands here in batches.
@MainActor
@Observable
public final class ClientDB {
  public let schema: Schema
  public let clientId: String
  /// Sync state (idle without a server).
  public internal(set) var syncStatus: SyncStatus = .idle
  /// A realtime (WebSocket) connection is open.
  public internal(set) var isLive = false
  public private(set) var canUndo = false
  public private(set) var canRedo = false
  /// Local transactions not yet confirmed by the server.
  public private(set) var pendingCount = 0
  /// The viewer the server verified for this session (nil until it answered, or for anonymous sessions).
  public internal(set) var viewer: SessionViewer?
  /// The signed-in viewer's id, as verified by the server.
  public var viewerId: String? { viewer?.id }
  @ObservationIgnored private var readyReached: Set<ReadyLevel> = []
  @ObservationIgnored private var readyWaiters: [(level: ReadyLevel, continuation: CheckedContinuation<Void, Error>)] = []
  @ObservationIgnored private var readyFailure: Error?

  @ObservationIgnored public internal(set) var replica: Replica
  @ObservationIgnored let environment: ClientEnvironment
  @ObservationIgnored let storage: (any ClientStorage)?
  @ObservationIgnored var sync: SyncClient?
  @ObservationIgnored private var entities: [String: [String: WeakEntity]] = [:]
  @ObservationIgnored private var versions: [String: ModelVersion] = [:]
  @ObservationIgnored private var queries: [QuerySpec: WeakQuery] = [:]
  @ObservationIgnored private var txRows: [String: [RowState]] = [:]
  @ObservationIgnored private var waiters: [String: [CheckedContinuation<Void, Error>]] = [:]
  @ObservationIgnored private var settledResults = OrderedDictionary<String, TransactionRejection?>()
  @ObservationIgnored private var storageChain: Task<Void, Never>?
  @ObservationIgnored private var pendingCoverage = OrderedDictionary<String, CoverageLoad>()
  @ObservationIgnored private var loadingCoverage = Set<String>()
  @ObservationIgnored private var failedCoverage: [String: String] = [:]
  @ObservationIgnored private var coverageWaiters: [String: [CheckedContinuation<Void, Error>]] = [:]
  @ObservationIgnored private var coverageFlushScheduled = false
  @ObservationIgnored private let undoLimit: Int
  /// Called with errors from storage and sync (they also surface through `syncStatus`).
  @ObservationIgnored public var onError: (@MainActor (Error) -> Void)?

  /// An in-memory database (tests, previews). Use `open` for persistence and sync.
  public init(schema: Schema, clientId: String? = nil, environment: ClientEnvironment = .live, undoLimit: Int = 100) {
    self.schema = schema
    self.environment = environment
    self.undoLimit = undoLimit
    self.clientId = clientId ?? environment.newId()
    replica = Replica(schema: schema, clientId: self.clientId, undoLimit: undoLimit)
    storage = nil
  }

  private init(schema: Schema, clientId: String, environment: ClientEnvironment, undoLimit: Int, storage: any ClientStorage) {
    self.schema = schema
    self.environment = environment
    self.undoLimit = undoLimit
    self.clientId = clientId
    self.storage = storage
    replica = Replica(schema: schema, clientId: clientId, undoLimit: undoLimit)
  }

  /// Opens a database: restores the stored rows and outbox, then starts syncing when `sync` is given.
  public static func open(
    schema: Schema, storage: any ClientStorage = MemoryStorage(), sync options: SyncOptions? = nil, environment: ClientEnvironment = .live, undoLimit: Int = 100
  ) async throws -> ClientDB {
    let stored = try await storage.load()
    let clientId = stored?.clientId ?? environment.newId()
    let db = ClientDB(schema: schema, clientId: clientId, environment: environment, undoLimit: undoLimit, storage: storage)
    var refetch: [String] = []
    if var stored {
      if stored.schemaHash != schema.hash {
        refetch = schema.models.filter { stored.modelHashes[$0.name] != $0.hash }.map(\.name)
        try await storage.dropModels(refetch)
        for m in refetch { stored.snapshot.rows[m] = nil }
      }
      db.replica.load(stored.snapshot)
      _ = db.replica.take()
    }
    db.pendingRefetch = db.replica.syncId == nil ? [] : refetch
    if db.replica.syncId != nil { db.markReady(refetch.isEmpty ? .all : .critical) }
    try await db.writeIdentity(to: storage)
    db.refreshCounters()
    if let options {
      let client = SyncClient(db: db, options: options)
      db.sync = client
      client.start(refetch: db.pendingRefetch)
    }
    return db
  }

  /// Models whose stored rows were dropped after a schema change and not yet refetched. Kept out of
  /// the stored identity so a restart before the refetch still knows to refetch them.
  @ObservationIgnored var pendingRefetch: [String] = []

  func writeIdentity(to storage: any ClientStorage) async throws {
    var hashes: [String: String] = [:]
    for m in schema.models where !pendingRefetch.contains(m.name) { hashes[m.name] = m.hash }
    try await storage.writeIdentity(clientId: clientId, schemaHash: pendingRefetch.isEmpty ? schema.hash : "", modelHashes: hashes)
  }

  func refetched(_ models: [String]) {
    pendingRefetch.removeAll { models.contains($0) }
    enqueueStorage { [weak self] storage in try await self?.writeIdentity(to: storage) }
  }

  /// Stops syncing. Pending writes stay in storage and are sent next time.
  public func close() async {
    sync?.stop()
    sync = nil
    await storageChain?.value
  }

  // MARK: Reading

  /// Typed access to one model: `db.collection(Issue.self)` (generated code adds `db.issues`).
  public func collection<T: Entity>(_ type: T.Type) -> ModelCollection<T> { ModelCollection(db: self) }

  /// The visible row with this id, as an entity. Observing code re-runs when rows of the model appear or disappear.
  public func get<T: Entity>(_ type: T.Type, _ id: String) -> T? {
    _ = version(T.modelName).value
    guard let row = replica.get(T.modelName, id) else { return nil }
    return entity(T.self, row)
  }

  /// A live query, interned by spec.
  public func query<T: Entity>(_ type: T.Type = T.self, _ query: Query<T> = .all) -> LiveQuery<T> {
    if let existing = queries[query.spec]?.value as? LiveQuery<T> { return existing }
    guard let table = replica.tableIfExists(T.modelName), let compiled = try? CompiledQuery(query.spec, meta: table.meta) else {
      preconditionFailure("Model \(T.modelName) is not in the schema")
    }
    let live = LiveQuery<T>(db: self, compiled: compiled, table: table)
    queries[query.spec] = WeakQuery(value: live)
    if let coverage = compiled.coverage { live.setStatus(coverageStatus(model: T.modelName, field: coverage.field, key: coverage.key)) }
    return live
  }

  func entity<T: Entity>(_ type: T.Type, _ row: RowState) -> T {
    if let cached = entities[T.modelName]?[row.id]?.value as? T {
      if cached._row.state !== row {
        cached._row.state = row
        cached._apply(row.data)
        cached._row.refreshStatus()
      }
      return cached
    }
    let entity = T(_row: EntityRow(db: self, state: row))
    entities[T.modelName, default: [:]][row.id] = WeakEntity(value: entity)
    return entity
  }

  private func version(_ model: String) -> ModelVersion {
    if let v = versions[model] { return v }
    let v = ModelVersion()
    versions[model] = v
    return v
  }

  // MARK: Writing

  /// Commits protocol operations as one transaction.
  @discardableResult
  public func commit(_ operations: [WriteOperation]) throws -> Mutation {
    let transactionId = environment.newId()
    defer { flush() }
    let tx = try replica.commit(transactionId, operations)
    committed(tx)
    return Mutation(transactionId: transactionId, db: self)
  }

  /// Several writes as one transaction (one undo step, one server round trip).
  @discardableResult
  public func transaction(_ body: (Transaction) throws -> Void) throws -> Mutation {
    let transactionId = environment.newId()
    try replica.begin(transactionId)
    defer { flush() }
    do {
      try body(Transaction(db: self))
    } catch {
      replica.abort()
      throw error
    }
    committed(try replica.seal())
    return Mutation(transactionId: transactionId, db: self)
  }

  /// Groups every transaction committed in `body` into one undo step.
  public func undoGroup<R>(_ body: () throws -> R) rethrows -> R {
    let opened = replica.beginUndoGroup()
    defer {
      if opened { replica.endUndoGroup() }
      refreshCounters()
    }
    return try body()
  }

  @discardableResult
  public func undo() throws -> UndoResult? { try invert(redo: false) }

  @discardableResult
  public func redo() throws -> UndoResult? { try invert(redo: true) }

  private func invert(redo: Bool) throws -> UndoResult? {
    let transactionId = environment.newId()
    defer { flush() }
    guard let result = redo ? try replica.redo(transactionId) : try replica.undo(transactionId) else { return nil }
    committed(result.transaction)
    return UndoResult(mutation: result.transaction.map { _ in Mutation(transactionId: transactionId, db: self) }, skipped: result.skipped)
  }

  /// Commits the unsaved drafts of these rows as one transaction.
  @discardableResult
  public func saveDrafts(_ rows: [(model: String, id: String)]) throws -> Mutation? {
    let transactionId = environment.newId()
    try replica.begin(transactionId)
    defer { flush() }
    for (model, id) in rows { try replica.includeDraft(model, id) }
    let tx = try replica.seal()
    committed(tx)
    return tx.map { _ in Mutation(transactionId: transactionId, db: self) }
  }

  func createOp(_ model: String, _ input: RowData) throws -> (WriteOperation, String) {
    guard let meta = schema[model] else { throw CoreError(.validation, "Unknown model \(model)") }
    var input = input
    // `.viewer` fields hold the signed-in viewer's id; the server sets the same value.
    for field in meta.fields where field.defaultValue == .viewer {
      if let viewer {
        input[field.name] = .string(viewer.id)
      } else if field.nullable {
        input[field.name] = .null
      } else {
        throw CoreError(.validation, "\"\(field.name)\" of \(model) is set from the signed-in viewer, but no viewer is known yet")
      }
    }
    var data = try completeRow(meta, input, environment: environment)
    let id = data["id"]!.stringValue!
    data["id"] = nil
    return (.create(model: model, id: id, data: data), id)
  }

  private func committed(_ tx: LocalTransaction?) {
    guard let tx else { return }
    txRows[tx.id] = tx.rows
    for row in tx.rows { entities[row.model]?[row.id]?.value?._row.refreshStatus() }
    let wire = WireTransaction(clientId: clientId, clientTransactionId: tx.id, operations: tx.operations)
    enqueueStorage { try await $0.outboxPut(wire) }
    sync?.outboxChanged()
  }

  // MARK: Settlement

  func waitForSettlement(_ transactionId: String) async throws {
    if let result = settledResults[transactionId] {
      if let rejection = result { throw rejection }
      return
    }
    guard replica.isPending(transactionId) else { return }
    try await withCheckedThrowingContinuation { waiters[transactionId, default: []].append($0) }
  }

  // MARK: Change sets

  /// Applies the replica's pending change set to entities, queries, storage and sync.
  func flush() {
    let changes = replica.take()
    if changes.isEmpty {
      refreshCounters()
      return
    }
    var membership = Set<String>()
    for change in changes.rows {
      let row = change.row
      if change.prevVisible != row.visible { membership.insert(row.model) }
      if let entity = entities[row.model]?[row.id]?.value {
        if entity._row.state !== row { entity._row.state = row }
        if row.visible { entity._apply(row.data) }
        entity._row.refreshStatus()
      }
    }
    for row in changes.drafts { entities[row.model]?[row.id]?.value?._row.refreshStatus() }
    membership.formUnion(changes.resets)
    for model in membership { version(model).value &+= 1 }

    queries = queries.filter { $0.value.value != nil }
    for (_, q) in queries { q.value?.apply(changes) }

    if !changes.settled.isEmpty {
      for s in changes.settled {
        for row in txRows.removeValue(forKey: s.transactionId) ?? [] { entities[row.model]?[row.id]?.value?._row.refreshStatus() }
        settledResults[s.transactionId] = .some(s.rejection)
        if settledResults.count > 1000, let oldest = settledResults.keys.first { settledResults[oldest] = nil }
        for w in waiters.removeValue(forKey: s.transactionId) ?? [] {
          if let rejection = s.rejection { w.resume(throwing: rejection) } else { w.resume() }
        }
      }
      let ids = changes.settled.map(\.transactionId)
      enqueueStorage { try await $0.outboxDelete(ids) }
    }
    if let persist = changes.persist { enqueueStorage { try await $0.write(persist) } }
    for model in changes.reload { sync?.reload(model) }
    if !changes.coverage.isEmpty { for (_, q) in queries { refreshCoverage(q.value) } }
    refreshCounters()
  }

  private func refreshCounters() {
    if canUndo != replica.canUndo { canUndo = replica.canUndo }
    if canRedo != replica.canRedo { canRedo = replica.canRedo }
    if pendingCount != replica.pendingCount { pendingCount = replica.pendingCount }
  }

  private func refreshCoverage(_ query: (any AnyLiveQuery)?) {
    guard let query, let coverage = query.compiled.coverage else { return }
    query.setStatus(coverageStatus(model: query.compiled.spec.model, field: coverage.field, key: coverage.key))
  }

  private func refreshCoverage(keys: Set<String>) {
    for (_, weak) in queries {
      guard let query = weak.value, let coverage = query.compiled.coverage else { continue }
      if keys.contains(coverageKey(query.compiled.spec.model, coverage.field, coverage.key)) { refreshCoverage(query) }
    }
  }

  func enqueueStorage(_ work: @escaping @Sendable (any ClientStorage) async throws -> Void) {
    guard let storage else { return }
    let previous = storageChain
    storageChain = Task { [weak self] in
      await previous?.value
      do { try await work(storage) } catch { self?.report(error) }
    }
  }

  func report(_ error: Error) { onError?(error) }

  // MARK: Ready

  /// Waits until critical models (`.critical`) or everything (`.all`) is usable, from local storage or the
  /// network. Returns at once for a database without sync; throws when sync stops (e.g. an outdated schema).
  public func ready(_ level: ReadyLevel = .all) async throws {
    if sync == nil || readyReached.contains(level) { return }
    if let readyFailure { throw readyFailure }
    try await withCheckedThrowingContinuation { readyWaiters.append((level, $0)) }
  }

  func markReady(_ level: ReadyLevel) {
    readyReached.insert(level)
    if level == .all { readyReached.insert(.critical) }
    let (done, waiting) = readyWaiters.reduce(into: ([CheckedContinuation<Void, Error>](), [(level: ReadyLevel, continuation: CheckedContinuation<Void, Error>)]())) { acc, waiter in
      if readyReached.contains(waiter.level) { acc.0.append(waiter.continuation) } else { acc.1.append(waiter) }
    }
    readyWaiters = waiting
    for continuation in done { continuation.resume() }
  }

  func failReady(_ error: Error) {
    readyFailure = error
    let waiters = readyWaiters
    readyWaiters = []
    for waiter in waiters { waiter.continuation.resume(throwing: error) }
  }

  func setViewer(_ next: SessionViewer?) {
    if viewer != next { viewer = next }
  }

  /// Waits until queued storage writes are done.
  public func flushStorage() async { await storageChain?.value }

  // MARK: Server input (used by the sync client)

  func ingest(_ model: String, _ rows: [WireRow]) {
    replica.ingest(model, rows)
    flush()
  }

  func receive(_ packet: SyncPacket) {
    replica.receive(packet)
    flush()
  }

  /// Fetches `(model, field = key)` of a partially loaded model once; concurrent callers share the request.
  // MARK: Partially loaded collections

  func coverageStatus(model: String, field: String?, key: JSONValue) -> QueryStatus {
    if replica.isCovered(model, field, key) { return .complete }
    let k = coverageKey(model, field, key)
    if loadingCoverage.contains(k) { return .loading }
    if let failure = failedCoverage[k] { return .failed(failure) }
    return .partial
  }

  /// A collection that isn't fully on the device was read: fetch it. Reads of the same main-actor turn
  /// (one SwiftUI render) go out as one request, and each coverage is fetched once (a failed one only
  /// again through `preload()`).
  func requestCoverage(model: String, field: String?, key: JSONValue, retry: Bool = false) {
    guard sync != nil, !replica.isCovered(model, field, key) else { return }
    let k = coverageKey(model, field, key)
    if pendingCoverage[k] != nil || loadingCoverage.contains(k) { return }
    if failedCoverage[k] != nil {
      if !retry { return }
      failedCoverage[k] = nil
    }
    pendingCoverage[k] = CoverageLoad(model: model, field: field, key: key)
    guard !coverageFlushScheduled else { return }
    coverageFlushScheduled = true
    // Reads happen while views render: fetch, and change `status`, after them.
    Task { @MainActor in self.flushCoverage() }
  }

  func isCoveragePending(model: String, field: String?, key: JSONValue) -> Bool {
    pendingCoverage[coverageKey(model, field, key)] != nil
  }

  /// Fetches a coverage (batched with this turn's other reads) and returns when it is on the device.
  func preload(model: String, field: String?, key: JSONValue) async throws {
    if replica.isCovered(model, field, key) { return }
    guard sync != nil else { throw SyncError.notConnected }
    requestCoverage(model: model, field: field, key: key, retry: true)
    let k = coverageKey(model, field, key)
    try await withCheckedThrowingContinuation { coverageWaiters[k, default: []].append($0) }
  }

  private func flushCoverage() {
    coverageFlushScheduled = false
    let batch = pendingCoverage
    pendingCoverage = OrderedDictionary()
    guard !batch.isEmpty, let sync else { return }
    let keys = Set(batch.keys)
    loadingCoverage.formUnion(keys)
    refreshCoverage(keys: keys)
    Task { @MainActor in
      var failure: Error?
      do {
        let actions = try await sync.partial(Array(batch.values))
        self.replica.receive(SyncPacket(syncId: nil, actions: actions))
        for load in batch.values { self.replica.markCovered(load.model, load.field, load.key) }
      } catch {
        failure = error
        for k in keys { self.failedCoverage[k] = String(describing: error) }
      }
      self.loadingCoverage.subtract(keys)
      self.flush()
      self.refreshCoverage(keys: keys)
      for k in keys {
        for waiter in self.coverageWaiters.removeValue(forKey: k) ?? [] {
          if let failure { waiter.resume(throwing: failure) } else { waiter.resume() }
        }
      }
    }
  }

  /// Starts over from an empty replica (the server can't resume from our sync id), keeping the outbox.
  func resetReplica() {
    let outbox = replica.outbox()
    replica = Replica(schema: schema, clientId: clientId, undoLimit: undoLimit)
    replica.load(ReplicaSnapshot(rows: [:], groups: [], syncId: nil, outbox: outbox))
    _ = replica.take()
    for (_, byId) in entities {
      for (_, weak) in byId {
        guard let entity = weak.value else { continue }
        if let row = replica.tableIfExists(entity._row.model)?.rows[entity._row.id] {
          entity._row.state = row
          entity._apply(row.data)
        }
        entity._row.refreshStatus()
      }
    }
    for (_, q) in queries { q.value?.rebuild() }
    for (_, v) in versions { v.value &+= 1 }
    enqueueStorage { try await $0.reset() }
    refreshCounters()
  }
}

/// Typed access to the rows of one model.
@MainActor
public struct ModelCollection<T: Entity> {
  let db: ClientDB

  public func get(_ id: String) -> T? { db.get(T.self, id) }

  public subscript(id: String) -> T? { self.get(id) }

  /// Every visible row, as a live query.
  public var all: LiveQuery<T> { db.query(T.self, .all) }

  public func query(_ query: Query<T>) -> LiveQuery<T> { db.query(T.self, query) }

  public func `where`(_ predicates: Predicate<T>...) -> LiveQuery<T> {
    var q = Query<T>()
    for p in predicates { q = q.where(p) }
    return db.query(T.self, q)
  }

  /// Creates a row (visible immediately). Fields left nil take their schema default.
  @discardableResult
  public func create(_ insert: T.Insert) throws -> T {
    let (op, id) = try db.createOp(T.modelName, insert._data)
    try db.commit([op])
    return db.entity(T.self, db.replica.get(T.modelName, id)!)
  }

  /// Number of visible rows (including archived ones).
  public var count: Int {
    _ = db.get(T.self, "")
    return db.replica.tableIfExists(T.modelName)?.visibleCount ?? 0
  }
}

@MainActor
@Observable
final class ModelVersion {
  var value = 0
}

@MainActor
struct WeakEntity {
  weak var value: (any Entity)?
}

@MainActor
struct WeakQuery {
  weak var value: (any AnyLiveQuery)?
}

