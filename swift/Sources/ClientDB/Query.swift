import ClientDBCore
import Foundation

public enum SortOrder: Sendable, Hashable {
  case ascending, descending
}

public enum ArchivedFilter: Sendable, Hashable {
  /// Hide archived rows (and rows under an archived cascading parent). The default.
  case exclude
  case include
  case only
}

/// A condition on one field of `T`, built from a key path: `\.teamId == id`, `\.priority >= 2`, `\.assigneeId == nil`,
/// `.contains(\.title, "bug", caseInsensitive: true)`. The operators a field supports depend on its kind
/// (`spec/replica.md` §9): equality for booleans, ranges for numbers, timestamps and decimals, everything for text.
@MainActor
public struct Predicate<T: Entity> {
  public let clause: QueryClause

  init<V>(_ keyPath: KeyPath<T, V>, _ op: WhereOperator, _ value: JSONValue, caseInsensitive: Bool = false) {
    guard let field = T.fieldNames[keyPath] else { preconditionFailure("\(keyPath) is not a stored field of \(T.modelName)") }
    clause = .condition(QueryCondition(field: field, op: op, value: value, caseInsensitive: caseInsensitive))
  }

  private init(clause: QueryClause) { self.clause = clause }

  /// Alternatives: at least one list of predicates holds entirely, e.g. "name or email contains":
  /// `.or([.contains(\.name, text, caseInsensitive: true)], [.contains(\.email, text, caseInsensitive: true)])`.
  /// No `or` inside an `or`.
  public static func or(_ alternatives: [Predicate]...) -> Predicate {
    Predicate(
      clause: .or(
        alternatives.map { list in
          list.map { predicate in
            guard case .condition(let condition) = predicate.clause else { preconditionFailure("an or can't hold another or") }
            return condition
          }
        }))
  }

  /// `field IN values`.
  public static func oneOf<V: FieldValue>(_ keyPath: KeyPath<T, V>, _ values: [V]) -> Predicate { Predicate(keyPath, .in, .array(values.map(\.json))) }

  public static func contains(_ keyPath: KeyPath<T, String>, _ text: String, caseInsensitive: Bool = false) -> Predicate {
    Predicate(keyPath, .contains, .string(text), caseInsensitive: caseInsensitive)
  }

  public static func contains(_ keyPath: KeyPath<T, String?>, _ text: String, caseInsensitive: Bool = false) -> Predicate {
    Predicate(keyPath, .contains, .string(text), caseInsensitive: caseInsensitive)
  }

  public static func startsWith(_ keyPath: KeyPath<T, String>, _ text: String, caseInsensitive: Bool = false) -> Predicate {
    Predicate(keyPath, .startsWith, .string(text), caseInsensitive: caseInsensitive)
  }

  public static func startsWith(_ keyPath: KeyPath<T, String?>, _ text: String, caseInsensitive: Bool = false) -> Predicate {
    Predicate(keyPath, .startsWith, .string(text), caseInsensitive: caseInsensitive)
  }

  public static func endsWith(_ keyPath: KeyPath<T, String>, _ text: String, caseInsensitive: Bool = false) -> Predicate {
    Predicate(keyPath, .endsWith, .string(text), caseInsensitive: caseInsensitive)
  }

  public static func endsWith(_ keyPath: KeyPath<T, String?>, _ text: String, caseInsensitive: Bool = false) -> Predicate {
    Predicate(keyPath, .endsWith, .string(text), caseInsensitive: caseInsensitive)
  }
}

@MainActor public func == <T: Entity, V: FieldValue>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .is, rhs.json) }
@MainActor public func > <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .gt, rhs.json) }
@MainActor public func >= <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .gte, rhs.json) }
@MainActor public func < <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .lt, rhs.json) }
@MainActor public func <= <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V>, rhs: V) -> Predicate<T> { Predicate(lhs, .lte, rhs.json) }
@MainActor public func > <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V?>, rhs: V) -> Predicate<T> { Predicate(lhs, .gt, rhs.json) }
@MainActor public func >= <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V?>, rhs: V) -> Predicate<T> { Predicate(lhs, .gte, rhs.json) }
@MainActor public func < <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V?>, rhs: V) -> Predicate<T> { Predicate(lhs, .lt, rhs.json) }
@MainActor public func <= <T: Entity, V: FieldValue & Comparable>(lhs: KeyPath<T, V?>, rhs: V) -> Predicate<T> { Predicate(lhs, .lte, rhs.json) }

/// The model-independent part of a local query: plain data, comparable, used to intern live queries.
public struct QuerySpec: Sendable, Hashable {
  public var model: String
  public var clauses: [QueryClause] = []
  public var order: [Sort] = []
  public var limit: Int?
  public var archived: ArchivedFilter = .exclude

