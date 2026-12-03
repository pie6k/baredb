import Foundation

/// Wire protocol v2 (`spec/protocol.md`, `spec/protocol.schema.json`). Rows travel as arrays in schema
/// field order; operations are keyed by field name.
public let protocolVersion = 2

public typealias RowData = JSONObject
/// A row as stored and bootstrapped: `[...fields, revision, groups]`, followed by its `FieldGroups` when
/// the model has restricted fields.
public typealias WireRow = [JSONValue]
/// The restricted fields of a row the viewer reads, each with the groups through which it does. A restricted
/// field missing here is hidden: null on the wire, and nil (with `RowState.isHidden`) on the client.
public typealias FieldGroups = [String: [String]]

public struct ProtocolError: Error, CustomStringConvertible {
  public let description: String
  public init(_ description: String) { self.description = description }
}

private func string(_ json: JSONValue, _ key: String) throws -> String {
  guard let value = json[key]?.stringValue else { throw ProtocolError("Missing \"\(key)\" in \(json.serialized())") }
  return value
}

private func strings(_ json: JSONValue?) -> [String] { json?.arrayValue?.compactMap(\.stringValue) ?? [] }

private func stringList(_ values: [String]) -> JSONValue { .array(values.map(JSONValue.string)) }

public func fieldGroups(_ json: JSONValue?) -> FieldGroups? {
  guard let object = json?.objectValue else { return nil }
  var out = FieldGroups()
  for (field, groups) in object { out[field] = strings(groups) }
  return out
}

/// Field groups as JSON, keys sorted.
public func fieldGroupsJSON(_ groups: FieldGroups) -> JSONValue {
  .object(JSONObject(groups.keys.sorted().map { ($0, stringList(groups[$0]!)) }))
}

public struct RestoreRow: Sendable, Hashable {
  public let model: String
  public let data: RowData
  public init(model: String, data: RowData) {
    self.model = model
    self.data = data
  }
}

public enum WriteOperation: Sendable, Hashable {
  case create(model: String, id: String, data: RowData)
  case update(model: String, id: String, data: RowData)
  case delete(model: String, id: String)
  case archive(model: String, id: String, archivedAt: Double, archivedBy: String?)
  case unarchive(model: String, id: String)
  /// Re-creates hard-deleted rows (undo of a delete) with their original ids.
  case restore(rows: [RestoreRow])

  public var model: String? {
    switch self {
    case .create(let model, _, _), .update(let model, _, _), .delete(let model, _), .archive(let model, _, _, _), .unarchive(let model, _): model
    case .restore: nil
    }
  }

  public var id: String? {
    switch self {
    case .create(_, let id, _), .update(_, let id, _), .delete(_, let id), .archive(_, let id, _, _), .unarchive(_, let id): id
    case .restore: nil
    }
  }

  public var isDelete: Bool { if case .delete = self { true } else { false } }

  public init(json: JSONValue) throws {
    switch json["type"]?.stringValue {
    case "create": self = .create(model: try string(json, "model"), id: try string(json, "id"), data: json["data"]?.objectValue ?? [:])
    case "update": self = .update(model: try string(json, "model"), id: try string(json, "id"), data: json["data"]?.objectValue ?? [:])
    case "delete": self = .delete(model: try string(json, "model"), id: try string(json, "id"))
    case "archive":
      self = .archive(
        model: try string(json, "model"), id: try string(json, "id"), archivedAt: json["archivedAt"]?.doubleValue ?? 0, archivedBy: json["archivedBy"]?.stringValue)
    case "unarchive": self = .unarchive(model: try string(json, "model"), id: try string(json, "id"))
    case "restore":
      self = .restore(rows: try (json["rows"]?.arrayValue ?? []).map { RestoreRow(model: try string($0, "model"), data: $0["data"]?.objectValue ?? [:]) })
    default: throw ProtocolError("Unknown operation \(json.serialized())")
    }
  }

  public var json: JSONValue {
    switch self {
    case .create(let model, let id, let data): ["type": "create", "model": .string(model), "id": .string(id), "data": .object(data)]
    case .update(let model, let id, let data): ["type": "update", "model": .string(model), "id": .string(id), "data": .object(data)]
    case .delete(let model, let id): ["type": "delete", "model": .string(model), "id": .string(id)]
    case .archive(let model, let id, let archivedAt, let archivedBy):
      [
        "type": "archive", "model": .string(model), "id": .string(id), "archivedAt": .number(archivedAt),
        "archivedBy": archivedBy.map(JSONValue.string) ?? .null,
      ]
    case .unarchive(let model, let id): ["type": "unarchive", "model": .string(model), "id": .string(id)]
    case .restore(let rows): ["type": "restore", "rows": .array(rows.map { ["model": .string($0.model), "data": .object($0.data)] })]
    }
  }
}

