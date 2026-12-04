import ClientDBCore
import Foundation
import Observation

/// The session the server verified: who is signed in, the claims the server's session callback set, and whether
/// writes are refused.
public struct ClientSession: Sendable, Hashable {
  /// The signed-in viewer (nil when anonymous or not known yet).
  public let viewer: SessionViewer?
  /// The session's claims by name, as the server's session callback set them; unset claims are absent.
  public let claims: [String: ClaimValue]
  /// Writes throw `CoreError` `.readOnly`: the database was opened with `readOnly: true`, or the server reports a
  /// read-only session.
  public let readOnly: Bool

  /// The signed-in viewer's id (nil when anonymous or not known yet).
  public var viewerId: String? { viewer?.id }

  /// Whether the yes-or-no claim is set: `session.isGranted("staff")`.
  public func isGranted(_ claim: String) -> Bool { claims[claim] == .granted }

  /// The value of a claim holding one (`session.value(of: "currentTeam")`), or nil when it isn't set.
  public func value(of claim: String) -> String? {
    if case .value(let value) = claims[claim] { return value }
    return nil
  }

  /// The values of a claim holding a list, or of one holding a single value; empty when it isn't set.
  public func values(of claim: String) -> [String] {
    switch claims[claim] {
    case .values(let values): values
    case .value(let value): [value]
    default: []
    }
  }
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
  /// How the server's schema compares with this build's (see `SchemaVersion`). `.updateAvailable`: keeps syncing,
  /// offer an update. `.reloadRequired`: stopped syncing, and writes throw (see `SyncOptions.onReloadRequired`).
  public internal(set) var version: SchemaVersion = .current
  /// Set when the server changed a model this build uses: every write throws it.
  @ObservationIgnored var writesRefused: Error?
  /// A realtime (WebSocket) connection is open.
  public internal(set) var isLive = false
  public private(set) var canUndo = false
  public private(set) var canRedo = false
  /// Local transactions not yet confirmed by the server.
  public private(set) var pendingCount = 0
  /// The session the server verified (nil until it answered).
  private var verifiedSession: SessionState?
  /// Opened with `readOnly: true`: every write throws before anything changes.
  @ObservationIgnored public let isReadOnly: Bool
  /// How much the database downloads up front: `.schema`, the schema's eager models; `.lazy`, nothing (every model
  /// loads when it is read, and the database keeps only rows it loaded); `.all`, every model the session can read.
  /// The server refuses a mode its session doesn't allow (`SyncError.notAllowed`).
  @ObservationIgnored public let load: LoadMode
  /// The most rows kept in memory; past it the loads used longest ago are dropped (see `Eviction`).
  @ObservationIgnored public let eviction: Eviction?
  @ObservationIgnored private var isReady = false
  @ObservationIgnored private var readyWaiters: [CheckedContinuation<Void, Error>] = []
  @ObservationIgnored private var readyFailure: Error?

  @ObservationIgnored public internal(set) var replica: Replica
  @ObservationIgnored let environment: ClientEnvironment
  @ObservationIgnored let storage: (any ClientStorage)?
  @ObservationIgnored var syncOptions: SyncOptions?
  @ObservationIgnored var sync: SyncClient?
  @ObservationIgnored private var entities: [String: [String: WeakEntity]] = [:]
  @ObservationIgnored private var versions: [String: ModelVersion] = [:]
  @ObservationIgnored private var queries: [QuerySpec: WeakQuery] = [:]
  @ObservationIgnored private var serverQueries: [QueryRequest: WeakServerQuery] = [:]
  @ObservationIgnored private var transactionRows: [String: [RowState]] = [:]
  @ObservationIgnored private var waiters: [String: [CheckedContinuation<Void, Error>]] = [:]
  @ObservationIgnored private var settledResults = OrderedDictionary<String, TransactionRejection?>()
  @ObservationIgnored private var storageChain: Task<Void, Never>?
  @ObservationIgnored private var pendingCoverage = OrderedDictionary<String, LoadKey>()
  @ObservationIgnored private var loadingCoverage = Set<String>()
  @ObservationIgnored private var failedCoverage: [String: String] = [:]
  @ObservationIgnored private var coverageWaiters: [String: [CheckedContinuation<Void, Error>]] = [:]
  @ObservationIgnored private var coverageFlushScheduled = false
  /// The preview `preview(_:)` is running: writes join it instead of starting transactions.
  @ObservationIgnored private var openPreview: String?
  /// `clearLocalData()` calls so far: answers to requests made before the last one are discarded.
  @ObservationIgnored private var clears = 0
  /// Answers waiting for the stream to reach their stamp (resumed with false when the local data is cleared).
  @ObservationIgnored private var positionWaiters: [(stamp: Int, continuation: CheckedContinuation<Bool, Never>)] = []
  @ObservationIgnored private var revalidatedWaiters: [CheckedContinuation<Void, Never>] = []
  @ObservationIgnored private var revalidationFailures = 0
  /// The session the stored rows belong to (nil: nothing stored, or never verified).
  @ObservationIgnored var storedSession: SessionState?
  /// Called with errors from storage and sync (they also surface through `syncStatus`).
  @ObservationIgnored public var onError: (@MainActor (Error) -> Void)?

