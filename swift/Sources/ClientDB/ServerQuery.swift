import ClientDBCore
import Foundation
import Observation

@MainActor
protocol AnyServerQuery: AnyObject {
  /// The tracked load holding its pages (eviction).
  var load: Int? { get }
  func invalidate()
  func reset()
}

/// A server query (`db.issues.query(where: …, limit: 20)`), interned by its request while someone holds it.
/// Its rows are the device's matching rows, live and in order, up to the last row of the loaded pages (at most
/// `limit` per loaded page). The first read asks the server; once answered it reads as complete. When the
/// session's groups change, it reads as partial and asks again at once (it is held, so someone reads it).
@MainActor
@Observable
public final class ServerQuery<T: Entity>: AnyServerQuery {
  public let request: QueryRequest
  private var answered = false
  /// Answered before the session's groups changed: reads as partial until it is asked again.
  private var stale = false
  /// Position of the last loaded row while the server has more; nil once every page is loaded.
  private var boundary: QueryCursor?
  private var pages = 0
  private var failure: String?
  private var scheduled = false
  private var busy = false
  /// `reset()` calls so far: pages requested before the last one don't count as answers.
  @ObservationIgnored private var resets = 0
  @ObservationIgnored private(set) var load: Int?
  @ObservationIgnored private var queue: Task<Result<Void, Error>, Never>?
  @ObservationIgnored private weak var db: ClientDB?
  @ObservationIgnored private let base: LiveQuery<T>
  @ObservationIgnored private let orderField: Int
  @ObservationIgnored private let width: Int

  init(db: ClientDB, base: LiveQuery<T>, request: QueryRequest) {
    self.db = db
    self.base = base
    self.request = request
    orderField = request.order.flatMap { db.schema[request.model]?.fieldIndex[$0.field] } ?? 0
    width = db.schema[request.model]?.fields.count ?? 1
  }

  /// The loaded rows in order. Reading it asks the server once (a failed request only again through `preload()`,
  /// `refresh()` or `loadMore()`).
  public var rows: [T] {
    read()
    return window()
  }

  public var count: Int { rows.count }
  public var isEmpty: Bool { rows.isEmpty }
  public var first: T? { rows.first }
  public var last: T? { rows.last }

  public var status: QueryStatus {
    read()
    if answered && !stale { return .complete }
    if !window().isEmpty { return .partial }
    if scheduled || busy { return .loading }
    if let failure { return .failed(failure) }
    return .partial
  }

  public var isLoading: Bool { status == .loading }

  /// The server has rows after the loaded pages.
  public var hasMore: Bool { answered && boundary != nil }

  private func read() {
    if let load { db?.touchLoad(load) }
    guard let db, !(answered && !stale), !busy, !scheduled, failure == nil, db.canQuery else { return }
    scheduled = true
    // Reads happen while views render: ask (and change `status`) after them.
    Task { @MainActor in
      self.scheduled = false
      if !self.answered || self.stale { try? await self.fetch(pages: max(1, self.pages)) }
    }
  }

  private func window() -> [T] {
    var rows = base.currentRows
    if answered, let boundary {
      var position = Array(repeating: JSONValue.null, count: width)
      position[0] = .string(boundary.id)
      if orderField != 0 { position[orderField] = boundary.value }
      let end = rows.firstIndex { base.compiled.less(position, $0._row.data) } ?? rows.count
      rows = Array(rows.prefix(end))
    }
    return Array(rows.prefix(request.limit * max(1, pages)))
  }

  /// Runs `task` after the request in progress, as the one in progress.
  private func exclusive(_ task: @escaping @MainActor () async throws -> Void) async throws {
    let previous = queue
    let current = Task { @MainActor () -> Result<Void, Error> in
      _ = await previous?.value
      self.busy = true
      do {
        try await task()
        return .success(())
      } catch {
        return .failure(error)
      }
    }
    queue = current
    let outcome = await current.value
    if queue == current {
      queue = nil
      busy = false
    }
    try outcome.get()
  }

  /// Loads the first `pages` pages again and replaces the result with them.
  private func fetch(pages: Int) async throws {
    try await exclusive { [self] in
      guard let db else { return }
      let resetsBefore = resets
      do {
        var after: QueryCursor?
        var loaded = 0
        repeat {
          var page = request
          page.after = after
          let (result, load) = try await db.runQuery(page, into: self.load)
          if resetsBefore != resets { return }
          self.load = load ?? self.load
          after = result.cursor
          loaded += 1
        } while loaded < pages && after != nil
        answered = true
        stale = false
        failure = nil
        boundary = after
        self.pages = loaded
      } catch {
        failure = String(describing: error)
        throw error
      }
    }
  }

  /// Fetches the page after the loaded ones (the first page when nothing was loaded yet).
  public func loadMore() async throws {
    if !answered { return try await preload() }
    try await exclusive { [self] in
      guard let db, answered, let after = boundary else { return }
      var page = request
      page.after = after
      let resetsBefore = resets
      let (result, load) = try await db.runQuery(page, into: self.load)
      if resetsBefore != resets { return }
      self.load = load ?? self.load
      boundary = result.cursor
      pages += 1
    }
  }

  /// Asks the server again for the loaded pages.
  public func refresh() async throws {
    guard db?.canQuery == true else { return }
    try await fetch(pages: max(1, pages))
  }

  /// Asks the server now, unless it already answered; returns when the answer is applied.
  public func preload() async throws {
    guard db?.canQuery == true, !(answered && !stale) else { return }
    failure = nil
    try await fetch(pages: max(1, pages))
  }

  func invalidate() {
    guard answered else { return }
    stale = true
    failure = nil
    Task { @MainActor in try? await self.refresh() }
  }

  /// Its rows are gone (evicted, or the local data was cleared): it reads as not answered again.
  func reset() {
    resets += 1
    load = nil
    answered = false
    stale = false
    boundary = nil
    pages = 0
    failure = nil
  }
}