public struct WireTransaction: Sendable, Hashable {
  /// The client that created it (another session's id for transactions restored from storage).
  public let clientId: String
  public let clientTransactionId: String
  public let operations: [WriteOperation]
  /// The sync id the client had when it first sent the transaction (nil until then). The server applied it, if ever,
  /// at that position or later, so once it no longer keeps the transaction's id it can tell a resend it may have
  /// applied (refused as `Stale`) from one it never saw.
  public let base: String?

  public init(clientId: String, clientTransactionId: String, operations: [WriteOperation], base: String? = nil) {
    self.clientId = clientId
    self.clientTransactionId = clientTransactionId
    self.operations = operations
    self.base = base
  }

  public init(json: JSONValue) throws {
    clientId = try string(json, "clientId")
    clientTransactionId = try string(json, "clientTransactionId")
    operations = try (json["operations"]?.arrayValue ?? []).map(WriteOperation.init(json:))
    base = json["base"]?.stringValue
  }

  public var json: JSONValue {
    var object: JSONObject = ["clientId": .string(clientId), "clientTransactionId": .string(clientTransactionId), "operations": .array(operations.map(\.json))]
    if let base { object["base"] = .string(base) }
    return .object(object)
  }
}

public enum SyncAction: Sendable, Hashable {
  /// Full row (schema field order), its revision and the groups through which the viewer sees it.
  /// `fieldGroups` comes with every row of a model with restricted fields.
  case upsert(model: String, id: String, revision: Int, row: [JSONValue], groups: [String]?, fieldGroups: FieldGroups?)
  /// `moved`: the row left the viewer's groups; otherwise it was deleted and its cascading children with it.
  case delete(model: String, id: String, revision: Int, moved: Bool)
  /// Re-fetch every visible row of the model and drop rows no longer present.
  case invalidate(model: String)
  /// Group membership change for the viewer.
  case groups(add: [String], remove: [String])

  public init(json: JSONValue) throws {
    switch json["type"]?.stringValue {
    case "upsert":
      self = .upsert(
        model: try string(json, "model"), id: try string(json, "id"), revision: json["revision"]?.intValue ?? 0, row: json["row"]?.arrayValue ?? [],
        groups: json["groups"]?.arrayValue.map { $0.compactMap(\.stringValue) }, fieldGroups: fieldGroups(json["fieldGroups"]))
    case "delete":
      self = .delete(
        model: try string(json, "model"), id: try string(json, "id"), revision: json["revision"]?.intValue ?? 0, moved: json["moved"]?.boolValue ?? false)
    case "invalidate": self = .invalidate(model: try string(json, "model"))
    case "groups": self = .groups(add: strings(json["add"]), remove: strings(json["remove"]))
    default: throw ProtocolError("Unknown action \(json.serialized())")
    }
  }

  public var json: JSONValue {
    switch self {
    case .upsert(let model, let id, let revision, let row, let groups, let fieldGroups):
      var object: JSONObject = ["type": "upsert", "model": .string(model), "id": .string(id), "revision": .number(Double(revision)), "row": .array(row)]
      if let groups { object["groups"] = stringList(groups) }
      if let fieldGroups { object["fieldGroups"] = fieldGroupsJSON(fieldGroups) }
      return .object(object)
    case .delete(let model, let id, let revision, let moved):
      var object: JSONObject = ["type": "delete", "model": .string(model), "id": .string(id), "revision": .number(Double(revision))]
      if moved { object["moved"] = true }
      return .object(object)
    case .invalidate(let model): return ["type": "invalidate", "model": .string(model)]
    case .groups(let add, let remove): return ["type": "groups", "add": stringList(add), "remove": stringList(remove)]
    }
  }
}

public struct TransactionRejection: Sendable, Hashable, Error {
  public let clientTransactionId: String
  /// `Forbidden`, `AccessLost`, `Conflict`, `Validation`, `SchemaOutdated`, `NotFound`, `ReadOnly` or `Stale`.
  public let code: String
  public let message: String

  public init(clientTransactionId: String, code: String, message: String) {
    self.clientTransactionId = clientTransactionId
    self.code = code
    self.message = message
  }