  /// An in-memory database (tests, previews). Use `open` for persistence and sync.
  public init(
    schema: Schema, clientId: String? = nil, environment: ClientEnvironment = .live, undoLimit: Int = 100, readOnly: Bool = false, load: LoadMode = .schema
  ) {
    self.schema = schema
    self.environment = environment
    self.clientId = clientId ?? environment.newId()
    isReadOnly = readOnly
    self.load = load
    eviction = nil
    replica = Replica(schema: schema, clientId: self.clientId, undoLimit: undoLimit, load: load)
    storage = nil
  }

  private init(
    schema: Schema, clientId: String, environment: ClientEnvironment, undoLimit: Int, readOnly: Bool, load: LoadMode, eviction: Eviction?,
    storage: any ClientStorage
  ) {
    self.schema = schema
    self.environment = environment
    self.clientId = clientId
    isReadOnly = readOnly
    self.load = load
    self.eviction = eviction
    self.storage = storage
    replica = Replica(schema: schema, clientId: clientId, undoLimit: undoLimit, load: load, trackLoads: eviction != nil)
  }

  /// Opens a database: restores the stored rows, session and outbox, then starts syncing when `sync` is given.
  /// `readOnly`: every write throws. `load`: how much it downloads up front (`.lazy`: nothing, every model loads
  /// when it is read; `.all`: every model the session can read). `eviction`: keep at most that many rows in memory
  /// (`Eviction`); not with `load: .all`, which keeps every model whole.
  public static func open(
    schema: Schema, storage: any ClientStorage = MemoryStorage(), sync options: SyncOptions? = nil, environment: ClientEnvironment = .live,
    undoLimit: Int = 100, readOnly: Bool = false, load: LoadMode = .schema, eviction: Eviction? = nil
  ) async throws -> ClientDB {
    if eviction != nil && load == .all {
      throw CoreError(.validation, "load: .all keeps every model whole, so nothing could be evicted: drop eviction, or load lazily")
    }
    let stored = try await storage.load()
    let clientId = stored?.clientId ?? environment.newId()
    let db = ClientDB(
      schema: schema, clientId: clientId, environment: environment, undoLimit: undoLimit, readOnly: readOnly, load: load, eviction: eviction,
      storage: storage)
    var refetch: [String] = []
    if var stored {
      // A model held otherwise than before (a schema change, or another load mode) is fetched again.
      refetch = schema.models.filter { stored.modelHashes[$0.name] != db.storedHash($0) }.map(\.name)
      if !refetch.isEmpty {
        try await storage.dropModels(refetch)
        for model in refetch { stored.snapshot.rows[model] = nil }
      }
      db.storedSession = stored.session
      db.verifiedSession = stored.session
      db.replica.load(stored.snapshot)
      _ = db.replica.take()
    }
    db.pendingRefetch = db.replica.syncId == nil || load == .lazy ? [] : refetch.filter { !db.replica.isLazy(schema[$0]!) }
    if db.replica.syncId != nil { db.markReady() }
    try await db.writeIdentity(to: storage)
    db.refreshCounters()
    if let options {
      db.syncOptions = options
      db.startSync(refetch: db.pendingRefetch)
    }
    return db
  }

  /// Eager models whose stored rows were dropped after a schema change and not yet refetched. Kept out of
  /// the stored identity so a restart before the refetch still knows to refetch them.
  @ObservationIgnored var pendingRefetch: [String] = []

  /// The model's hash as stored: a model held otherwise than its schema says (every row of a lazy model, or loads
  /// of an eager one) stores under another hash, so a change of load mode refetches it.
  func storedHash(_ meta: ModelMeta) -> String {
    let held: ModelLoad = replica.isLazy(meta) ? .lazy : .eager
    return held == meta.load ? meta.hash : "\(meta.hash):\(held.rawValue)"
  }

  func writeIdentity(to storage: any ClientStorage) async throws {
    var hashes: [String: String] = [:]
    for model in schema.models where !pendingRefetch.contains(model.name) { hashes[model.name] = storedHash(model) }
    try await storage.writeIdentity(clientId: clientId, schemaHash: pendingRefetch.isEmpty ? schema.hash : "", modelHashes: hashes)
  }

  func refetched(_ models: [String]) {
    pendingRefetch.removeAll { models.contains($0) }
    enqueueStorage { [weak self] storage in try await self?.writeIdentity(to: storage) }
  }

  private func startSync(refetch: [String]) {
    guard let syncOptions else { return }
    let client = SyncClient(db: self, options: syncOptions)
    sync = client
    client.start(refetch: refetch)
  }

  /// Stops syncing. Pending writes stay in storage and are sent next time.
  public func close() async {
    sync?.stop()
    sync = nil
    await storageChain?.value
  }

  /// Deletes local data and pending writes (call it on sign-out): rows, session, outbox (pending transactions
  /// are rejected as `AccessLost`), undo history, and the stored copy. Sync, when configured, starts over.
  public func clear() async {
    sync?.stop()
    sync = nil
    clearLocalData()
    enqueueStorage { [weak self] storage in
      try await storage.clear()
      try await self?.writeIdentity(to: storage)
    }
    await storageChain?.value
    syncStatus = .idle
    isReady = false
    readyFailure = nil
    startSync(refetch: [])
  }