  public struct Sort: Sendable, Hashable {
    public let field: String
    public let order: SortOrder
  }

  public init(model: String) { self.model = model }

  func adding(_ clauses: [QueryClause]) -> QuerySpec {
    var spec = self
    spec.clauses.append(contentsOf: clauses)
    return spec
  }

  /// Sorted by `field` after the current sort fields (replacing an earlier sort by it).
  func sorted(by field: String, _ order: SortOrder) -> QuerySpec {
    var spec = self
    spec.order.removeAll { $0.field == field }
    spec.order.append(Sort(field: field, order: order))
    return spec
  }
}

/// A local query, built up and then read live: `Query<Issue>.where(\.teamId == id).sorted(by: \.updatedAt, .descending).limit(50)`
/// for `db.live(_:)` and `@Live`. Collections and live queries chain the same way (`db.issues.where(…)`).
@MainActor
public struct Query<T: Entity>: Hashable {
  public private(set) var spec = QuerySpec(model: T.modelName)

  public init() {}

  init(spec: QuerySpec) { self.spec = spec }

  public static var all: Query { Query() }

  public static func `where`(_ predicates: Predicate<T>...) -> Query { Query().adding(predicates) }

  public func `where`(_ predicates: Predicate<T>...) -> Query { adding(predicates) }

  func adding(_ predicates: [Predicate<T>]) -> Query { Query(spec: spec.adding(predicates.map(\.clause))) }

  public func sorted<V: FieldValue>(by keyPath: KeyPath<T, V>, _ order: SortOrder = .ascending) -> Query {
    guard let field = T.fieldNames[keyPath] else { preconditionFailure("\(keyPath) is not a stored field of \(T.modelName)") }
    return Query(spec: spec.sorted(by: field, order))
  }

  public func limit(_ count: Int?) -> Query {
    var query = self
    query.spec.limit = count
    return query
  }

  public func archived(_ filter: ArchivedFilter) -> Query {
    var query = self
    query.spec.archived = filter
    return query
  }

  public nonisolated static func == (left: Query, right: Query) -> Bool { left.spec == right.spec }
  public nonisolated func hash(into hasher: inout Hasher) { hasher.combine(spec) }
}

/// A spec resolved against the schema: field indexes, the source bucket, and what must be loaded on demand.
struct CompiledQuery {
  let spec: QuerySpec
  let conditionsMatch: ([JSONValue]) -> Bool
  let order: [(field: Int, kind: FieldKind, descending: Bool)]
  let archivedApplies: Bool
  /// An equality on an indexed field: the query reads that index bucket instead of the whole table. A load key
  /// is preferred, so that on a lazy model the read loads by it instead of loading the whole model.
  let source: (field: Int, key: JSONValue)?
  /// The `(field, key)` coverage a read needs (`field` nil: the whole model).
  let coverage: (field: String?, key: JSONValue)

  init(_ spec: QuerySpec, meta: ModelMeta) throws {
    self.spec = spec
    for clause in spec.clauses { try Where.validate(clause, in: meta) }
    order = try spec.order.map { sort in
      guard let index = meta.fieldIndex[sort.field] else { throw CoreError(.validation, "Unknown field \"\(sort.field)\" on \(meta.name)") }
      let kind = meta.fields[index].kind
      guard Where.isOrderable(kind) else { throw CoreError(.validation, "\(meta.name) can't be sorted by \(sort.field)") }
      return (index, kind, sort.order == .descending)
    }
    archivedApplies = meta.archivable || !meta.cascadingParents.isEmpty
    let indexed = Set(meta.indexes.map { $0[0] })
    var bucket: QueryCondition?
    for case .condition(let condition) in spec.clauses
    where condition.op == .is && (condition.field == "id" || indexed.contains(condition.field)) && meta.field(condition.field)?.kind != .decimal {
      let better = bucket.map { !meta.loadKeys.contains($0.field) && meta.loadKeys.contains(condition.field) } ?? true
      if better { bucket = condition }
    }
    source = bucket.map { (meta.fieldIndex[$0.field]!, $0.value) }
    coverage = bucket.map { ($0.field, $0.value) } ?? (nil, .null)
    conditionsMatch = Where.rowMatcher(spec.clauses, in: meta)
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
    return conditionsMatch(data)
  }

  /// Sort order; ties are broken by id so every row has a unique position.
  func less(_ left: [JSONValue], _ right: [JSONValue]) -> Bool {
    for (field, kind, descending) in order {
      let comparison = Where.compare(kind, left[field], right[field])
      if comparison != 0 { return descending ? comparison > 0 : comparison < 0 }
    }
    return Where.compare(.id, left[0], right[0]) < 0
  }
}