  public init(json: JSONValue) throws {
    clientTransactionId = try string(json, "clientTransactionId")
    code = json["code"]?.stringValue ?? "Validation"
    message = json["message"]?.stringValue ?? ""
  }

  public var json: JSONValue { ["clientTransactionId": .string(clientTransactionId), "code": .string(code), "message": .string(message)] }
}

/// A unit of loading: every row of `model` with `field == key` the viewer may read, or every row of the model
/// when `field` is nil (`key` is then null). `field` is one of the model's load keys.
public struct LoadKey: Sendable, Hashable {
  public let model: String
  public let field: String?
  public let key: JSONValue

  public init(model: String, field: String?, key: JSONValue) {
    self.model = model
    self.field = field
    self.key = field == nil ? .null : key
  }

  /// The whole model.
  public static func model(_ model: String) -> LoadKey { LoadKey(model: model, field: nil, key: .null) }

  public init(json: JSONValue) throws {
    self.init(model: try string(json, "model"), field: json["field"]?.stringValue, key: json["key"] ?? .null)
  }

  public var json: JSONValue { ["model": .string(model), "field": field.map(JSONValue.string) ?? .null, "key": key] }

  /// The key coverage is recorded under (`spec/replica.md` §7).
  public var coverageKey: String {
    guard let field else { return "\(model):*" }
    return "\(model).\(field)=\(key.jsString)"
  }
}

private func loadKeys(_ json: JSONValue?) throws -> [LoadKey] { try (json?.arrayValue ?? []).map(LoadKey.init(json:)) }

/// Answer to `…/partial`: the loaded rows (with their eager-relation cascade) and every load key they complete.
public struct LoadResult: Sendable, Hashable {
  public var actions: [SyncAction]
  public var covered: [LoadKey]

  public init(actions: [SyncAction], covered: [LoadKey]) {
    self.actions = actions
    self.covered = covered
  }

  public init(json: JSONValue) throws {
    actions = try (json["actions"]?.arrayValue ?? []).map(SyncAction.init(json:))
    covered = try loadKeys(json["covered"])
  }
}

public struct SyncPacket: Sendable, Hashable {
  public var syncId: String?
  public var actions: [SyncAction]
  /// Load keys the packet delivers completely (the eager-relation cascade under the rows of newly granted
  /// groups); marked covered after the packet's leading `groups` actions, before its other actions.
  public var covered: [LoadKey]
  public var confirmed: [String]
  public var rejected: [TransactionRejection]

  public init(syncId: String?, actions: [SyncAction] = [], covered: [LoadKey] = [], confirmed: [String] = [], rejected: [TransactionRejection] = []) {
    self.syncId = syncId
    self.actions = actions
    self.covered = covered
    self.confirmed = confirmed
    self.rejected = rejected
  }

  public init(json: JSONValue) throws {
    syncId = json["syncId"]?.stringValue
    actions = try (json["actions"]?.arrayValue ?? []).map(SyncAction.init(json:))
    covered = try loadKeys(json["covered"])
    confirmed = strings(json["confirmed"])
    rejected = try (json["rejected"]?.arrayValue ?? []).map(TransactionRejection.init(json:))
  }
}

/// How much a client downloads up front, and the most a session lets its client download (the server's
/// `session()` decides): `.lazy`, nothing (rows arrive by id, unique field, relation or server query); `.schema`,
/// the schema's eager models (and any model whole when read); `.all`, every model the session can read.
public enum LoadMode: String, Sendable, Hashable, CaseIterable {
  case lazy, schema, all

  /// Whether a session allowing `self` lets a client load as `requested`.
  public func allows(_ requested: LoadMode) -> Bool {
    Self.allCases.firstIndex(of: requested)! <= Self.allCases.firstIndex(of: self)!
  }
}

/// What a session may not do (`NotAllowed`): download more than its load mode, or force sync rows.
public enum SessionPermission: String, Sendable, Hashable {
  case load, forceSync
}

/// Resume point sent by `POST …/pull` and the WebSocket `hello`.
public struct Hello: Sendable, Hashable {
  public var clientId: String
  /// Last applied sync id; nil for a client that needs a bootstrap.
  public var since: String?
  public var knownGroups: [String]
  /// Other client ids whose transactions this connection carries (transactions restored from another session).
  public var clientIds: [String]
  /// The client's load mode: which rows newly granted groups bring, and what the session must allow.
  public var load: LoadMode

