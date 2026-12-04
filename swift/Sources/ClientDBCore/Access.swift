import Foundation

/// The access plan (`docs/sync-architecture.md` §5.1): every read rule and restricted-field rule compiled into terms
/// (alternatives) of atoms. The client evaluates it over the rows it holds with the viewer's tokens; the server
/// computes the tokens. Token strings are `kind|value` (`user|<id>`, `team.member|<id>`, `claim:<name>|*`, `public|*`,
/// `authenticated|*`).
public struct AccessPlan: Sendable, Hashable {
  public let hash: String
  public let models: [String: ModelAccess]
  /// Model names in the plan's order (evaluation visits them in it).
  public let modelOrder: [String]
  /// The plan as received, kept for persistence.
  public let json: JSONValue

  public init(json: JSONValue) throws {
    guard let hash = json["hash"]?.stringValue, let models = json["models"]?.objectValue else { throw ProtocolError("Bad access plan \(json.serialized())") }
    self.hash = hash
    var out: [String: ModelAccess] = [:]
    for (model, access) in models { out[model] = try ModelAccess(json: access) }
    self.models = out
    modelOrder = models.keys
    self.json = json
  }

  public static func == (left: AccessPlan, right: AccessPlan) -> Bool { left.hash == right.hash }
  public func hash(into hasher: inout Hasher) { hasher.combine(hash) }
}

public struct ModelAccess: Sendable {
  public let read: [Term]
  /// Restricted fields: readable when the row is and one of the field's terms holds.
  public let fields: [String: [Term]]
  let fieldOrder: [String]

  init(json: JSONValue) throws {
    read = try (json["read"]?.arrayValue ?? []).map(Term.init(json:))
    var fields: [String: [Term]] = [:]
    let object = json["fields"]?.objectValue ?? [:]
    for (field, terms) in object { fields[field] = try (terms.arrayValue ?? []).map(Term.init(json:)) }
    self.fields = fields
    fieldOrder = object.keys
  }
}

public struct Term: Sendable {
  public let atoms: [Atom]

  init(json: JSONValue) throws {
    atoms = try (json["atoms"]?.arrayValue ?? []).map(Atom.init(json:))
  }
}

/// An atom naming a token the viewer must hold.
public enum TokenRef: Sendable {
  /// `kind|row[column]`; equality with the viewer's id is kind `user`.
  case token(kind: String, column: String)
  /// `kind|row.id`, granted viewer-side.
  case id(kind: String)
  /// `kind|row[column]`, granted viewer-side and anchored at the row's own foreign key.
  case fkToken(kind: String, column: String)
  /// `kind|*`.
  case global(kind: String)
  case claim(name: String)

  init?(json: JSONValue) {
    switch json["type"]?.stringValue {
    case "token": self = .token(kind: json["kind"]?.stringValue ?? "", column: json["column"]?.stringValue ?? "")
    case "id": self = .id(kind: json["kind"]?.stringValue ?? "")
    case "fkToken": self = .fkToken(kind: json["kind"]?.stringValue ?? "", column: json["column"]?.stringValue ?? "")
    case "global": self = .global(kind: json["kind"]?.stringValue ?? "")
    case "claim": self = .claim(name: json["name"]?.stringValue ?? "")
    default: return nil
    }
  }

  /// The token it names for a row, or nil (a null column names none).
  func token(_ row: AccessRow) -> String? {
    switch self {
    case .token(let kind, let column), .fkToken(let kind, let column):
      guard let value = row[column], !value.isNull else { return nil }
      return accessToken(kind, value)
    case .id(let kind): return accessToken(kind, row["id"] ?? .null)
    case .global(let kind): return "\(kind)|*"
    case .claim(let name): return "claim:\(name)|*"
    }
  }

  /// The kind a token it names starts with (`claim:<name>` for claims).
  var kind: String {
    switch self {
    case .token(let kind, _), .id(let kind), .fkToken(let kind, _), .global(let kind): kind
    case .claim(let name): "claim:\(name)"
    }
  }
}

