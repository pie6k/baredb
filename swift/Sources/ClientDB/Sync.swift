import ClientDBCore
import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public enum SyncStatus: Sendable, Hashable {
  /// No sync configured, or not started.
  case idle
  case bootstrapping
  case syncing
  /// Up to date (HTTP) or connected (realtime).
  case online
  /// The last attempt failed; it is retried with backoff (unless the server refused the session).
  case offline(String)
  /// The server runs another protocol or schema version; the app must update. Sync stopped.
  case outdated(String)
  case closed
}

public struct SyncOptions: Sendable {
  public var transport: any SyncTransport
  /// Keep a WebSocket open for live updates. Without it the client pulls after local writes, on
  /// `sync()`, and every `pollInterval`.
  public var realtime: Bool
  public var pollInterval: Duration?
  /// Delay between local writes and the push that carries them (HTTP mode), to batch fast edits.
  public var pushDelay: Duration
  /// Called once when the server changed a model this client uses (`ClientDB.version` is `.reloadRequired`): this
  /// build can't sync anymore, so writes throw until the app updates. Show your own prompt here.
  public var onReloadRequired: (@MainActor @Sendable () -> Void)?

  public init(
    transport: any SyncTransport, realtime: Bool = false, pollInterval: Duration? = .seconds(30), pushDelay: Duration = .milliseconds(20),
    onReloadRequired: (@MainActor @Sendable () -> Void)? = nil
  ) {
    self.onReloadRequired = onReloadRequired
    self.transport = transport
    self.realtime = realtime
    self.pollInterval = pollInterval
    self.pushDelay = pushDelay
  }

  /// A clientdb server at `url` (the sync mount point, e.g. `https://app.example.com/api/sync`). `token` is sent
  /// as `Authorization: Bearer` on every request, the WebSocket included, for the server's `session()` to verify.
  public init(
    url: URL, realtime: Bool = false, pollInterval: Duration? = .seconds(30), session: URLSession = .shared,
    token: @escaping @Sendable () async throws -> String? = { nil }, onReloadRequired: (@MainActor @Sendable () -> Void)? = nil
  ) {
    self.init(
      transport: HTTPTransport(baseURL: url, session: session, token: token), realtime: realtime, pollInterval: pollInterval,
      onReloadRequired: onReloadRequired)
  }
}

extension ClientDB {
  /// Pushes pending writes and brings this device up to date with everything the server committed before the
  /// call: returns after a pull that started after it (with a pull in flight, the next one; calls made meanwhile
  /// share it). With a live socket, a barrier on the socket instead of a pull.
  public func sync() async throws {
    guard let sync else { throw SyncError.notConnected }
    do {
      try await sync.sync()
    } catch {
      // Sets the status as a background sync's failure would (an outdated client stops syncing).
      sync.failed(error)
      throw error
    }
  }
}

/// The server reported another viewer than the stored data's; the local data is already cleared.
struct ViewerChanged: Error {}

/// The sync state machine: bootstrap, then pull (HTTP) or a live WebSocket, pushes, lazy loads, server queries,
/// barriers and reconnects with backoff. Runs on the main actor next to the replica; network IO and JSON
/// decoding happen in the transport, off the main actor.
@MainActor
final class SyncClient {
  private weak var db: ClientDB?
  private let options: SyncOptions
  private let transport: any SyncTransport
  private var running = true
  /// An outdated client or a refused session: no retries until a sync succeeds again.
  private var stopped = false
  private var pushScheduled = false
  private var live: (any LiveConnection)?
  /// The live connection once its `hello` is sent; barriers go through it.
  private var liveReady = false
  private var barriers: [String: CheckedContinuation<String??, Never>] = [:]
  /// Replays the replica asked for and the server hasn't answered: sent with every pull, and again on a new socket.
  private var replays = OrderedDictionary<String, Replay>()
  /// The interest set the server has from this client's last answered pull: later pulls name it by hash or change it.
  private var sentInterest: (hash: String, addresses: Set<String>)?
  private var sentTransactionIds = Set<String>()
  /// Transactions first sent on the current socket (their `baseSyncId` is dropped if the server answers `reset`).
  private var firstSentOnSocket: [String] = []
  private var attempt = 0
  private var realtimeUnavailable = false
  private var mainTask: Task<Void, Never>?
  private var pollTask: Task<Void, Never>?
  /// Pulls (or live barriers) started so far; each `sync()` caller waits for one numbered above the count at its call.
  private var pullsStarted = 0
  private var pulling = false
  private var syncCallers: [(after: Int, continuation: CheckedContinuation<Void, Error>)] = []
  /// `afterSync()` callers: resumed by the first successful pull numbered above `after`.
  private var syncWaiters: [(after: Int, continuation: CheckedContinuation<Void, Never>)] = []
  /// A fresh load after the server answered `reset`.
  private var startingOver: Task<Void, Error>?
  /// The server's request limits, from its last `meta` or `hello`.
  private(set) var limits = Limits.defaults

