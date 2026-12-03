import Foundation

/// Predicates of `where` (`spec/replica.md` §9): one evaluator for local reads and the local half of server
/// queries, matching the server's SQL.
public enum Where {
  /// The operators a field of this kind supports: none for JSON, equality for booleans, ranges for numbers,
  /// timestamps and decimals, everything for text.
  public static func operators(for kind: FieldKind) -> [WhereOperator] {
    switch kind {
    case .json: []
    case .boolean: [.is, .in]
    case .number, .timestamp, .decimal: [.is, .in, .gt, .gte, .lt, .lte]
    case .id, .string, .uuid, .enum: WhereOperator.allCases
    }
  }

  /// Every kind but JSON can order a query.
  public static func isOrderable(_ kind: FieldKind) -> Bool { kind != .json }

  /// Throws `Validation` unless the condition names a field of the model, an operator its kind supports, and a fitting value.
  public static func validate(_ condition: QueryCondition, in meta: ModelMeta) throws {
    guard let field = meta.field(condition.field) else { throw CoreError(.validation, "Unknown field \"\(condition.field)\" on \(meta.name)") }
    let name = "\(meta.name).\(field.name)"
    guard operators(for: field.kind).contains(condition.op) else {
      throw CoreError(.validation, "\(name) (\(field.kind.rawValue)) doesn't support \"\(condition.op.rawValue)\"")
    }
    if condition.caseInsensitive, !condition.op.isText {
      throw CoreError(.validation, "mode: \"insensitive\" goes with contains, startsWith and endsWith (on \(name))")
    }
    switch condition.op {
    case .in:
      guard let list = condition.value.arrayValue else { throw CoreError(.validation, "\"in\" on \(name) takes a list of values") }
      for item in list { try assertValue(item, of: field, in: meta, nullable: true) }
    case .contains, .startsWith, .endsWith:
      guard condition.value.stringValue != nil else { throw CoreError(.validation, "\"\(condition.op.rawValue)\" on \(name) takes a string") }
    default:
      try assertValue(condition.value, of: field, in: meta, nullable: condition.op == .is)
    }
  }

  /// Throws `Validation` unless `value` is a value of the field (or null, when `nullable`).
  public static func assertValue(_ value: JSONValue, of field: FieldMeta, in meta: ModelMeta, nullable: Bool) throws {
    if value.isNull, nullable { return }
    let fits: Bool =
      switch field.kind {
      case .number, .timestamp: value.doubleValue?.isFinite ?? false
      case .boolean: value.boolValue != nil
      case .decimal: value.stringValue.flatMap(Double.init)?.isFinite ?? false
      default: value.stringValue != nil
      }
    if !fits { throw CoreError(.validation, "\(value.serialized()) is not a value of \(meta.name).\(field.name) (\(field.kind.rawValue))") }
  }

  /// Orders values of a field: null first, decimals by number, text by UTF-16 code units, numbers and booleans as such.
  public static func compare(_ kind: FieldKind?, _ left: JSONValue, _ right: JSONValue) -> Int {
    if left == right { return 0 }
    if left.isNull { return -1 }
    if right.isNull { return 1 }
    if kind == .decimal, let leftNumber = left.stringValue.flatMap(Double.init), let rightNumber = right.stringValue.flatMap(Double.init), leftNumber != rightNumber {
      return leftNumber < rightNumber ? -1 : 1
    }
    switch (left, right) {
    case (.bool(let leftBool), .bool(let rightBool)): return leftBool == rightBool ? 0 : (leftBool ? 1 : -1)
    case (.number(let leftNumber), .number(let rightNumber)): return leftNumber == rightNumber ? 0 : (leftNumber < rightNumber ? -1 : 1)
    case (.string(let leftText), .string(let rightText)): return leftText == rightText ? 0 : (leftText.jsLess(rightText) ? -1 : 1)
    default:
      let (leftText, rightText) = (left.serialized(sortedKeys: true), right.serialized(sortedKeys: true))
      return leftText == rightText ? 0 : (leftText.jsLess(rightText) ? -1 : 1)
    }
  }

  private static func sameValue(_ kind: FieldKind, _ left: JSONValue, _ right: JSONValue) -> Bool {
    if kind == .decimal, let leftNumber = left.stringValue.flatMap(Double.init), let rightNumber = right.stringValue.flatMap(Double.init) {
      return leftNumber == rightNumber
    }
    return left == right
  }

  /// The condition as a test of a field value. Null values only pass `is: null` and `in` lists holding null.
  public static func matcher(_ condition: QueryCondition, kind: FieldKind) -> (JSONValue) -> Bool {
    let expected = condition.value
    switch condition.op {
    case .is:
      if expected.isNull { return { $0.isNull } }
      return { sameValue(kind, $0, expected) }
    case .in:
      let list = expected.arrayValue ?? []
      let withNull = list.contains(.null)
      if kind == .decimal {
        let numbers = Set(list.compactMap { $0.stringValue.flatMap(Double.init) })
        return { value in value.isNull ? withNull : value.stringValue.flatMap(Double.init).map(numbers.contains) ?? false }
      }
      let values = Set(list)
      return { value in value.isNull ? withNull : values.contains(value) }
    case .gt, .gte, .lt, .lte:
      let op = condition.op
      return { value in
        if value.isNull { return false }
        let order = compare(kind, value, expected)
        switch op {
        case .gt: return order > 0
        case .gte: return order >= 0
        case .lt: return order < 0
        default: return order <= 0
        }
      }
    case .contains, .startsWith, .endsWith:
      let insensitive = condition.caseInsensitive
      let needle = insensitive ? (expected.stringValue ?? "").lowercased() : (expected.stringValue ?? "")
      let op = condition.op
      return { value in
        guard let text = value.stringValue.map({ insensitive ? $0.lowercased() : $0 }) else { return false }
        switch op {
        case .contains: return needle.isEmpty || text.contains(needle)
        case .startsWith: return text.hasPrefix(needle)
        default: return text.hasSuffix(needle)
        }
      }
    }
  }

  /// Throws `Validation` unless every condition of the clause (alternatives included) is valid.
  public static func validate(_ clause: QueryClause, in meta: ModelMeta) throws {
    for condition in clause.conditions { try validate(condition, in: meta) }
  }

  /// All clauses as one test of a row (field values in schema order): every condition, and one alternative of each `or`.
  public static func rowMatcher(_ clauses: [QueryClause], in meta: ModelMeta) -> ([JSONValue]) -> Bool {
    func test(_ condition: QueryCondition) -> ([JSONValue]) -> Bool {
      let index = meta.fieldIndex[condition.field]!
      let test = matcher(condition, kind: meta.fields[index].kind)
      return { test($0[index]) }
    }
    let tests = clauses.map { clause -> ([JSONValue]) -> Bool in
      switch clause {
      case .condition(let condition): return test(condition)
      case .or(let alternatives):
        let lists = alternatives.map { $0.map(test) }
        return { data in lists.contains { list in list.allSatisfy { $0(data) } } }
      }
    }
    return { data in tests.allSatisfy { $0(data) } }
  }
}