  /// Forgets every row and the session, in memory (`clear()`, or the server reports another viewer).
  func clearLocalData() {
    clears += 1
    replica.clear()
    let waiting = positionWaiters
    positionWaiters = []
    for waiter in waiting { waiter.continuation.resume(returning: false) }
    for (_, query) in serverQueries { query.value?.reset() }
    flush()
    verifiedSession = nil
    storedSession = nil
  }

  // MARK: Session

  /// The session the server verified (viewer, claims, read-only). Observable.
  public var session: ClientSession {
    ClientSession(
      viewer: verifiedSession?.viewer, claims: verifiedSession?.claims ?? [:], readOnly: isReadOnly || verifiedSession?.readOnly == true)
  }

  /// The signed-in viewer's own row (nil when anonymous, not known yet, or not a `T`).
  public func viewer<T: Entity>(_ type: T.Type = T.self) -> T? {
    guard let viewer = verifiedSession?.viewer, viewer.model == T.modelName else { return nil }
    return get(T.self, viewer.id)
  }

  /// Records the session the server verified. When stored data belongs to another viewer it is deleted (in
  /// memory and on disk) first; returns true then, so the caller loads the new viewer's data.
  @discardableResult
  func verified(_ session: SessionState) -> Bool {
    var viewerChanged = false
    if let previous = storedSession ?? verifiedSession, previous.viewer != session.viewer {
      clearLocalData()
      enqueueStorage { [weak self] storage in
        try await storage.clear()
        try await self?.writeIdentity(to: storage)
      }
      viewerChanged = true
    }
    if verifiedSession != session { verifiedSession = session }
    if storage != nil, storedSession != session {
      storedSession = session
      enqueueStorage { try await $0.writeSession(session) }
    }
    return viewerChanged
  }

  private func assertWritable() throws {
    if openPreview != nil { return }
    if let writesRefused { throw writesRefused }
    if isReadOnly { throw CoreError(.readOnly, "This database is read-only (opened with readOnly: true)") }
    if let session = verifiedSession, session.readOnly {
      throw CoreError(.readOnly, session.viewer == nil ? "This database is read-only (anonymous session)" : "This database is read-only (the server's session is read-only)")
    }
  }

  // MARK: Reading

  /// Typed access to one model: `db.collection(Issue.self)` (generated code adds `db.issues`).
  public func collection<T: Entity>(_ type: T.Type) -> ModelCollection<T> { ModelCollection(db: self) }

  /// The visible row with this id, as an entity. Observing code re-runs when rows of the model appear or
  /// disappear. On a lazy model, a row that isn't on the device is fetched.
  public func get<T: Entity>(_ type: T.Type, _ id: String) -> T? {
    _ = version(T.modelName).value
    guard let row = replica.get(T.modelName, id) else {
      if replica.tableIfExists(T.modelName)?.rows[id] == nil { requestCoverage(model: T.modelName, field: "id", key: .string(id)) }
      return nil
    }
    if eviction != nil { replica.touchRow(row) }
    return entity(T.self, row)
  }