  public init(clientId: String, since: String?, knownGroups: [String], clientIds: [String] = [], load: LoadMode = .schema) {
    self.clientId = clientId
    self.since = since
    self.knownGroups = knownGroups
    self.clientIds = clientIds
    self.load = load
  }

  public var json: JSONObject {
    var object: JSONObject = [
      "protocol": .number(Double(protocolVersion)), "clientId": .string(clientId), "since": since.map(JSONValue.string) ?? .null,
      "knownGroups": stringList(knownGroups),
    ]
    if !clientIds.isEmpty { object["clientIds"] = stringList(clientIds) }
    if load != .schema { object["load"] = .string(load.rawValue) }
    return object
  }
}

public struct PullRequest: Sendable, Hashable {
  public var hello: Hello
  /// Pushed before pulling, in one round trip.
  public var transactions: [WireTransaction]
  /// Transaction ids the client awaits; the server confirms those already applied.
  public var pending: [String]

  public init(hello: Hello, transactions: [WireTransaction] = [], pending: [String] = []) {
    self.hello = hello
    self.transactions = transactions
    self.pending = pending
  }

  public var json: JSONValue {
    var object = hello.json
    if !transactions.isEmpty { object["transactions"] = .array(transactions.map(\.json)) }
    if !pending.isEmpty { object["pending"] = stringList(pending) }
    return .object(object)
  }
}

public struct PushResult: Sendable, Hashable {
  public let clientTransactionId: String
  public let ok: Bool
  public let duplicate: Bool
  public let rejection: TransactionRejection?

  public init(json: JSONValue) throws {
    clientTransactionId = try string(json, "clientTransactionId")
    ok = json["ok"]?.boolValue ?? false
    duplicate = json["duplicate"]?.boolValue ?? false
    rejection = try json["rejection"].flatMap { $0.isNull ? nil : try TransactionRejection(json: $0) }
  }
}

/// The viewer the server verified for this session: a row of the viewer model.
public struct SessionViewer: Sendable, Hashable {
  public let model: String
  public let id: String

  public init(model: String, id: String) {
    self.model = model
    self.id = id
  }

  /// `null` (anonymous sessions) decodes as nil.
  static func from(_ json: JSONValue?) -> SessionViewer? {
    guard let json, let model = json["model"]?.stringValue, let id = json["id"]?.stringValue else { return nil }
    return SessionViewer(model: model, id: id)
  }

  public var json: JSONValue { ["model": .string(model), "id": .string(id)] }
}

/// The session the server verified (`meta`, the WebSocket `hello` and `session`).
public struct SessionState: Sendable, Hashable {
  /// Nil for anonymous sessions.
  public var viewer: SessionViewer?
  /// Names of the claims granted to the session, sorted.
  public var claims: [String]
  /// The server refuses the session's writes (`ReadOnly`); anonymous sessions are always read-only.
  public var readOnly: Bool

  public init(viewer: SessionViewer?, claims: [String] = [], readOnly: Bool = false) {
    self.viewer = viewer
    self.claims = claims
    self.readOnly = readOnly
  }

  public init(json: JSONValue) {
    viewer = SessionViewer.from(json["viewer"])
    claims = strings(json["claims"])
    readOnly = json["readOnly"]?.boolValue ?? false
  }

  public var json: JSONValue { ["viewer": viewer?.json ?? .null, "claims": stringList(claims), "readOnly": .bool(readOnly)] }
}

// MARK: - Server queries

/// Operators of a `where` condition (`spec/replica.md` §9).
public enum WhereOperator: String, Sendable, Hashable, CaseIterable {
  case `is`, `in`, gt, gte, lt, lte, contains, startsWith, endsWith

  public var isRange: Bool { self == .gt || self == .gte || self == .lt || self == .lte }
  public var isText: Bool { self == .contains || self == .startsWith || self == .endsWith }
}

/// One condition of a `where`: `field op value`. `caseInsensitive` (`mode: "insensitive"`) goes with the text operators only.
public struct QueryCondition: Sendable, Hashable {
  public let field: String
  public let op: WhereOperator
  public let value: JSONValue
  public let caseInsensitive: Bool

  public init(field: String, op: WhereOperator, value: JSONValue, caseInsensitive: Bool = false) {
    self.field = field
    self.op = op
    self.value = value
    self.caseInsensitive = caseInsensitive
  }

  public var json: JSONValue {
    var object: JSONObject = ["field": .string(field), "op": .string(op.rawValue), "value": value]
    if caseInsensitive { object["mode"] = "insensitive" }
    return .object(object)
  }
}

