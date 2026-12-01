import ClientDBCore
import Foundation

public enum FilterOp: String, Sendable, Hashable {
  case eq, ne, `in`, gt, gte, lt, lte
}

public struct Filter: Sendable, Hashable {
  public let field: String
  public let op: FilterOp
  public let values: [JSONValue]

  public init(field: String, op: FilterOp, values: [JSONValue]) {
    self.field = field
    self.op = op
    self.values = values
  }

  func matches(_ value: JSONValue) -> Bool {
    switch op {
    case .eq: return value == values[0]
    case .ne: return value != values[0]
    case .in: return values.contains(value)
    case .gt, .gte, .lt, .lte:
      // Range filters never match null (like SQL).
      if value.isNull || values[0].isNull { return false }
      let c = compareJSON(value, values[0])
      switch op {
      case .gt: return c > 0
      case .gte: return c >= 0
      case .lt: return c < 0
      default: return c <= 0
      }
    }
  }
}

public enum SortOrder: Sendable, Hashable {
  case ascending, descending
}

public enum ArchivedFilter: Sendable, Hashable {
  /// Hide archived rows (and rows whose owner is archived). The default.
  case exclude
  case include
  case only
}

/// A filter on one field of `T`, built from a key path: `\.teamId == id`, `\.priority >= 2`, `\.assigneeId == nil`.
@MainActor
public struct Predicate<T: Entity> {
  public let filter: Filter

  init<V>(_ keyPath: KeyPath<T, V>, _ op: FilterOp, _ values: [JSONValue]) {
    guard let field = T.fieldNames[keyPath] else { preconditionFailure("\(keyPath) is not a stored field of \(T.modelName)") }
    filter = Filter(field: field, op: op, values: values)
  }

  /// `field IN values`.
  public static func oneOf<V: FieldValue>(_ keyPath: KeyPath<T, V>, _ values: [V]) -> Predicate { Predicate(keyPath, .in, values.map(\.json)) }
}

@MainActor public func == <T: Entity, V: FieldValue>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .eq, [rhs.json]) }
@MainActor public func != <T: Entity, V: FieldValue>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .ne, [rhs.json]) }
@MainActor public func > <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .gt, [rhs.json]) }
@MainActor public func >= <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .gte, [rhs.json]) }
@MainActor public func < <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .lt, [rhs.json]) }
@MainActor public func <= <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .lte, [rhs.json]) }
@MainActor public func > <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V?>, rhs: V) -> Predicate<T> { Predicate(lhs, .gt, [rhs.json]) }
@MainActor public func >= <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V?>, rhs: V) -> Predicate<T> { Predicate(lhs, .gte, [rhs.json]) }
@MainActor public func < <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V?>, rhs: V) -> Predicate<T> { Predicate(lhs, .lt, [rhs.json]) }
@MainActor public func <= <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V?>, rhs: V) -> Predicate<T> { Predicate(lhs, .lte, [rhs.json]) }

/// The model-independent part of a query: plain data, comparable, used to intern live queries.
public struct QuerySpec: Sendable, Hashable {
  public var model: String
  public var filters: [Filter] = []
  public var order: [Sort] = []
  public var limit: Int?
  public var archived: ArchivedFilter = .exclude

  public struct Sort: Sendable, Hashable {
    public let field: String
    public let order: SortOrder
  }

  public init(model: String) { self.model = model }
}

/// A declarative, incrementally maintained query:
/// `Query<Issue>.where(\.teamId == id).sorted(by: \.updatedAt, .descending).limit(50)`.
@MainActor
public struct Query<T: Entity>: Hashable {
  public private(set) var spec = QuerySpec(model: T.modelName)

  public init() {}

  public static var all: Query { Query() }

  public static func `where`(_ predicates: Predicate<T>...) -> Query { Query().adding(predicates) }

  public func `where`(_ predicates: Predicate<T>...) -> Query { adding(predicates) }

  public func sorted<V: FieldValue>(by keyPath: KeyPath<T, V>, _ order: SortOrder = .ascending) -> Query {
    guard let field = T.fieldNames[keyPath] else { preconditionFailure("\(keyPath) is not a stored field of \(T.modelName)") }
    var q = self
    q.spec.order.append(.init(field: field, order: order))
    return q
  }

  public func limit(_ n: Int?) -> Query {
    var q = self
    q.spec.limit = n
    return q
  }

  public func archived(_ filter: ArchivedFilter) -> Query {
    var q = self
    q.spec.archived = filter
    return q
  }

  private func adding(_ predicates: [Predicate<T>]) -> Query {
    var q = self
    q.spec.filters.append(contentsOf: predicates.map(\.filter))
    return q
  }

  public nonisolated static func == (a: Query, b: Query) -> Bool { a.spec == b.spec }
  public nonisolated func hash(into hasher: inout Hasher) { hasher.combine(spec) }
}

/// A compiled spec: field indexes resolved against the schema.
struct CompiledQuery {
  let spec: QuerySpec
  let filters: [(field: Int, filter: Filter)]
  let order: [(field: Int, descending: Bool)]
  let archivedApplies: Bool
  /// Equality on an indexed field: the query reads that index bucket instead of the whole table.
  let source: (field: Int, key: JSONValue)?
  /// Equality on a partial-source field (or a whole partial model): what must be loaded on demand.
  let coverage: (field: String?, key: JSONValue)?

  init(_ spec: QuerySpec, meta: ModelMeta) throws {
    self.spec = spec
    filters = try spec.filters.map { f in
      guard let i = meta.fieldIndex[f.field] else { throw CoreError(.validation, "Unknown field \(f.field) on \(meta.name)") }
      return (i, f)
    }
    order = try spec.order.map { s in
      guard let i = meta.fieldIndex[s.field] else { throw CoreError(.validation, "Unknown field \(s.field) on \(meta.name)") }
      return (i, s.order == .descending)
    }
    archivedApplies = meta.archivable || meta.owner != nil
    let indexed = Set(meta.indexes.map { $0[0] })
    let eq = spec.filters.filter { $0.op == .eq }
    source = eq.first { indexed.contains($0.field) }.map { (meta.fieldIndex[$0.field]!, $0.values[0]) }
    if let partial = eq.first(where: { meta.isPartialSource($0.field) }) {
      coverage = (partial.field, partial.values[0])
    } else if meta.isPartialSource(nil) {
      coverage = (nil, .null)
    } else {
      coverage = nil
    }
  }

  func matches(_ data: [JSONValue], visible: Bool, archived: Bool) -> Bool {
    guard visible else { return false }
    if archivedApplies {
      switch spec.archived {
      case .exclude: if archived { return false }
      case .only: if !archived { return false }
      case .include: break
      }
    }
    for (field, filter) in filters where !filter.matches(data[field]) { return false }
    return true
  }

  /// Sort order; ties are broken by id so every row has a unique position.
  func less(_ a: [JSONValue], _ b: [JSONValue]) -> Bool {
    for (field, descending) in order {
      let c = compareJSON(a[field], b[field])
      if c != 0 { return descending ? c > 0 : c < 0 }
    }
    return compareJSON(a[0], b[0]) < 0
  }
}
