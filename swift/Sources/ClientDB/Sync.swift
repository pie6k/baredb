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
  /// The last attempt failed; it is retried with backoff.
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

  public init(transport: any SyncTransport, realtime: Bool = false, pollInterval: Duration? = .seconds(30), pushDelay: Duration = .milliseconds(20)) {
    self.transport = transport
    self.realtime = realtime
    self.pollInterval = pollInterval
    self.pushDelay = pushDelay
  }

  /// A clientdb server at `url` (the sync mount point, e.g. `https://app.example.com/api/sync`).
  public init(
    url: URL, realtime: Bool = false, pollInterval: Duration? = .seconds(30), session: URLSession = .shared,
    token: @escaping @Sendable () async throws -> String? = { nil }
  ) {
    self.init(transport: HTTPTransport(baseURL: url, session: session, token: token), realtime: realtime, pollInterval: pollInterval)
  }
}

extension ClientDB {
  /// Pulls (and pushes pending writes) now. Call it when the app becomes active.
  public func sync() async throws {
    guard let sync else { throw SyncError.notConnected }
    try await sync.pullNow()
  }

  /// Waits until every local write committed so far is confirmed or rejected by the server.
  public func settled() async {
    for tx in replica.outbox() { try? await waitForSettlement(tx.clientTransactionId) }
  }
}

/// The sync state machine: bootstrap, then pull (HTTP) or a live WebSocket, pushes, partial loads,
/// reloads and reconnects with backoff. Runs on the main actor next to the replica; network IO and
/// JSON decoding happen in the transport, off the main actor.
@MainActor
final class SyncClient {
  private weak var db: ClientDB?
  private let options: SyncOptions
  private var transport: any SyncTransport { options.transport }
  private var running = true
  private var pulling = false
  private var pullAgain = false
  private var pullWaiters: [CheckedContinuation<Void, Error>] = []
  private var pushScheduled = false
  private var live: (any LiveConnection)?
  private var sentTxIds = Set<String>()
  private var attempt = 0
  private var realtimeUnavailable = false
  private var mainTask: Task<Void, Never>?
  private var pollTask: Task<Void, Never>?

  init(db: ClientDB, options: SyncOptions) {
    self.db = db
    self.options = options
  }

  private func setStatus(_ status: SyncStatus) {
    guard let db, db.syncStatus != status else { return }
    if case .outdated = db.syncStatus { return }
    db.syncStatus = status
  }

  func start(refetch: [String]?) {
    mainTask = Task { await self.run(refetch: refetch) }
  }

  func stop() {
    running = false
    mainTask?.cancel()
    pollTask?.cancel()
    live?.close()
    live = nil
    setStatus(.closed)
  }