  init(db: ClientDB, options: SyncOptions) {
    self.db = db
    self.options = options
    transport = options.transport.forClient(db.schema, clientId: db.clientId)
  }

  private func setStatus(_ status: SyncStatus) {
    guard let db, db.syncStatus != status else { return }
    if case .outdated = db.syncStatus { return }
    db.syncStatus = status
  }

  func start(refetch: [String]) {
    mainTask = Task { await self.run(refetch: refetch) }
  }

  func stop() {
    running = false
    mainTask?.cancel()
    pollTask?.cancel()
    live?.close()
    live = nil
    endBarriers()
    setStatus(.closed)
    for caller in syncCallers { caller.continuation.resume() }
    syncCallers = []
    for waiter in syncWaiters { waiter.continuation.resume() }
    syncWaiters = []
  }

  private var load: LoadMode { db?.load ?? .schema }

  private func run(refetch: [String]) async {
    var refetch = refetch
    while running && !Task.isCancelled {
      do {
        guard let db else { return }
        if db.replica.syncId == nil {
          try await bootstrap(models: nil)
        } else if !refetch.isEmpty {
          try await bootstrap(models: refetch)
          db.refetched(refetch)
        }
        refetch = []
        try await sync()
        attempt = 0
        if options.realtime && !realtimeUnavailable {
          do {
            try await runLive()
            continue
          } catch where Self.isUnsupported(error) {
            // The platform can't open WebSockets (e.g. Linux with a libcurl built without them): poll instead.
            realtimeUnavailable = true
            db.report(error)
            startPolling(fallback: true)
            setStatus(.online)
            return
          }
        } else {
          startPolling()
          return
        }
      } catch is ViewerChanged {
        continue
      } catch {
        if !running || !failed(error) { return }
      }
      guard running else { return }
      attempt += 1
      try? await Task.sleep(for: .milliseconds(min(30_000, 250 * (1 << min(attempt, 7)))))
    }
  }

  /// A sync failed: reports it and sets the status. Returns false when sync must stop retrying (an outdated client,
  /// or a refused session).
  @discardableResult
  func failed(_ error: Error) -> Bool {
    guard running else { return false }
    db?.report(error)
    if let error = error as? ProtocolError, error.mismatch {
      setStatus(.outdated(error.description))
      running = false
      stopSyncing(error)
      return false
    }
    if let error = error as? SyncError {
      switch error {
      case .schemaOutdated, .server(code: "ProtocolMismatch", _), .server(code: "SchemaOutdated", _):
        setStatus(.outdated(error.description))
        running = false
        stopSyncing(error)
        return false
      case .unauthorized, .notAllowed(permission: .load, _):
        setStatus(.offline(error.description))
        stopSyncing(error)
        return false
      default: break
      }
    }
    setStatus(.offline(String(describing: error)))
    return true
  }

  /// Syncing stopped until something new succeeds: nothing waits for a sync meanwhile.
  private func stopSyncing(_ error: Error) {
    stopped = true
    db?.failReady(error)
    for waiter in syncWaiters { waiter.continuation.resume() }
    syncWaiters = []
  }

  private static func isUnsupported(_ error: Error) -> Bool {
    let error = error as NSError
    return error.domain == NSURLErrorDomain && error.code == NSURLErrorUnsupportedURL
  }