  /// A live local query, interned by spec.
  public func live<T: Entity>(_ query: Query<T> = .all) -> LiveQuery<T> {
    if let existing = queries[query.spec]?.value as? LiveQuery<T> { return existing }
    guard let table = replica.tableIfExists(T.modelName) else { preconditionFailure("Model \(T.modelName) is not in the schema") }
    let compiled: CompiledQuery
    do {
      compiled = try CompiledQuery(query.spec, meta: table.meta)
    } catch {
      preconditionFailure("Invalid query on \(T.modelName): \(error)")
    }
    let live = LiveQuery<T>(db: self, compiled: compiled, table: table)
    queries[query.spec] = WeakQuery(value: live)
    live.setStatus(coverageStatus(model: T.modelName, field: compiled.coverage.field, key: compiled.coverage.key))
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

  func version(_ model: String) -> ModelVersion {
    if let existing = versions[model] { return existing }
    let created = ModelVersion()
    versions[model] = created
    return created
  }

  // MARK: Writing

  /// Commits protocol operations as one transaction.
  @discardableResult
  public func commit(_ operations: [WriteOperation]) throws -> Mutation {
    try assertWritable()
    defer { flush() }
    if let openPreview {
      for operation in operations { try replica.apply(operation) }
      return Mutation(transactionId: openPreview, db: self)
    }
    let transactionId = environment.newId()
    committed(try replica.commit(transactionId, operations))
    return Mutation(transactionId: transactionId, db: self)
  }

  /// Several writes as one transaction (one undo step, one server round trip).
  @discardableResult
  public func transaction(_ body: (Transaction) throws -> Void) throws -> Mutation {
    try assertWritable()
    if let openPreview {
      defer { flush() }
      try body(Transaction(db: self))
      return Mutation(transactionId: openPreview, db: self)
    }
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

  /// Runs `body` as a preview (`spec/replica.md` §4.3): its writes change rows on this device only, are never
  /// sent, stored or undoable, and work on read-only databases. Returns the preview's id for `discardPreview`,
  /// or nil when `body` wrote nothing.
  @discardableResult
  public func preview(_ body: () throws -> Void) throws -> String? {
    precondition(!replica.inTransaction, "A preview can't run inside a transaction or another preview")
    let transactionId = environment.newId()
    try replica.begin(transactionId, mode: .preview)
    openPreview = transactionId
    defer {
      openPreview = nil
      flush()
    }
    do {
      try body()
      return try replica.seal() == nil ? nil : transactionId
    } catch {
      replica.abort()
      throw error
    }
  }

  /// Removes a preview: rows only it created disappear, the others show their synced state.
  public func discardPreview(_ id: String) {
    replica.discardPreview(id)
    flush()
  }

  /// Runs `body` (a request to your own API that writes on the server), then waits for a sync that started
  /// after it returned, so its changes are on this device when this returns. Returns `body`'s result and
  /// throws its error. When only that sync fails, it still returns: sync retries in the background and
  /// reports the error through `syncStatus` and `onError`.
  ///
  /// `optimistic` shows the outcome before the server answers: it runs first, and its writes are a preview
  /// (this device only; never sent, stored or undoable; allowed on read-only databases), undone when `body`
  /// throws and replaced by the synced rows once the sync after `body` completed.
  public func action<Value: Sendable>(optimistic: ((ClientDB) throws -> Void)? = nil, _ body: () async throws -> Value) async throws -> Value {
    let preview = try optimistic.flatMap { optimistic in try self.preview { try optimistic(self) } }
    let result: Value
    do {
      result = try await body()
    } catch {
      if let preview { discardPreview(preview) }
      throw error
    }
    guard let sync else {
      if let preview { discardPreview(preview) }
      return result
    }
    do {
      try await sync.sync()
      if let preview { discardPreview(preview) }
    } catch {
      sync.failed(error)
      if let preview {
        Task { [weak self] in
          await sync.afterSync()
          self?.discardPreview(preview)
        }
      }
    }
    return result
  }

  /// Groups every transaction committed in `body` into one undo step.
  public func undoGroup<Value>(_ body: () throws -> Value) rethrows -> Value {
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
    try assertWritable()
    let transactionId = environment.newId()
    defer { flush() }
    guard let result = redo ? try replica.redo(transactionId) : try replica.undo(transactionId) else { return nil }
    committed(result.transaction)
    return UndoResult(mutation: result.transaction.map { _ in Mutation(transactionId: transactionId, db: self) }, skipped: result.skipped)
  }

  /// Commits the unsaved drafts of these rows as one transaction.
  @discardableResult
  public func saveDrafts(_ rows: [(model: String, id: String)]) throws -> Mutation? {
    try assertWritable()
    defer { flush() }
    if let openPreview {
      for (model, id) in rows { try replica.includeDraft(model, id) }
      return Mutation(transactionId: openPreview, db: self)
    }
    let transactionId = environment.newId()
    try replica.begin(transactionId)
    for (model, id) in rows { try replica.includeDraft(model, id) }
    let transaction = try replica.seal()
    committed(transaction)
    return transaction.map { _ in Mutation(transactionId: transactionId, db: self) }
  }

  func setDraft(_ model: String, _ id: String, _ data: RowData) throws {
    try assertWritable()
    try replica.setDraft(model, id, data)
    flush()
  }

  func createOperation(_ model: String, _ input: RowData) throws -> (WriteOperation, String) {
    guard let meta = schema[model] else { throw CoreError(.validation, "Unknown model \(model)") }
    var data = try completeRow(meta, input, environment: environment)
    let id = data["id"]!.stringValue!
    data["id"] = nil
    return (.create(model: model, id: id, data: data), id)
  }

  /// An update built with typed setters, with `updatedAt` fields stamped.
  func changeSet<T: Entity>(_ entity: T, _ change: (inout T.Changes) throws -> Void) throws -> RowData {
    guard let meta = schema[T.modelName] else { throw CoreError(.validation, "Unknown model \(T.modelName)") }
    var changes = T.Changes(_storage: ChangeStorage(meta: meta, current: entity._row.state.data))
    try change(&changes)
    return completeUpdate(meta, changes._storage.changed, current: entity._row.state.data, environment: environment)
  }

  private func committed(_ transaction: LocalTransaction?) {
    guard let transaction else { return }
    for row in transaction.rows { entities[row.model]?[row.id]?.value?._row.refreshStatus() }
    if transaction.mode == .preview { return }
    transactionRows[transaction.id] = transaction.rows
    let wire = WireTransaction(clientId: transaction.clientId, clientTransactionId: transaction.id, operations: transaction.operations)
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

  /// Waits until every local write committed so far is confirmed or rejected by the server.
  public func settled() async {
    for transaction in replica.outbox() { try? await waitForSettlement(transaction.clientTransactionId) }
  }

  /// The outbox to send, with a `base` on every transaction. A transaction sent for the first time is stored with its
  /// base before it leaves: a restart must resend it with the same one. Returns the ids sent for the first time.
  func outgoing() async -> (transactions: [WireTransaction], firstSent: [String]) {
    let firstSent = replica.stampBases()
    journal(firstSent)
    await flushStorage()
    return (replica.outbox(), firstSent)
  }

  /// The request that first sent these was answered `reset` without applying anything: they count as never sent.
  func unsend(_ transactionIds: [String]) async {
    guard !transactionIds.isEmpty else { return }
    replica.unstampBases(transactionIds)
    journal(transactionIds)
    await flushStorage()
  }

  private func journal(_ transactionIds: [String]) {
    let ids = Set(transactionIds)
    for wire in replica.outbox() where ids.contains(wire.clientTransactionId) {
      enqueueStorage { try await $0.outboxPut(wire) }
    }
  }

  // MARK: Change sets

  /// Applies the replica's pending change set to entities, queries, storage and sync.
  func flush() {
    let changes = replica.take()
    releaseWaiters()
    if changes.isEmpty {
      refreshCounters()
      return
    }
    var membership = Set<String>()
    for change in changes.rows {
      let row = change.row
      if change.previousVisible != row.visible { membership.insert(row.model) }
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
    for (_, query) in queries { query.value?.apply(changes) }

    if !changes.settled.isEmpty {
      for settlement in changes.settled {
        for row in transactionRows.removeValue(forKey: settlement.transactionId) ?? [] { entities[row.model]?[row.id]?.value?._row.refreshStatus() }
        settledResults[settlement.transactionId] = .some(settlement.rejection)
        if settledResults.count > 1000, let oldest = settledResults.keys.first { settledResults[oldest] = nil }
        let waiting = waiters.removeValue(forKey: settlement.transactionId) ?? []
        for waiter in waiting {
          if let rejection = settlement.rejection { waiter.resume(throwing: rejection) } else { waiter.resume() }
        }
        // The device refused it, never sent: report it even when nobody awaits it.
        if waiting.isEmpty, let rejection = settlement.rejection, rejection.code == "AccessLost" { report(rejection) }
      }
      let ids = changes.settled.map(\.transactionId)
      enqueueStorage { try await $0.outboxDelete(ids) }
    }
    if let persist = changes.persist { enqueueStorage { try await $0.write(persist) } }
    for request in changes.requests { Task { await self.revalidate(request) } }
    if let interest = changes.interest { sync?.interest(interest) }
    if !changes.coverage.isEmpty { for (_, query) in queries { refreshCoverage(query.value) } }
    if changes.tokens { accessChanged() }
    refreshCounters()
  }

  private func releaseWaiters() {
    let cursor = replica.cursor
    let (due, waiting) = positionWaiters.partitioned { $0.stamp <= cursor }
    positionWaiters = waiting
    for waiter in due { waiter.continuation.resume(returning: true) }
    if !replica.awaitingFull && !revalidatedWaiters.isEmpty {
      let resumed = revalidatedWaiters
      revalidatedWaiters = []
      for continuation in resumed { continuation.resume() }
    }
  }

  /// The viewer's tokens changed, so what the server answered under the old ones may be incomplete or too much: views
  /// that read a missing row of a lazy model run again (and fetch it), and held server queries ask again.
  private func accessChanged() {
    failedCoverage = [:]
    for (_, weak) in queries {
      guard let query = weak.value else { continue }
      requestCoverage(model: query.compiled.spec.model, field: query.compiled.coverage.field, key: query.compiled.coverage.key)
    }
    for meta in schema.models where replica.isLazy(meta) { versions[meta.name]?.value &+= 1 }
    serverQueries = serverQueries.filter { $0.value.value != nil }
    for (_, query) in serverQueries { query.value?.invalidate() }
  }

  private func refreshCounters() {
    if canUndo != replica.canUndo { canUndo = replica.canUndo }
    if canRedo != replica.canRedo { canRedo = replica.canRedo }
    if pendingCount != replica.pendingCount { pendingCount = replica.pendingCount }
  }

  private func refreshCoverage(_ query: (any AnyLiveQuery)?) {
    guard let query else { return }
    query.setStatus(coverageStatus(model: query.compiled.spec.model, field: query.compiled.coverage.field, key: query.compiled.coverage.key))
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

  /// Waits until the eager models are usable, from local storage or the network. Returns at once for a database
  /// without sync; throws when sync stops (an outdated schema, or the server refused the session).
  public func ready() async throws {
    if sync == nil || isReady { return }
    if let readyFailure { throw readyFailure }
    try await withCheckedThrowingContinuation { readyWaiters.append($0) }
  }

  func markReady() {
    isReady = true
    let waiting = readyWaiters
    readyWaiters = []
    for continuation in waiting { continuation.resume() }
  }

  func failReady(_ error: Error) {
    readyFailure = error
    let waiting = readyWaiters
    readyWaiters = []
    for continuation in waiting { continuation.resume(throwing: error) }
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

  /// A bootstrap's `meta`: the viewer's tokens and the access plan.
  func setAccess(tokens: [String], planHash: String, plan: AccessPlan?) {
    replica.setAccess(tokens: tokens, planHash: planHash, plan: plan)
    flush()
  }

  /// The stream reached `syncId` (a barrier's answer).
  func advance(_ syncId: String?) {
    guard let syncId else { return }
    replica.advance(syncId)
    flush()
  }

  /// The answer to a replay the replica asked for.
  func applyReplay(_ result: ReplayResult) {
    replica.applyReplay(result)
    flush()
  }

  /// Waits for the stream to reach `stamp`; false when the local data was cleared meanwhile (the answer may hold
  /// another viewer's rows).
  private func reached(_ stamp: Int, clears clearsBefore: Int) async -> Bool {
    if clearsBefore != clears { return false }
    if stamp > replica.cursor, !replica.awaitingFull, let sync {
      let reachedStamp = await withCheckedContinuation { continuation in
        positionWaiters.append((stamp, continuation))
        sync.reach()
      }
      if !reachedStamp { return false }
    }
    return clearsBefore == clears
  }

  /// Resolves once no full revalidation is pending.
  private func revalidated() async {
    if !replica.awaitingFull { return }
    await withCheckedContinuation { revalidatedWaiters.append($0) }
  }

  /// Sends a revalidation the replica asked for and applies its answer; a failed one is asked again after a delay.
  private func revalidate(_ request: ReplicaRequest) async {
    guard let sync else { return }
    let clearsBefore = clears
    let result: RevalidateResult
    do {
      result = try await sync.revalidate(request.request)
    } catch {
      guard clearsBefore == clears else { return }
      let delay = min(30_000, 250 * (1 << min(revalidationFailures, 7)))
      revalidationFailures += 1
      try? await Task.sleep(for: .milliseconds(delay))
      guard clearsBefore == clears else { return }
      replica.retry(request.id)
      flush()
      return
    }
    revalidationFailures = 0
    guard await reached(result.stamp, clears: clearsBefore) else { return }
    replica.answer(request.id, result)
    flush()
  }

  /// Reads everything held again (the server can't catch the stream up), then resumes.
  func revalidateAll() async {
    replica.requestFullRevalidation(blocking: true)
    flush()
    await revalidated()
  }

  /// Load keys a bootstrap delivered completely (its eager-relation cascade).
  func markLoaded(_ loads: [LoadKey]) {
    for load in loads { replica.markCovered(load.model, load.field, load.key) }
    flush()
  }

  // MARK: Lazy models

  func coverageStatus(model: String, field: String?, key: JSONValue) -> QueryStatus {
    guard let meta = schema[model], let coverage = replica.coverage(of: meta, field: field, key: key) else { return .complete }
    if replica.isCovered(model, field, key) { return .complete }
    if loadingCoverage.contains(coverage.coverageKey) { return .loading }
    if let failure = failedCoverage[coverage.coverageKey] { return .failed(failure) }
    return .partial
  }

  /// A collection that isn't fully on the device was read: fetch it. Reads of the same main-actor turn
  /// (one SwiftUI render) go out as one request, and each load key is fetched once (a failed one only
  /// again through `preload()`).
  func requestCoverage(model: String, field: String?, key: JSONValue, retry: Bool = false) {
    guard sync != nil, let meta = schema[model], !replica.isCovered(model, field, key), let load = replica.coverage(of: meta, field: field, key: key) else {
      return
    }
    let coverageKey = load.coverageKey
    if pendingCoverage[coverageKey] != nil || loadingCoverage.contains(coverageKey) { return }
    if failedCoverage[coverageKey] != nil {
      if !retry { return }
      failedCoverage[coverageKey] = nil
    }
    pendingCoverage[coverageKey] = load
    guard !coverageFlushScheduled else { return }
    coverageFlushScheduled = true
    // Reads happen while views render: fetch, and change `status`, after them.
    Task { @MainActor in self.flushCoverage() }
  }

  func isCoveragePending(model: String, field: String?, key: JSONValue) -> Bool {
    guard let meta = schema[model], let load = replica.coverage(of: meta, field: field, key: key) else { return false }
    return pendingCoverage[load.coverageKey] != nil
  }

  /// Fetches a load key (batched with this turn's other reads) and returns when it is on the device.
  func preload(model: String, field: String?, key: JSONValue) async throws {
    if replica.isCovered(model, field, key) { return }
    guard sync != nil else { throw SyncError.notConnected }
    guard let meta = schema[model], let load = replica.coverage(of: meta, field: field, key: key) else { return }
    requestCoverage(model: model, field: field, key: key, retry: true)
    try await withCheckedThrowingContinuation { coverageWaiters[load.coverageKey, default: []].append($0) }
  }

  private func flushCoverage() {
    coverageFlushScheduled = false
    let batch = pendingCoverage
    pendingCoverage = OrderedDictionary()
    guard !batch.isEmpty else { return }
    let keys = Set(batch.keys)
    loadingCoverage.formUnion(keys)
    for (_, query) in queries { refreshCoverage(query.value) }
    Task { @MainActor in
      var failure: Error?
      do {
        try await self.fetchLoads(Array(batch.values))
      } catch {
        failure = error
        for key in keys { self.failedCoverage[key] = String(describing: error) }
      }
      self.loadingCoverage.subtract(keys)
      for (_, query) in self.queries { self.refreshCoverage(query.value) }
      for key in keys {
        for waiter in self.coverageWaiters.removeValue(forKey: key) ?? [] {
          if let failure { waiter.resume(throwing: failure) } else { waiter.resume() }
        }
      }
    }
  }

  /// Fetches load keys; their rows and load keys (the requested ones and the cascade's) are applied once the stream
  /// reached the answer's stamp. An answer the replica can't apply (read before the viewer's tokens changed, or under
  /// another plan) is asked again.
  func fetchLoads(_ loads: [LoadKey]) async throws {
    guard let sync else { throw SyncError.notConnected }
    let clearsBefore = clears
    let askedAt = replica.requestGeneration
    let result = try await sync.partial(loads)
    guard await reached(result.stamp, clears: clearsBefore) else { return }
    var answer = result
    answer.covered = loads + result.covered
    let outcome = replica.finishLoad(answer, askedAt: askedAt)
    if outcome.retry {
      flush()
      await revalidated()
      return try await fetchLoads(loads)
    }
    evict(keeping: outcome.load)
    flush()
  }

  /// The server can't catch this client up (restored from a backup): what `bootstrap` delivers replaces the eager
  /// models' rows whatever their stamps, lazy models are read again, and pending transactions stay.
  func replaceServerState(_ bootstrap: () async throws -> Void) async throws {
    let models = schema.models.filter { !$0.serverOnly }
    var generations: [(model: String, generation: Int)] = []
    for meta in models where !replica.isLazy(meta) { generations.append((meta.name, try replica.startReload(meta.name))) }
    try await bootstrap()
    for (model, generation) in generations { try replica.finishReload(model, generation) }
    replica.requestRevalidation(models.filter { replica.isLazy($0) }.map(\.name))
    flush()
  }

  // MARK: Server queries

  /// A server query, interned by request while someone holds it.
  func serverQuery<T: Entity>(_ type: T.Type, _ request: QueryRequest) -> ServerQuery<T> {
    if let existing = serverQueries[request]?.value as? ServerQuery<T> { return existing }
    var spec = QuerySpec(model: T.modelName).adding(request.clauses)
    spec = spec.sorted(by: request.order?.field ?? "id", request.order?.descending == true ? .descending : .ascending)
    let query = ServerQuery<T>(db: self, base: live(Query(spec: spec)), request: request)
    serverQueries[request] = WeakServerQuery(value: query)
    return query
  }

  var canQuery: Bool { sync != nil }

  /// Sends one page request and applies its answer as a load (`into`: the tracked load to add it to).
  func runQuery(_ request: QueryRequest, into: Int?) async throws -> (result: QueryResult, load: Int?) {
    guard let sync else { throw SyncError.notConnected }
    let clearsBefore = clears
    let askedAt = replica.requestGeneration
    let result = try await sync.query(request)
    guard await reached(result.load.stamp, clears: clearsBefore) else { return (result, nil) }
    let outcome = replica.finishLoad(result.load, into: into, askedAt: askedAt)
    if outcome.retry {
      flush()
      await revalidated()
      return try await runQuery(request, into: into)
    }
    evict(keeping: outcome.load)
    flush()
    return (result, outcome.load)
  }

  // MARK: Force sync

  /// Reads rows of `model` (and their eager-relation children) again from the server and applies the answer as a
  /// revalidation of those rows: requested ids it doesn't return are dropped.
  public func forceSync(_ model: String, ids: [String]) async throws -> ForceSyncOutcome {
    guard let sync else { throw SyncError.notConnected }
    let clearsBefore = clears
    let askedAt = replica.requestGeneration
    let result = try await sync.forceSync(ForceSyncRequest(model: model, ids: ids))
    if await reached(result.load.stamp, clears: clearsBefore) {
      let outcome = replica.finishLoad(result.load, ids: (model, ids), askedAt: askedAt)
      if outcome.retry {
        flush()
        await revalidated()
        return try await forceSync(model, ids: ids)
      }
      evict(keeping: outcome.load)
      flush()
    }
    return ForceSyncOutcome(missing: result.missing)
  }

  // MARK: Eviction

  /// Marks the loads a read of `(model, field = key)` needs as just used.
  func touchCoverage(model: String, field: String?, key: JSONValue) {
    if eviction != nil { replica.touchCoverage(model, field, key) }
  }

  func touchLoad(_ load: Int) { replica.touchLoad(load) }

  /// Over `eviction.maxRows`: drops the loads used longest ago that nothing held reads (`keeping`: the one just
  /// applied). Held: live queries (their coverage), server queries (their pages) and entities (their rows).
  private func evict(keeping justApplied: Int?) {
    guard let maxRows = eviction?.maxRows, replica.rowCount > maxRows else { return }
    serverQueries = serverQueries.filter { $0.value.value != nil }
    let heldPages = Set(serverQueries.values.compactMap { $0.value?.load })
    var heldCoverage = Set<String>()
    for (_, weak) in queries {
      guard let query = weak.value, let meta = schema[query.compiled.spec.model] else { continue }
      if let coverage = replica.coverage(of: meta, field: query.compiled.coverage.field, key: query.compiled.coverage.key) {
        heldCoverage.insert(coverage.coverageKey)
      }
    }
    // A held live query holds the entities it shows, so they are among the held entities.
    var heldLoads = Set<Int>()
    for byId in entities.values {
      for weak in byId.values { if let row = weak.value?._row.state { heldLoads.formUnion(replica.loadsHolding(row)) } }
    }
    // Queries are interned weakly, so an evicted load belongs to no query anyone holds: nothing to reset.
    _ = replica.evict(maxRows: maxRows) { load in
      load.id == justApplied || heldPages.contains(load.id) || !load.keys.isDisjoint(with: heldCoverage) || heldLoads.contains(load.id)
    }
  }
}

/// Typed access to the rows of one model. Reads chain into live local queries
/// (`db.issues.where(\.teamId == id).sorted(by: \.title)`); `query(…)` asks the server.
@MainActor
public struct ModelCollection<T: Entity> {
  let db: ClientDB

  public func get(_ id: String) -> T? { db.get(T.self, id) }

  public subscript(id: String) -> T? { self.get(id) }

  /// Every visible row, as a live query.
  public var all: LiveQuery<T> { db.live(Query<T>.all) }

  /// Archived rows (and rows under an archived cascading parent).
  public var archived: LiveQuery<T> { db.live(Query<T>.all.archived(.only)) }

  public func `where`(_ predicates: Predicate<T>...) -> LiveQuery<T> { db.live(Query<T>().adding(predicates)) }

  public func sorted<V: FieldValue>(by keyPath: KeyPath<T, V>, _ order: SortOrder = .ascending) -> LiveQuery<T> {
    db.live(Query<T>.all.sorted(by: keyPath, order))
  }

  public func limit(_ count: Int?) -> LiveQuery<T> { db.live(Query<T>.all.limit(count)) }

  /// A server query (`POST …/query`): the rows of the model matching every predicate, `limit` per page, in
  /// order. It reads from the device at once and asks the server on first read; `loadMore()` fetches the next page.
  /// The model's `query` rules on the server say which fields and operators may be used.
  public func query(where predicates: Predicate<T>..., limit: Int) -> ServerQuery<T> {
    serverQuery(predicates, order: nil, limit: limit)
  }

  /// A server query ordered by a field (then by id).
  public func query<V: FieldValue>(where predicates: Predicate<T>..., sortedBy keyPath: KeyPath<T, V>, _ order: SortOrder = .ascending, limit: Int)
    -> ServerQuery<T>
  {
    guard let field = T.fieldNames[keyPath] else { preconditionFailure("\(keyPath) is not a stored field of \(T.modelName)") }
    return serverQuery(predicates, order: QueryOrder(field: field, descending: order == .descending), limit: limit)
  }

  private func serverQuery(_ predicates: [Predicate<T>], order: QueryOrder?, limit: Int) -> ServerQuery<T> {
    precondition(limit >= 1, "query on \(T.modelName): limit must be a positive integer")
    let meta = db.schema[T.modelName]!
    let clauses = predicates.map(\.clause)
    do {
      for clause in clauses { try Where.validate(clause, in: meta) }
      if let order, let field = meta.field(order.field), !Where.isOrderable(field.kind) {
        throw CoreError(.validation, "\(T.modelName) can't be ordered by \(order.field)")
      }
    } catch {
      preconditionFailure("Invalid query on \(T.modelName): \(error)")
    }
    return db.serverQuery(T.self, QueryRequest(model: T.modelName, clauses: clauses, order: order, limit: limit))
  }

  /// Creates a row (visible immediately). Fields left nil take their schema default.
  @discardableResult
  public func create(_ insert: T.Insert) throws -> T {
    let (operation, id) = try db.createOperation(T.modelName, insert._data)
    try db.commit([operation])
    return db.entity(T.self, db.replica.tableIfExists(T.modelName)!.rows[id]!)
  }

  /// `forceSync()` for up to 100 rows of this model by id, whether they are on the device or not.
  @discardableResult
  public func forceSync(_ ids: [String]) async throws -> ForceSyncOutcome { try await db.forceSync(T.modelName, ids: ids) }

  /// Number of visible rows (including archived ones).
  public var count: Int {
    _ = db.version(T.modelName).value
    return db.replica.tableIfExists(T.modelName)?.visibleCount ?? 0
  }
}

/// What `forceSync` found.
public struct ForceSyncOutcome: Sendable, Hashable {
  /// Requested ids that don't exist or this viewer can't read (the server answers both alike).
  public let missing: [String]
}

/// Keep at most `maxRows` rows in memory: past it, the loads used longest ago (a customer and their eager
/// children, a server query's pages) are dropped whole, and collections that held them read as `.partial` until
/// read again. Loads that something still holds (a live query, a server query, an entity) stay, and so do eager
/// models and rows with unsent writes or drafts.
public struct Eviction: Sendable, Hashable {
  public let maxRows: Int

  public init(maxRows: Int) {
    precondition(maxRows > 0, "eviction maxRows must be positive")
    self.maxRows = maxRows
  }

  public static func maxRows(_ count: Int) -> Eviction { Eviction(maxRows: count) }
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

@MainActor
struct WeakServerQuery {
  weak var value: (any AnyServerQuery)?
}

extension Array {
  func partitioned(_ isFirst: (Element) -> Bool) -> ([Element], [Element]) {
    var first: [Element] = []
    var second: [Element] = []
    for element in self {
      if isFirst(element) { first.append(element) } else { second.append(element) }
    }
    return (first, second)
  }
}