  private func run(refetch: [String]?) async {
    var refetch = refetch
    while running && !Task.isCancelled {
      do {
        guard let db else { return }
        if db.replica.syncId == nil {
          try await bootstrap(models: nil)
        } else if let models = refetch, !models.isEmpty {
          try await bootstrap(models: models)
          db.refetched(models)
        }
        refetch = nil
        try await pullNow()
        attempt = 0
        if options.realtime && !realtimeUnavailable {
          do {
            try await runLive()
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
      } catch {
        if !handle(error) { return }
      }
      guard running else { return }
      attempt += 1
      try? await Task.sleep(for: .milliseconds(min(30_000, 250 * (1 << min(attempt, 7)))))
    }
  }

  /// Reports an error; returns false when sync must stop.
  @discardableResult
  private func handle(_ error: Error) -> Bool {
    db?.report(error)
    if let error = error as? SyncError {
      switch error {
      case .schemaOutdated, .server(code: "ProtocolMismatch", _), .server(code: "SchemaOutdated", _):
        setStatus(.outdated(error.description))
        running = false
        db?.failReady(error)
        return false
      default: break
      }
    }
    setStatus(.offline(String(describing: error)))
    return true
  }

  private static func isUnsupported(_ error: Error) -> Bool {
    let ns = error as NSError
    return ns.domain == NSURLErrorDomain && ns.code == NSURLErrorUnsupportedURL
  }

  private func startPolling(fallback: Bool = false) {
    guard let interval = options.pollInterval ?? (fallback ? .seconds(10) : nil), pollTask == nil else { return }
    pollTask = Task {
      while running && !Task.isCancelled {
        try? await Task.sleep(for: interval)
        guard running else { return }
        do { try await pullNow() } catch { handle(error) }
      }
    }
  }

  private var hello: Hello {
    Hello(clientId: db?.clientId ?? "", since: db?.replica.syncId, knownGroups: db?.replica.groups.elements ?? [])
  }

  // MARK: Bootstrap

  private func bootstrap(models: [String]?) async throws {
    guard let db else { return }
    setStatus(.bootstrapping)
    var meta: (syncId: String, groups: [String])?
    var critical = Set(db.schema.models.filter { $0.load == .eagerCritical }.map(\.name))
    for try await message in try await transport.bootstrap(models: models) {
      switch message {
      case .meta(let version, let syncId, let groups, let schemaHash, let viewer):
        if version != protocolVersion { throw SyncError.server(code: "ProtocolMismatch", message: "server speaks protocol \(version)") }
        if schemaHash != db.schema.hash { throw SyncError.schemaOutdated(server: schemaHash, client: db.schema.hash) }
        meta = (syncId, groups)
        db.setViewer(viewer)
      case .rows(let model, let rows):
        db.ingest(model, rows)
      case .done(let model):
        critical.remove(model)
        if critical.isEmpty && models == nil { db.markReady(.critical) }
      case .error(let code, let message):
        throw SyncError.server(code: code, message: message)
      case .end, .actions, .reset:
        break
      }
    }
    guard let meta else { throw SyncError.badResponse("bootstrap without meta") }
    let known = Set(db.replica.groups.elements)
    let serverGroups = Set(meta.groups)
    let full = models == nil
    db.receive(
      SyncPacket(
        syncId: full ? meta.syncId : nil,
        actions: [.groups(add: meta.groups.filter { !known.contains($0) }, remove: full ? db.replica.groups.elements.filter { !serverGroups.contains($0) } : [])]))
    if full { db.markReady(.critical) }
  }

  // MARK: Pull / push

  /// Pushes the outbox and applies everything since our sync id. Concurrent calls share one pull loop.
  func pullNow() async throws {
    if pulling {
      pullAgain = true
      return try await withCheckedThrowingContinuation { pullWaiters.append($0) }
    }
    pulling = true
    defer { pulling = false }
    do {
      repeat {
        pullAgain = false
        try await pullOnce()
      } while pullAgain && running
      if live == nil { setStatus(.online) }
      db?.markReady(.all)
      for w in pullWaiters { w.resume() }
      pullWaiters = []
    } catch {
      for w in pullWaiters { w.resume(throwing: error) }
      pullWaiters = []
      throw error
    }
  }

  private func pullOnce() async throws {
    guard let db else { return }
    if db.replica.syncId == nil { try await bootstrap(models: nil) }
    if live == nil { setStatus(.syncing) }
    let outbox = live == nil ? db.replica.outbox() : []
    var hello = self.hello
    hello.since = db.replica.syncId ?? "0"
    var actions: [SyncAction] = []
    for try await message in try await transport.pull(PullRequest(hello: hello, transactions: outbox, pending: outbox.map(\.clientTransactionId))) {
      switch message {
      case .meta(let version, _, _, let schemaHash, let viewer):
        if version != protocolVersion { throw SyncError.server(code: "ProtocolMismatch", message: "server speaks protocol \(version)") }
        if schemaHash != db.schema.hash { throw SyncError.schemaOutdated(server: schemaHash, client: db.schema.hash) }
        db.setViewer(viewer)
      case .actions(let list):
        actions.append(contentsOf: list)
      case .end(let syncId, let confirmed, let rejected):
        db.receive(SyncPacket(syncId: syncId, actions: actions, confirmed: confirmed, rejected: rejected))
        actions = []
      case .reset:
        db.resetReplica()
        try await bootstrap(models: nil)
        pullAgain = true
        return
      case .error(let code, let message):
        throw SyncError.server(code: code, message: message)
      case .rows(let model, let rows):
        db.ingest(model, rows)
      case .done:
        break
      }
    }
  }

  /// Local writes: send them over the live socket, or schedule a pull that carries them.
  func outboxChanged() {
    guard running else { return }
    if live != nil {
      Task { await sendOutbox() }
      return
    }
    guard !pushScheduled else { return }
    pushScheduled = true
    Task {
      try? await Task.sleep(for: options.pushDelay)
      pushScheduled = false
      do { try await pullNow() } catch { handle(error) }
    }
  }

  private func sendOutbox() async {
    guard let db, let live else { return }
    let transactions = db.replica.outbox().filter { !sentTxIds.contains($0.clientTransactionId) }
    guard !transactions.isEmpty else { return }
    for tx in transactions { sentTxIds.insert(tx.clientTransactionId) }
    do { try await live.send(.transactions(transactions)) } catch { for tx in transactions { sentTxIds.remove(tx.clientTransactionId) } }
  }

  // MARK: Live

  private func runLive() async throws {
    guard let db, running else { return }
    let connection = try await transport.connect(hello)
    live = connection
    db.isLive = true
    sentTxIds = []
    defer {
      live = nil
      db.isLive = false
      connection.close()
    }
    setStatus(.online)
    attempt = 0
    // Exactly-once on the server makes resending everything after a reconnect safe.
    await sendOutbox()
    for try await message in connection.messages {
      switch message {
      case .hello(let viewer):
        db.setViewer(viewer)
      case .packet(let packet):
        db.receive(packet)
      case .error(let code, let message):
        throw SyncError.server(code: code, message: message)
      }
      guard running else { return }
    }
    throw SyncError.badResponse("connection closed")
  }

  // MARK: Partial loads and reloads

  func partial(_ loads: [CoverageLoad]) async throws -> [SyncAction] {
    try await transport.partial(loads)
  }

  func reload(_ model: String) {
    Task {
      guard let db else { return }
      do {
        let generation = try db.replica.startReload(model)
        let actions = try await transport.partial([CoverageLoad(model: model, field: nil, key: .null)])
        db.replica.receive(SyncPacket(syncId: nil, actions: actions))
        try db.replica.finishReload(model, generation)
        db.flush()
      } catch {
        handle(error)
      }
    }
  }
}