  private func startPolling(fallback: Bool = false) {
    guard let interval = options.pollInterval ?? (fallback ? .seconds(10) : nil), pollTask == nil else { return }
    pollTask = Task {
      while running && !Task.isCancelled {
        try? await Task.sleep(for: interval)
        guard running else { return }
        do { try await sync() } catch { failed(error) }
      }
    }
  }

  private func hello(_ transactions: [WireTransaction], interest: Bool) -> Hello {
    let own = db?.clientId ?? ""
    var others = OrderedSet<String>()
    for transaction in transactions where transaction.clientId != own { others.insert(transaction.clientId) }
    return Hello(
      clientId: own, sinceSyncId: db?.replica.syncId, knownTokens: db?.replica.tokens.elements ?? [], planHash: db?.replica.planHash, clientIds: others.elements,
      load: load, interest: interest ? db?.replica.interest() : nil)
  }

  /// The server's verdict on this build's schema (`meta`, the WebSocket `hello`): a reload stops sync and refuses writes.
  private func checkSchema(_ schema: SchemaState) throws {
    guard let db else { return }
    let next = schema.compatibility
    let first = next == .reloadRequired && db.version != .reloadRequired
    if db.version != next { db.version = next }
    if next == .reloadRequired {
      if first {
        db.writesRefused = SyncError.schemaOutdated(server: schema.schema, client: db.schema.id)
        options.onReloadRequired?()
      }
      throw SyncError.schemaOutdated(server: schema.schema, client: db.schema.id)
    }
  }

  // MARK: Bootstrap

  /// A full bootstrap, or a refetch of `models`. A lazy database gets only the session's meta (tokens, plan, sync id, viewer).
  private func bootstrap(models: [String]?) async throws {
    guard let db else { return }
    setStatus(.bootstrapping)
    var syncId: String?
    for try await message in try await transport.bootstrap(models: models, load: load) {
      try checkRunning()
      switch message {
      case .meta(let metaSyncId, let tokens, let planHash, let plan, let schema, let session, let limits):
        try checkSchema(schema)
        if let limits { self.limits = limits }
        db.verified(session)
        if models != nil { continue }
        syncId = metaSyncId
        db.setAccess(tokens: tokens, planHash: planHash, plan: plan)
      case .rows(let model, let rows):
        db.ingest(model, rows)
      case .covered(let loads):
        db.markLoaded(loads)
      case .end:
        if models == nil { db.receive(SyncPacket(syncId: syncId)) }
      case .error(let code, let message, let permission):
        throw SyncError.server(code: code, message: message, permission: permission)
      case .done, .actions, .reset, .revalidate, .replay, .interestUnknown:
        break
      }
    }
    if models == nil { db.markReady() }
  }

  /// The server can't catch this client up (it pruned its log past our position, or was restored from a backup):
  /// loads afresh, dropping rows the server no longer sends, keeping unsent changes.
  private func startOver() async throws {
    if let startingOver { return try await startingOver.value }
    let task = Task { @MainActor in
      guard let db = self.db else { return }
      try await db.replaceServerState { try await self.bootstrap(models: nil) }
    }
    startingOver = task
    defer { startingOver = nil }
    try await task.value
  }

  // MARK: Pull / push

  /// Returns after a pull (or live barrier) that started after the call succeeded, or throws its error.
  func sync() async throws {
    guard running else { return }
    let after = pullsStarted
    try await withCheckedThrowingContinuation { continuation in
      syncCallers.append((after, continuation))
      Task { await self.drivePulls() }
    }
  }

  /// Returns once a pull that starts after the call succeeds, however many retries that takes, or once syncing
  /// stops (closed, outdated client, refused session).
  func afterSync() async {
    guard running, !stopped else { return }
    let after = pullsStarted
    await withCheckedContinuation { syncWaiters.append((after, $0)) }
  }