/// One clause of a `where`: a condition, or alternatives (lists of conditions, at least one of which holds entirely).
/// A `where` holds when every clause does.
public enum QueryClause: Sendable, Hashable {
  case condition(QueryCondition)
  case or([[QueryCondition]])

  /// Every condition of the clause, those inside alternatives included.
  public var conditions: [QueryCondition] {
    switch self {
    case .condition(let condition): [condition]
    case .or(let alternatives): alternatives.flatMap { $0 }
    }
  }

  public var json: JSONValue {
    switch self {
    case .condition(let condition): condition.json
    case .or(let alternatives): ["or": .array(alternatives.map { .array($0.map(\.json)) })]
    }
  }
}

/// A query's order: one field, then the id.
public struct QueryOrder: Sendable, Hashable {
  public let field: String
  public let descending: Bool

  public init(field: String, descending: Bool = false) {
    self.field = field
    self.descending = descending
  }

  public var json: JSONValue { [.string(field), .string(descending ? "desc" : "asc")] }
}

/// A position in a query's order: the order field's value (the id without an order) and the id of a page's last row.
public struct QueryCursor: Sendable, Hashable {
  public let value: JSONValue
  public let id: String

  public init(value: JSONValue, id: String) {
    self.value = value
    self.id = id
  }

  public init(json: JSONValue) throws {
    value = json["value"] ?? .null
    id = try string(json, "id")
  }

  public var json: JSONValue { ["value": value, "id": .string(id)] }
}

/// Body of `POST …/query`: one page of the rows of `model` matching every clause, in order.
public struct QueryRequest: Sendable, Hashable {
  public var model: String
  public var clauses: [QueryClause]
  /// Ties, and queries without an order, are ordered by id.
  public var order: QueryOrder?
  public var limit: Int
  /// The page after this position (the previous page's `cursor`), or nil for the first page.
  public var after: QueryCursor?

  public init(model: String, clauses: [QueryClause], order: QueryOrder?, limit: Int, after: QueryCursor? = nil) {
    self.model = model
    self.clauses = clauses
    self.order = order
    self.limit = limit
    self.after = after
  }

  public var json: JSONValue {
    [
      "model": .string(model), "where": .array(clauses.map(\.json)), "orderBy": order?.json ?? .null, "limit": .number(Double(limit)),
      "after": after?.json ?? .null,
    ]
  }
}

/// Answer to `POST …/query`: the page's rows (with their eager-relation cascade), their ids in order, and the
/// next page's cursor (nil on the last page).
public struct QueryResult: Sendable, Hashable {
  public var load: LoadResult
  public var ids: [String]
  public var cursor: QueryCursor?

  public init(load: LoadResult, ids: [String], cursor: QueryCursor?) {
    self.load = load
    self.ids = ids
    self.cursor = cursor
  }

  public init(json: JSONValue) throws {
    load = try LoadResult(json: json)
    ids = strings(json["ids"])
    cursor = try json["cursor"].flatMap { $0.isNull ? nil : try QueryCursor(json: $0) }
  }
}

// MARK: - Force sync

/// At most this many ids per `POST …/force-sync`.
public let forceSyncMaxIds = 100

/// Body of `POST …/force-sync`: rows of one model for the server to check against its database.
public struct ForceSyncRequest: Sendable, Hashable {
  public var model: String
  public var ids: [String]

  public init(model: String, ids: [String]) {
    self.model = model
    self.ids = ids
  }

  public var json: JSONValue { ["model": .string(model), "ids": stringList(ids)] }
}

/// A row the server found out of date and repaired.
public struct RowReference: Sendable, Hashable {
  public let model: String
  public let id: String

  public init(model: String, id: String) {
    self.model = model
    self.id = id
  }
}

/// Answer to `POST …/force-sync`: the requested rows (and their eager-relation cascade) as the viewer reads them
/// after the repair, the rows among them that were out of date, and the requested ids it doesn't hold (missing and
/// hidden alike).
public struct ForceSyncResult: Sendable, Hashable {
  public var load: LoadResult
  public var repaired: [RowReference]
  public var missing: [String]

  public init(load: LoadResult, repaired: [RowReference], missing: [String]) {
    self.load = load
    self.repaired = repaired
    self.missing = missing
  }

  public init(json: JSONValue) throws {
    load = try LoadResult(json: json)
    repaired = try (json["repaired"]?.arrayValue ?? []).map { RowReference(model: try string($0, "model"), id: try string($0, "id")) }
    missing = strings(json["missing"])
  }
}

// MARK: - Streams and WebSocket messages