public indirect enum Condition: Sendable {
  case equals(field: String, value: ConditionValue, negated: Bool)
  case member(field: String, values: [JSONValue], negated: Bool)
  case all([Condition])
  case any([Condition])

  init(json: JSONValue) throws {
    switch json["type"]?.stringValue {
    case "eq", "ne":
      let value = json["value"] ?? .null
      let compared: ConditionValue = value["viewerId"]?.boolValue == true ? .viewerId : .value(value)
      self = .equals(field: json["field"]?.stringValue ?? "", value: compared, negated: json["type"]?.stringValue == "ne")
    case "in", "nin": self = .member(field: json["field"]?.stringValue ?? "", values: json["values"]?.arrayValue ?? [], negated: json["type"]?.stringValue == "nin")
    case "and": self = .all(try (json["items"]?.arrayValue ?? []).map(Condition.init(json:)))
    case "or": self = .any(try (json["items"]?.arrayValue ?? []).map(Condition.init(json:)))
    default: throw ProtocolError("Bad condition \(json.serialized())")
    }
  }

  /// Fields the condition reads.
  func fields(into out: inout Set<String>) {
    switch self {
    case .equals(let field, _, _), .member(let field, _, _): out.insert(field)
    case .all(let items), .any(let items): for item in items { item.fields(into: &out) }
    }
  }

  /// Whether it holds for a row; a comparison with the viewer's id fails without a viewer.
  func holds(_ row: AccessRow, viewerId: String?) -> Bool {
    switch self {
    case .equals(let field, let value, let negated):
      let column = row[field] ?? .null
      switch value {
      case .viewerId:
        guard let viewerId else { return false }
        return (column == .string(viewerId)) != negated
      case .value(let expected): return (column == expected) != negated
      }
    case .member(let field, let values, let negated):
      let column = row[field] ?? .null
      return values.contains(column) != negated
    case .all(let items): return items.allSatisfy { $0.holds(row, viewerId: viewerId) }
    case .any(let items): return items.contains { $0.holds(row, viewerId: viewerId) }
    }
  }
}

public enum ConditionValue: Sendable {
  case value(JSONValue)
  case viewerId
}

public enum Atom: Sendable {
  case token(TokenRef)
  case `public`
  case authenticated
  /// Holds when the viewer lacks the token.
  case deny(TokenRef)
  /// A condition over the row's own columns.
  case local(Condition)
  /// `$.canRead(row.relation)`: the parent `model` row that `column` points at is visible.
  case edge(relation: String, column: String, model: String)
  /// A condition on the parent's columns; the term also has the edge.
  case parent(relation: String, column: String, model: String, condition: Condition)

  init(json: JSONValue) throws {
    switch json["type"]?.stringValue {
    case "public": self = .public
    case "authenticated": self = .authenticated
    case "deny":
      guard let token = TokenRef(json: json["token"] ?? .null) else { throw ProtocolError("Bad deny atom \(json.serialized())") }
      self = .deny(token)
    case "local": self = .local(try Condition(json: json["condition"] ?? .null))
    case "edge": self = .edge(relation: json["relation"]?.stringValue ?? "", column: json["column"]?.stringValue ?? "", model: json["model"]?.stringValue ?? "")
    case "parent":
      self = .parent(
        relation: json["relation"]?.stringValue ?? "", column: json["column"]?.stringValue ?? "", model: json["model"]?.stringValue ?? "",
        condition: try Condition(json: json["condition"] ?? .null))
    default:
      guard let token = TokenRef(json: json) else { throw ProtocolError("Bad atom \(json.serialized())") }
      self = .token(token)
    }
  }

  /// Fields of the row the atom reads (tokens, conditions, edge columns).
  func fields(into out: inout Set<String>) {
    switch self {
    case .token(.token(_, let column)), .token(.fkToken(_, let column)), .deny(.token(_, let column)), .deny(.fkToken(_, let column)): out.insert(column)
    case .local(let condition): condition.fields(into: &out)
    case .edge(_, let column, _), .parent(_, let column, _, _): out.insert(column)
    default: break
    }
  }
}

/// A row as the plan reads it: field name → value.
public typealias AccessRow = [String: JSONValue]

let publicToken = "public|*"
let authenticatedToken = "authenticated|*"

func accessToken(_ kind: String, _ value: JSONValue) -> String { "\(kind)|\(value.jsString)" }