  private func drivePulls() async {
    guard !pulling else { return }
    pulling = true
    defer { pulling = false }
    while running, syncCallers.contains(where: { $0.after >= pullsStarted }) {
      pullsStarted += 1
      let number = pullsStarted
      var failure: Error?
      do {
        if let syncId = await liveBarrier() {
          db?.advance(syncId)
        } else {
          try await pullOnce()
          if live == nil { setStatus(.online) }
          db?.markReady()
        }
      } catch {
        failure = error
      }
      let (due, waiting) = syncCallers.partitioned { $0.after < number }
      syncCallers = waiting
      for caller in due {
        if let failure { caller.continuation.resume(throwing: failure) } else { caller.continuation.resume() }
      }
      if failure == nil {
        stopped = false
        let (resumed, remaining) = syncWaiters.partitioned { $0.after < number }
        syncWaiters = remaining
        for waiter in resumed { waiter.continuation.resume() }
      }
    }
  }

  /// A pull's interest: the whole set the first time, then its hash with what changed since the last answered pull.
  private func pullInterest() -> (hello: [String]?, hash: String?, change: InterestChange?, sent: (hash: String, addresses: Set<String>)?) {
    guard let list = db?.replica.interest() else { return (nil, nil, nil, nil) }
    let addresses = Set(list)
    let sent = (hash: interestHash(list), addresses: addresses)
    guard let last = sentInterest else { return (list, sent.hash, nil, sent) }
    if last.hash == sent.hash { return (nil, sent.hash, nil, sent) }
    let add = list.filter { !last.addresses.contains($0) }
    let remove = last.addresses.filter { !addresses.contains($0) }.sorted { $0.jsLess($1) }
    if add.count + remove.count >= addresses.count { return (list, sent.hash, nil, sent) }
    return (nil, sent.hash, InterestChange(baseHash: last.hash, add: add, remove: remove), sent)
  }

  private func pullOnce() async throws {
    guard let db else { return }
    if db.replica.syncId == nil { return try await bootstrap(models: nil) }
    if let startingOver { try await startingOver.value }
    if live == nil { setStatus(.syncing) }
    let (outbox, firstSent) = live == nil ? await db.outgoing() : ([], [])
    var hello = hello(outbox, interest: false)
    hello.sinceSyncId = db.replica.syncId ?? "0"
    let interest = pullInterest()
    hello.interest = interest.hello
    let request = PullRequest(
      hello: hello, interestHash: interest.hash, interestChange: interest.change, replays: replays.values, transactions: outbox,
      pending: outbox.map(\.clientTransactionId))
    do {
      for try await message in try await transport.pull(request) {
        try checkRunning()
        if case .interestUnknown = message {
          sentInterest = nil
          return try await pullOnce()
        }
        sentInterest = interest.sent
        switch message {
        case .meta(_, _, _, _, let schema, let session, let limits):
          try checkSchema(schema)
          if let limits { self.limits = limits }
          if db.verified(session) { throw ViewerChanged() }
        case .actions(let actions, let droppedUnknownActions):
          db.receive(SyncPacket(syncId: nil, actions: actions))
          if droppedUnknownActions { revalidateAfterUnknownActions() }
        case .replay(let result):
          guard replays[result.id] != nil else { continue }
          replays[result.id] = nil
          db.applyReplay(result)
          if result.droppedUnknownActions { revalidateAfterUnknownActions() }
        case .end(let syncId, let confirmed, let rejected):
          db.receive(SyncPacket(syncId: syncId, confirmed: confirmed, rejected: rejected))
        case .revalidate:
          await db.unsend(firstSent)
          await db.revalidateAll()
          return try await pullOnce()
        case .reset:
          await db.unsend(firstSent)
          try await startOver()
          // The outbox stays: send it now, so its confirmations come from the new position.
          return try await pullOnce()
        case .error(let code, let message, let permission):
          throw SyncError.server(code: code, message: message, permission: permission)
        case .rows(let model, let rows):
          db.ingest(model, rows)
        case .covered(let loads):
          db.markLoaded(loads)
        case .done, .interestUnknown:
          break
        }
      }
    } catch is ViewerChanged {
      replays = OrderedDictionary()
      sentInterest = nil
      try await bootstrap(models: nil)
    }
  }

  /// Actions of a type this client doesn't know (a newer server) were dropped: everything held is read again, so the
  /// client never keeps rows those actions changed.
  private func revalidateAfterUnknownActions() {
    Task { await self.db?.revalidateAll() }
  }