/// NDJSON lines of `GET …/bootstrap` and `POST …/pull`.
public enum StreamMessage: Sendable, Hashable {
  case meta(protocol: Int, syncId: String, groups: [String], schemaHash: String, session: SessionState)
  case rows(model: String, rows: [WireRow])
  case done(model: String)
  /// Load keys the bootstrap's eager-relation cascade delivered completely.
  case covered([LoadKey])
  /// A pull's actions; the first line carries the `covered` of the granted groups' cascade.
  case actions([SyncAction], covered: [LoadKey])
  case end(syncId: String?, confirmed: [String], rejected: [TransactionRejection])
  /// The server can't catch the client up from its `since`: start over with a bootstrap.
  case reset(reason: String)
  /// `permission` names what a `NotAllowed` error refused.
  case error(code: String, message: String, permission: SessionPermission?)

  public init(json: JSONValue) throws {
    switch json["t"]?.stringValue {
    case "meta":
      self = .meta(
        protocol: json["protocol"]?.intValue ?? 0, syncId: json["syncId"]?.stringValue ?? "0", groups: strings(json["groups"]),
        schemaHash: json["schemaHash"]?.stringValue ?? "", session: SessionState(json: json))
    case "rows": self = .rows(model: try string(json, "model"), rows: (json["rows"]?.arrayValue ?? []).map { $0.arrayValue ?? [] })
    case "done": self = .done(model: try string(json, "model"))
    case "covered": self = .covered(try loadKeys(json["covered"]))
    case "actions": self = .actions(try (json["actions"]?.arrayValue ?? []).map(SyncAction.init(json:)), covered: try loadKeys(json["covered"]))
    case "end":
      self = .end(
        syncId: json["syncId"]?.stringValue, confirmed: strings(json["confirmed"]),
        rejected: try (json["rejected"]?.arrayValue ?? []).map(TransactionRejection.init(json:)))
    case "reset": self = .reset(reason: json["reason"]?.stringValue ?? "")
    case "error": self = .error(code: json["code"]?.stringValue ?? "Error", message: json["message"]?.stringValue ?? "", permission: errorPermission(json))
    default: throw ProtocolError("Unknown stream message \(json.serialized())")
    }
  }
}

/// WebSocket messages from the server.
public enum ServerMessage: Sendable, Hashable {
  /// First message on a connection: the session the server verified it as.
  case hello(SessionState)
  /// The session changed on a periodic check or a token renewal (claims, read-only).
  case session(SessionState)
  case packet(SyncPacket)
  /// Answers the client's `sync` barrier: every packet it needed came before this message.
  case synced(id: String)
  /// Instead of the catch-up: the server can't resume from the hello's `since` and closes the socket.
  case reset(reason: String)
  /// `permission` names what a `NotAllowed` error refused (the server then closes the socket with 4403).
  case error(code: String, message: String, permission: SessionPermission?)

  public init(json: JSONValue) throws {
    switch json["t"]?.stringValue {
    case "hello": self = .hello(SessionState(json: json))
    case "session": self = .session(SessionState(json: json))
    case "packet": self = .packet(try SyncPacket(json: json["packet"] ?? [:]))
    case "synced": self = .synced(id: try string(json, "id"))
    case "reset": self = .reset(reason: json["reason"]?.stringValue ?? "")
    case "error": self = .error(code: json["code"]?.stringValue ?? "Error", message: json["message"]?.stringValue ?? "", permission: errorPermission(json))
    default: throw ProtocolError("Unknown server message \(json.serialized())")
    }
  }
}

private func errorPermission(_ json: JSONValue) -> SessionPermission? { json["permission"]?.stringValue.flatMap(SessionPermission.init(rawValue:)) }

/// WebSocket messages to the server.
public enum ClientMessage: Sendable, Hashable {
  case hello(Hello)
  case transactions([WireTransaction])
  /// A renewed sync token, sent before the one the socket opened with expires.
  case token(String)
  /// A barrier: the server answers `synced` with the same id once everything committed before it is delivered.
  case sync(id: String)

  public var json: JSONValue {
    switch self {
    case .hello(let hello):
      var object: JSONObject = ["t": "hello"]
      for (key, value) in hello.json { object[key] = value }
      return .object(object)
    case .transactions(let transactions): return ["t": "transactions", "transactions": .array(transactions.map(\.json))]
    case .token(let token): return ["t": "token", "token": .string(token)]
    case .sync(let id): return ["t": "sync", "id": .string(id)]
    }
  }
}
