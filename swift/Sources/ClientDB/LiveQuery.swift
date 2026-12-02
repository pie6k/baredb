import ClientDBCore
import Foundation
import Observation

@MainActor
protocol AnyLiveQuery: AnyObject {
  var compiled: CompiledQuery { get }
  func apply(_ changes: ChangeSet)
  func rebuild()
  func setStatus(_ status: QueryStatus)
}

public enum QueryStatus: Sendable, Hashable {
  /// Every matching row is present locally.
  case complete
  /// Rows of a lazy model that aren't on the device yet; reading the query fetches them.
  case partial
  /// Being fetched.
  case loading
  /// The last fetch failed; `preload()` tries again.
  case failed(String)
}

/// The live result of a local query, maintained incrementally from the store's change sets. Interned by spec:
/// the same query returns the same object while someone holds it, and it is released with its last holder.
/// Chain it to narrow it: `team.issues.where(\.hidden == false).sorted(by: \.title)`.
@MainActor
@Observable
public final class LiveQuery<T: Entity>: AnyLiveQuery {
  /// Matching rows in order, limited by the query's `limit`. Reading it fetches rows not on the device yet.
  public var rows: [T] {
    ensureLoaded()
    return window
  }
  /// Number of matching rows, ignoring `limit`. Reading it fetches rows not on the device yet.
  public var count: Int {
    ensureLoaded()
    return total
  }
  public private(set) var status: QueryStatus = .complete
  /// True while the rows are being fetched, including a fetch this turn's reads just requested.
  public var isLoading: Bool {
    if status == .loading { return true }
    guard status == .partial, let db else { return false }
    return db.isCoveragePending(model: table.name, field: compiled.coverage.field, key: compiled.coverage.key)
  }

  private var window: [T] = []
  private var total = 0

  @ObservationIgnored let compiled: CompiledQuery
  @ObservationIgnored private weak var db: ClientDB?
  @ObservationIgnored private let table: Table
  /// Every matching row in order (not limited).
  @ObservationIgnored private var members: [RowState] = []

  init(db: ClientDB, compiled: CompiledQuery, table: Table) {
    self.db = db
    self.compiled = compiled
    self.table = table
    rebuild()
  }

  public var spec: QuerySpec { compiled.spec }

  /// The rows without fetching what isn't on the device (server queries read their pages through it).
  var currentRows: [T] { window }
  public var isEmpty: Bool { rows.isEmpty }
  public var first: T? { rows.first }
  public var last: T? { rows.last }

  public func `where`(_ predicates: Predicate<T>...) -> LiveQuery<T> {
    narrowed(Query(spec: spec).adding(predicates))
  }

  public func sorted<V: FieldValue>(by keyPath: KeyPath<T, V>, _ order: SortOrder = .ascending) -> LiveQuery<T> {
    narrowed(Query(spec: spec).sorted(by: keyPath, order))
  }

  public func limit(_ count: Int?) -> LiveQuery<T> { narrowed(Query(spec: spec).limit(count)) }

  public func archived(_ filter: ArchivedFilter) -> LiveQuery<T> { narrowed(Query(spec: spec).archived(filter)) }

  private func narrowed(_ query: Query<T>) -> LiveQuery<T> {
    guard let db else { preconditionFailure("The ClientDB of this query was closed") }
    return db.live(query)
  }

  /// Fetches the rows not on the device yet without reading them; returns when they arrived.
  public func preload() async throws {
    guard let db else { return }
    try await db.preload(model: table.name, field: compiled.coverage.field, key: compiled.coverage.key)
  }

  private func ensureLoaded() {
    guard let db else { return }
    db.touchCoverage(model: table.name, field: compiled.coverage.field, key: compiled.coverage.key)
    guard status != .complete else { return }
    db.requestCoverage(model: table.name, field: compiled.coverage.field, key: compiled.coverage.key)
  }

  func setStatus(_ next: QueryStatus) {
    if status != next { status = next }
  }

  func rebuild() {
    let source = compiled.source.map { table.bucket($0.field, $0.key) } ?? table.rows.values
    members = source.filter { compiled.matches($0.data, visible: $0.visible, archived: $0.archived) }.sorted { compiled.less($0.data, $1.data) }
    publish()
  }

  func apply(_ changes: ChangeSet) {
    if changes.resets.contains(table.name) {
      rebuild()
      return
    }
    var removed: [RowChange] = []
    var inserted: [RowState] = []
    for change in changes.rows where change.row.table === table {
      let row = change.row
      if compiled.matches(change.previousData, visible: change.previousVisible, archived: change.previousArchived) { removed.append(change) }
      if compiled.matches(row.data, visible: row.visible, archived: row.archived) { inserted.append(row) }
    }
    if removed.isEmpty && inserted.isEmpty { return }
    // Members are sorted by the data they had at the previous change set, so remove every changed row
    // before inserting by current data.
    if removed.count == 1 {
      if let index = position(of: removed[0].row, key: removed[0].previousData) { members.remove(at: index) }
    } else if !removed.isEmpty {
      let gone = Set(removed.map(\.row))
      members.removeAll { gone.contains($0) }
    }
    for row in inserted { members.insert(row, at: insertionIndex(row.data)) }
    publish()
  }

  private func insertionIndex(_ data: [JSONValue]) -> Int {
    var low = 0
    var high = members.count
    while low < high {
      let middle = (low + high) / 2
      if compiled.less(members[middle].data, data) { low = middle + 1 } else { high = middle }
    }
    return low
  }

  private func position(of row: RowState, key: [JSONValue]) -> Int? {
    let index = insertionIndex(key)
    if index < members.count, members[index] === row { return index }
    return members.firstIndex { $0 === row }
  }

  private func publish() {
    guard let db else { return }
    let window = compiled.spec.limit.map { Array(members.prefix($0)) } ?? members
    if window.count != self.window.count || zip(window, self.window).contains(where: { $0.id != $1.id }) {
      self.window = window.map { db.entity(T.self, $0) }
    }
    if total != members.count { total = members.count }
  }
}