  /// The replica wants changes of more addresses, or replays of what they received behind the stream: over the live
  /// socket at once, otherwise with the next pull (started now when there is a replay to ask).
  func interest(_ delta: InterestDelta) {
    for replay in delta.replays { replays[replay.id] = replay }
    if liveReady, let live {
      Task {
        if !delta.add.isEmpty { try? await live.send(.interest(add: delta.add, replay: nil)) }
        for replay in delta.replays { try? await live.send(.interest(add: [], replay: replay)) }
      }
      return
    }
    if !delta.replays.isEmpty { Task { try? await self.sync() } }
  }

  /// An answer waits for the stream to reach its stamp: a barrier on the live socket, otherwise a pull.
  func reach() {
    Task {
      if liveReady, let syncId = await liveBarrier() {
        db?.advance(syncId)
        return
      }
      do { try await sync() } catch { failed(error) }
    }
  }

  /// Local writes: send them over the live socket, or schedule a pull that carries them.
  func outboxChanged() {
    guard running else { return }
    if liveReady {
      Task { await sendOutbox() }
      return
    }
    guard !pushScheduled else { return }
    pushScheduled = true
    Task {
      try? await Task.sleep(for: options.pushDelay)
      pushScheduled = false
      do { try await sync() } catch { failed(error) }
    }
  }

  private func sendOutbox() async {
    guard let db, let live else { return }
    let (outbox, firstSent) = await db.outgoing()
    firstSentOnSocket.append(contentsOf: firstSent)
    let transactions = outbox.filter { !sentTransactionIds.contains($0.clientTransactionId) }
    guard !transactions.isEmpty else { return }
    for transaction in transactions { sentTransactionIds.insert(transaction.clientTransactionId) }
    do {
      try await live.send(.transactions(transactions))
    } catch {
      for transaction in transactions { sentTransactionIds.remove(transaction.clientTransactionId) }
    }
  }

  // MARK: Live

  /// Sends unsent transactions, then `sync`; the server answers `synced` with the stream's position once everything
  /// committed before it is delivered on this socket. Nil without an open socket, or when it closes first.
  private func liveBarrier() async -> String?? {
    guard liveReady, let connection = live else { return nil }
    await sendOutbox()
    let id = db?.environment.newId() ?? UUID().uuidString
    return await withCheckedContinuation { continuation in
      barriers[id] = continuation
      Task {
        do { try await connection.send(.sync(id: id)) } catch { self.barriers.removeValue(forKey: id)?.resume(returning: nil) }
      }
    }
  }

  private func endBarriers() {
    let waiting = barriers
    barriers = [:]
    for (_, continuation) in waiting { continuation.resume(returning: nil) }
  }

  /// An answer showed the requests' session holding other tokens than the socket's (credentials switched to another
  /// role of the same user): the socket reconnects, so the server resolves its session from the current credentials.
  /// At most once per `sessionReconnectInterval`, in case both keep disagreeing.
  private func sessionDiverged() {
    guard let live, Date().timeIntervalSince(lastSessionReconnect) >= Self.sessionReconnectInterval else { return }
    lastSessionReconnect = Date()
    live.close()
  }

  private static let sessionReconnectInterval: TimeInterval = 10
  private var lastSessionReconnect = Date.distantPast