/// What an evaluation reads: every row of a model, and one row by id.
struct AccessRowSource {
  let rows: (String) -> [AccessRow]
  let get: (String, String) -> AccessRow?
}

/// The rows and restricted fields a viewer reads.
struct AccessEvaluation {
  /// Visible row ids per model of the plan.
  var rows: [String: Set<String>]
  /// Per model, the restricted fields the viewer reads of each visible row (rows reading none are absent).
  var fields: [String: [String: Set<String>]]
  /// `model:id` of rows kept only through a parent that isn't in the source, in the order evaluation found them.
  var pending: OrderedSet<String>
}

private enum Outcome { case pass, pending, fail }

private func best(_ outcomes: [Outcome]) -> Outcome {
  if outcomes.contains(.pass) { return .pass }
  return outcomes.contains(.pending) ? .pending : .fail
}

private func rowId(_ row: AccessRow) -> String { (row["id"] ?? .null).jsString }

/// The rows and restricted fields a viewer reads in `source`, as the least fixpoint of the plan's terms. A parent absent
/// from the source passes (the row is then pending) unless `knownAbsent` (parent model and id, row model and id) says it
/// is gone for that row.
func evaluateRows(_ plan: AccessPlan, _ source: AccessRowSource, viewerId: String?, tokens: Set<String>, knownAbsent: (String, String, String, String) -> Bool) -> AccessEvaluation {
  let models = plan.modelOrder
  var rows: [String: Set<String>] = [:]
  for model in models { rows[model] = [] }
  var pending = OrderedSet<String>()

  func outcome(_ term: Term, _ rowModel: String, _ row: AccessRow, checkPending: Bool) -> Outcome {
    var uncertain = false
    for atom in term.atoms {
      switch atom {
      case .local(let condition):
        if !condition.holds(row, viewerId: viewerId) { return .fail }
      case .deny(let token):
        if let denied = token.token(row), tokens.contains(denied) { return .fail }
      case .edge(_, let column, let model), .parent(_, let column, let model, _):
        guard let parentId = row[column], !parentId.isNull else { return .fail }
        let id = parentId.jsString
        guard let parent = source.get(model, id) else {
          if knownAbsent(model, id, rowModel, rowId(row)) { return .fail }
          uncertain = true
          continue
        }
        if case .parent(_, _, _, let condition) = atom {
          if !condition.holds(parent, viewerId: viewerId) { return .fail }
        } else if rows[model]?.contains(rowId(parent)) != true {
          return .fail
        } else if checkPending && pending.contains("\(model):\(rowId(parent))") {
          uncertain = true
        }
      case .token(let token):
        guard let named = token.token(row), tokens.contains(named) else { return .fail }
      case .public:
        if !tokens.contains(publicToken) { return .fail }
      case .authenticated:
        if !tokens.contains(authenticatedToken) { return .fail }
      }
    }
    return uncertain ? .pending : .pass
  }

  var changed = true
  while changed {
    changed = false
    for model in models {
      for row in source.rows(model) {
        let id = rowId(row)
        let key = "\(model):\(id)"
        let visible = rows[model]!.contains(id)
        // A pending row becomes certain once a term passes, whatever order rows are visited in.
        if visible && !pending.contains(key) { continue }
        let result = best(plan.models[model]!.read.map { outcome($0, model, row, checkPending: true) })
        if result == .fail || (visible && result == .pending) { continue }
        rows[model]!.insert(id)
        if result == .pending { pending.insert(key) } else { pending.remove(key) }
        changed = true
      }
    }
  }
  var fields: [String: [String: Set<String>]] = [:]
  for model in models {
    fields[model] = [:]
    let restricted = plan.models[model]!.fieldOrder.map { ($0, plan.models[model]!.fields[$0]!) }
    if restricted.isEmpty { continue }
    for id in rows[model]! {
      guard let row = source.get(model, id) else { continue }
      for (field, terms) in restricted {
        let result = best(terms.map { outcome($0, model, row, checkPending: false) })
        if result != .fail { fields[model]![id, default: []].insert(field) }
        if result == .pending { pending.insert("\(model):\(id)") }
      }
    }
  }
  return AccessEvaluation(rows: rows, fields: fields, pending: pending)
}