  private func runLive() async throws {
    guard let db, running else { return }
    let connection = try await transport.connect(hello(db.replica.outbox(), interest: true))
    live = connection
    liveReady = true
    db.isLive = true
    sentTransactionIds = []
    firstSentOnSocket = []
    db.replica.onSessionDiverged = { [weak self] in MainActor.assumeIsolated { self?.sessionDiverged() } }
    defer {
      db.replica.onSessionDiverged = nil
      live = nil
      liveReady = false
      endBarriers()
      db.isLive = false
      connection.close()
    }
    setStatus(.online)
    attempt = 0
    // The server applies a transaction at most once, so resending everything after a reconnect is safe.
    await sendOutbox()
    for replay in replays.values { try? await connection.send(.interest(add: [], replay: replay)) }
    // A `sync()` whose pull failed is still waiting for one.
    if !syncCallers.isEmpty || !syncWaiters.isEmpty { Task { try? await self.sync() } }
    for try await message in connection.messages {
      try checkRunning()
      switch message {
      case .hello(let schema, let session, let limits):
        try checkSchema(schema)
        if let limits { self.limits = limits }
        if db.verified(session) { throw ViewerChanged() }
      case .session(let session):
        // Another viewer than the stored data's: start over (the next connection resumes from scratch).
        if db.verified(session) { throw ViewerChanged() }
      case .packet(let packet):
        db.receive(packet)
        if packet.droppedUnknownActions { revalidateAfterUnknownActions() }
      case .synced(let id, let syncId):
        barriers.removeValue(forKey: id)?.resume(returning: .some(syncId))
      case .replay(let result):
        guard replays[result.id] != nil else { continue }
        replays[result.id] = nil
        db.applyReplay(result)
        if result.droppedUnknownActions { revalidateAfterUnknownActions() }
      case .revalidate:
        await db.unsend(firstSentOnSocket)
        // Everything held is read again; the next connection resumes from the answer's position.
        await db.revalidateAll()
        return
      case .reset:
        // The server answers `reset` before applying anything sent on this socket.
        await db.unsend(firstSentOnSocket)
        // The server closes the socket; the reconnect resumes from where the fresh load ends.
        try await startOver()
        return
      case .error("SchemaUnknown", _, _):
        // The server closes the socket; the next one opens once the server has this build's manifest.
        try await transport.registerSchema()
        return
      case .error(let code, let message, let permission):
        throw SyncError.server(code: code, message: message, permission: permission)
      }
      guard running else { return }
    }
    throw SyncError.badResponse("connection closed")
  }

  // MARK: Lazy loads and server queries

  /// Rows for every load key: one request per `limits.loads` keys, merged.
  func partial(_ loads: [LoadKey]) async throws -> LoadResult {
    let planHash = db?.replica.planHash
    let transport = transport
    let results = try await inChunks(loads, of: limits.loads) { try await transport.partial($0, planHash: planHash) }
    try checkRunning()
    return LoadResult.merged(results)
  }

  func query(_ request: QueryRequest) async throws -> QueryResult {
    let result = try await transport.query(request, planHash: db?.replica.planHash)
    try checkRunning()
    return result
  }

  func revalidate(_ request: RevalidateRequest) async throws -> RevalidateResult {
    let result = try await transport.revalidate(request)
    try checkRunning()
    return result
  }

  /// Rows read again from the database: one request per `limits.forceSyncIds` ids, merged.
  func forceSync(_ request: ForceSyncRequest) async throws -> ForceSyncResult {
    let planHash = db?.replica.planHash
    let transport = transport
    let results = try await inChunks(request.ids, of: limits.forceSyncIds) {
      try await transport.forceSync(ForceSyncRequest(model: request.model, ids: $0), planHash: planHash)
    }
    try checkRunning()
    return ForceSyncResult(load: LoadResult.merged(results.map(\.load)), missing: results.flatMap(\.missing))
  }

  /// An answer that arrives after `stop()` is dropped: the database may be closed or cleared, or another
  /// database may already use its storage.
  private func checkRunning() throws {
    if !running { throw CancellationError() }
  }
}

/// `request` for each run of at most `size` items, all at once; the answers in the runs' order.
private func inChunks<Item: Sendable, Answer: Sendable>(
  _ items: [Item], of size: Int, _ request: @escaping @Sendable ([Item]) async throws -> Answer
) async throws -> [Answer] {
  try await withThrowingTaskGroup(of: (Int, Answer).self) { group in
    for (index, chunk) in items.chunked(size).enumerated() { group.addTask { (index, try await request(chunk)) } }
    var answers: [(Int, Answer)] = []
    for try await answer in group { answers.append(answer) }
    return answers.sorted { $0.0 < $1.0 }.map(\.1)
  }
}

extension Array {
  /// The elements in runs of at most `size` (one empty run for an empty array, so a request still goes out).
  func chunked(_ size: Int) -> [[Element]] {
    guard count > size else { return [self] }
    return stride(from: 0, to: count, by: size).map { Array(self[$0..<Swift.min($0 + size, count)]) }
  }
}
