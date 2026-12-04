import Foundation

/// Wire protocol v3 (`spec/protocol.md`, `spec/protocol.schema.json`). Rows travel as arrays in schema
/// field order; operations are keyed by field name.
public let protocolVersion = 3

public typealias RowData = JSONObject
/// A row as stored and bootstrapped: `[...fields, stamp]`, followed by the names of its hidden restricted fields when
/// it has any. `stamp` is the log position of the action that carried the row, or the head a load read it at.
public typealias WireRow = [JSONValue]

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

/// A position's stamp: the sequence number of `"<sequence>-<nonce>"` (`"0"`: 0).
public func positionStamp(_ position: String?) -> Int {
  guard let position else { return 0 }
  let head = position.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? position
  return Int(head) ?? 0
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
  /// The row as the viewer reads it (schema field order) at `stamp`; `hidden` names the restricted fields it can't read.
  case upsert(model: String, id: String, stamp: Int, row: [JSONValue], hidden: [String]?)
  /// The row is gone for this viewer (deleted, or out of its reach) as of `stamp`.
  case delete(model: String, id: String, stamp: Int)
  /// The viewer's tokens changed.
  case tokens(add: [String], remove: [String])
  /// Rows of these models changed in bulk (or, `lazyOnly`, may have become readable or unreadable through a parent).
  case invalidate(models: [String], lazyOnly: Bool)
  /// The access plan changed to `hash`.
  case plan(hash: String)

  public init(json: JSONValue) throws {
    switch json["type"]?.stringValue {
    case "upsert":
      self = .upsert(
        model: try string(json, "model"), id: try string(json, "id"), stamp: json["stamp"]?.intValue ?? 0, row: json["row"]?.arrayValue ?? [],
        hidden: json["hidden"]?.arrayValue.map { $0.compactMap(\.stringValue) })
    case "delete": self = .delete(model: try string(json, "model"), id: try string(json, "id"), stamp: json["stamp"]?.intValue ?? 0)
    case "tokens": self = .tokens(add: strings(json["add"]), remove: strings(json["remove"]))
    case "invalidate": self = .invalidate(models: strings(json["models"]), lazyOnly: json["lazyOnly"]?.boolValue ?? false)
    case "plan": self = .plan(hash: try string(json, "hash"))
    default: throw ProtocolError("Unknown action \(json.serialized())")
    }
  }

  public var json: JSONValue {
    switch self {
    case .upsert(let model, let id, let stamp, let row, let hidden):
      var object: JSONObject = ["type": "upsert", "model": .string(model), "id": .string(id), "stamp": .number(Double(stamp)), "row": .array(row)]
      if let hidden { object["hidden"] = stringList(hidden) }
      return .object(object)
    case .delete(let model, let id, let stamp): return ["type": "delete", "model": .string(model), "id": .string(id), "stamp": .number(Double(stamp))]
    case .tokens(let add, let remove): return ["type": "tokens", "add": stringList(add), "remove": stringList(remove)]
    case .invalidate(let models, let lazyOnly):
      var object: JSONObject = ["type": "invalidate", "models": stringList(models)]
      if lazyOnly { object["lazyOnly"] = true }
      return .object(object)
    case .plan(let hash): return ["type": "plan", "hash": .string(hash)]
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

private func stringMap(_ json: JSONValue?) -> [String: String]? {
  guard let object = json?.objectValue else { return nil }
  var map: [String: String] = [:]
  for (key, value) in object { if let string = value.stringValue { map[key] = string } }
  return map
}

private func plan(_ json: JSONValue?) throws -> AccessPlan? {
  guard let json, !json.isNull else { return nil }
  return try AccessPlan(json: json)
}

/// Rows read at one position: `upsert` actions stamped with the head at the read, every load key they complete, the
/// viewer's tokens at the read and the access plan it was computed under.
public struct LoadResult: Sendable, Hashable {
  public var actions: [SyncAction]
  public var covered: [LoadKey]
  public var stamp: Int
  public var tokens: [String]
  public var planHash: String

  public init(actions: [SyncAction], covered: [LoadKey], stamp: Int, tokens: [String], planHash: String) {
    self.actions = actions
    self.covered = covered
    self.stamp = stamp
    self.tokens = tokens
    self.planHash = planHash
  }

  public init(json: JSONValue) throws {
    actions = try (json["actions"]?.arrayValue ?? []).map(SyncAction.init(json:))
    covered = try loadKeys(json["covered"])
    stamp = json["stamp"]?.intValue ?? 0
    tokens = strings(json["tokens"])
    planHash = json["planHash"]?.stringValue ?? ""
  }
}

public struct SyncPacket: Sendable, Hashable {
  /// The position the stream reached with this packet.
  public var syncId: String?
  public var actions: [SyncAction]
  public var confirmed: [String]
  public var rejected: [TransactionRejection]
  /// The access plan, when a `plan` action announced one the client doesn't have.
  public var plan: AccessPlan?

  public init(syncId: String?, actions: [SyncAction] = [], confirmed: [String] = [], rejected: [TransactionRejection] = [], plan: AccessPlan? = nil) {
    self.syncId = syncId
    self.actions = actions
    self.confirmed = confirmed
    self.rejected = rejected
    self.plan = plan
  }

  public init(json: JSONValue) throws {
    syncId = json["syncId"]?.stringValue
    actions = try (json["actions"]?.arrayValue ?? []).map(SyncAction.init(json:))
    confirmed = strings(json["confirmed"])
    rejected = try (json["rejected"]?.arrayValue ?? []).map(TransactionRejection.init(json:))
    plan = try ClientDBCore.plan(json["plan"])
  }
}

/// Changes of `addresses` the stream filtered out after `since` (a lazy answer read behind the stream).
public struct Replay: Sendable, Hashable {
  public let id: String
  public let addresses: [String]
  public let since: Int
  public let tokens: [String]

  public init(id: String, addresses: [String], since: Int, tokens: [String]) {
    self.id = id
    self.addresses = addresses
    self.since = since
    self.tokens = tokens
  }

  public init(json: JSONValue) throws {
    id = try string(json, "id")
    addresses = strings(json["addresses"])
    since = json["since"]?.intValue ?? 0
    tokens = strings(json["tokens"])
  }

  public var json: JSONValue { ["id": .string(id), "addresses": stringList(addresses), "since": .number(Double(since)), "tokens": stringList(tokens)] }
}

/// A replay's answer through the stream position `through`; `actions` nil: the log was pruned past `since`.
public struct ReplayResult: Sendable, Hashable {
  public let id: String
  public let through: Int
  public let actions: [SyncAction]?

  public init(id: String, through: Int, actions: [SyncAction]?) {
    self.id = id
    self.through = through
    self.actions = actions
  }

  public init(json: JSONValue) throws {
    id = try string(json, "id")
    through = json["through"]?.intValue ?? 0
    let list = json["actions"]
    actions = list == nil || list!.isNull ? nil : try (list!.arrayValue ?? []).map(SyncAction.init(json:))
  }
}

/// One part of a `POST …/revalidate`: the rows of a load key, rows by id, the rows of `models` a token grants, or
/// those below a row through foreign keys.
public enum RevalidateItem: Sendable, Hashable {
  case key(LoadKey)
  case ids(model: String, ids: [String])
  /// What the token grants beyond the tokens the client held before it (`heldBefore`; nil: everything it grants).
  case token(String, models: [String], heldBefore: [String]? = nil)
  case subtree(model: String, id: String, models: [String])

  public var json: JSONValue {
    switch self {
    case .key(let load): ["key": load.json]
    case .ids(let model, let ids): ["ids": ["model": .string(model), "ids": stringList(ids)]]
    case .token(let token, let models, let heldBefore):
      heldBefore.map { ["token": .string(token), "models": stringList(models), "heldBefore": stringList($0)] } ?? ["token": .string(token), "models": stringList(models)]
    case .subtree(let model, let id, let models): ["subtree": ["model": .string(model), "id": .string(id)], "models": stringList(models)]
    }
  }

  public init(json: JSONValue) throws {
    if let key = json["key"] { self = .key(try LoadKey(json: key)) }
    else if let ids = json["ids"] { self = .ids(model: try string(ids, "model"), ids: strings(ids["ids"])) }
    else if let token = json["token"]?.stringValue { self = .token(token, models: strings(json["models"]), heldBefore: json["heldBefore"] == nil ? nil : strings(json["heldBefore"])) }
    else if let subtree = json["subtree"] { self = .subtree(model: try string(subtree, "model"), id: try string(subtree, "id"), models: strings(json["models"])) }
    else { throw ProtocolError("Bad revalidate item \(json.serialized())") }
  }
}

/// Body of `POST …/revalidate`. `digests`, by item index, are the client's digests of the server-confirmed rows it
/// holds in that item: an item whose rows still hash the same is answered `same`.
public struct RevalidateRequest: Sendable, Hashable {
  public let items: [RevalidateItem]
  public let digests: [String: String]
  public let planHash: String?
  /// The asking client: a server with its socket open closes that socket when this request's session differs.
  public var clientId: String?

  public init(items: [RevalidateItem], digests: [String: String], planHash: String?, clientId: String? = nil) {
    self.items = items
    self.digests = digests
    self.planHash = planHash
    self.clientId = clientId
  }

  public var json: JSONValue {
    var object: JSONObject = ["items": .array(items.map(\.json)), "planHash": planHash.map(JSONValue.string) ?? .null]
    if let clientId { object["clientId"] = .string(clientId) }
    if !digests.isEmpty { object["digests"] = .object(JSONObject(digests.keys.sorted { $0.jsLess($1) }.map { ($0, .string(digests[$0]!)) })) }
    return .object(object)
  }
}

/// An item's answer: `same`, or its rows (and, for ids, the requested ids it doesn't return).
public enum RevalidateAnswer: Sendable, Hashable {
  case same
  case rows([SyncAction])

  public init(json: JSONValue) throws {
    if json["same"]?.boolValue == true { self = .same }
    else { self = .rows(try (json["actions"]?.arrayValue ?? []).map(SyncAction.init(json:))) }
  }
}

/// Answer to `POST …/revalidate`: every item read at `stamp`, with the viewer's tokens recomputed before reading.
public struct RevalidateResult: Sendable, Hashable {
  public let stamp: Int
  /// The position at `stamp`: where a client that revalidated everything resumes its stream.
  public let syncId: String
  public let tokens: [String]
  public let planHash: String
  public let plan: AccessPlan?
  public let items: [RevalidateAnswer]
  public let covered: [LoadKey]

  public init(stamp: Int, syncId: String, tokens: [String], planHash: String, plan: AccessPlan? = nil, items: [RevalidateAnswer], covered: [LoadKey] = []) {
    self.stamp = stamp
    self.syncId = syncId
    self.tokens = tokens
    self.planHash = planHash
    self.plan = plan
    self.items = items
    self.covered = covered
  }

  public init(json: JSONValue) throws {
    stamp = json["stamp"]?.intValue ?? 0
    syncId = json["syncId"]?.stringValue ?? "0"
    tokens = strings(json["tokens"])
    planHash = json["planHash"]?.stringValue ?? ""
    plan = try ClientDBCore.plan(json["plan"])
    items = try (json["items"]?.arrayValue ?? []).map(RevalidateAnswer.init(json:))
    covered = try loadKeys(json["covered"])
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
  /// The viewer's tokens as of `since`.
  public var knownTokens: [String]
  /// The access plan the client evaluates with.
  public var planHash: String?
  /// Other client ids whose transactions this connection carries (transactions restored from another session).
  public var clientIds: [String]
  /// The client's load mode: what the session must allow.
  public var load: LoadMode
  /// The addresses whose row changes the client wants (lazy models); nil: every change the viewer may read.
  public var interest: [String]?
  /// The client's hash of each model it has: the server sends it changes only of models whose hash matches.
  public var modelHashes: [String: String]?

  public init(clientId: String, since: String?, knownTokens: [String], planHash: String?, clientIds: [String] = [], load: LoadMode = .schema, interest: [String]? = nil, modelHashes: [String: String]? = nil) {
    self.modelHashes = modelHashes
    self.clientId = clientId
    self.since = since
    self.knownTokens = knownTokens
    self.planHash = planHash
    self.clientIds = clientIds
    self.load = load
    self.interest = interest
  }

  public var json: JSONObject {
    var object: JSONObject = [
      "protocol": .number(Double(protocolVersion)), "clientId": .string(clientId), "since": since.map(JSONValue.string) ?? .null,
      "knownTokens": stringList(knownTokens), "planHash": planHash.map(JSONValue.string) ?? .null,
    ]
    if !clientIds.isEmpty { object["clientIds"] = stringList(clientIds) }
    if load != .schema { object["load"] = .string(load.rawValue) }
    if let interest { object["interest"] = stringList(interest) }
    if let modelHashes { object["modelHashes"] = .object(JSONObject(modelHashes.keys.sorted { $0.jsLess($1) }.map { ($0, .string(modelHashes[$0]!)) })) }
    return object
  }
}

/// An interest set as a change of the set whose hash is `base`.
public struct InterestChange: Sendable, Hashable {
  public let base: String
  public let add: [String]
  public let remove: [String]

  public init(base: String, add: [String], remove: [String]) {
    self.base = base
    self.add = add
    self.remove = remove
  }

  public var json: JSONValue { ["base": .string(base), "add": stringList(add), "remove": stringList(remove)] }
}

public struct PullRequest: Sendable, Hashable {
  /// `interest` there is the whole set; leave it nil to name the set by `interestHash` (or change it with `interestChange`).
  public var hello: Hello
  public var interestHash: String?
  public var interestChange: InterestChange?
  /// Replays to answer through the pull's position.
  public var replays: [Replay]
  /// Pushed before pulling, in one round trip.
  public var transactions: [WireTransaction]
  /// Transaction ids the client awaits; the server confirms those already applied.
  public var pending: [String]

  public init(hello: Hello, interestHash: String? = nil, interestChange: InterestChange? = nil, replays: [Replay] = [], transactions: [WireTransaction] = [], pending: [String] = []) {
    self.hello = hello
    self.interestHash = interestHash
    self.interestChange = interestChange
    self.replays = replays
    self.transactions = transactions
    self.pending = pending
  }

  public var json: JSONValue {
    var object = hello.json
    if let interestHash { object["interestHash"] = .string(interestHash) }
    if let interestChange { object["interestChange"] = interestChange.json }
    if !replays.isEmpty { object["replays"] = .array(replays.map(\.json)) }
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

/// A session claim as the server's session callback set it: a set yes-or-no claim, or its value.
public enum ClaimValue: Sendable, Hashable {
  case granted
  case value(String)

  /// `true` or a string; nil for anything else (an unset claim is absent from the map).
  init?(json: JSONValue) {
    if json.boolValue == true {
      self = .granted
    } else if let value = json.stringValue {
      self = .value(value)
    } else {
      return nil
    }
  }

  public var json: JSONValue {
    switch self {
    case .granted: .bool(true)
    case .value(let value): .string(value)
    }
  }
}

/// A claim the server's session callback sets, declared once with the name the server's `declareClaim` uses:
/// `let staff = Claim("staff")` (yes or no), `let currentTeam = Claim("currentTeam").uuid()`. Read it with
/// `db.session.claim(currentTeam)`.
public struct Claim<Value: Sendable>: Sendable {
  /// The claim's name on the wire.
  public let name: String
  let read: @Sendable (ClaimValue?) -> Value

  /// The claim's value among a session's claims (`SessionState.claims`): `false` or nil when it isn't set.
  public func value(in claims: [String: ClaimValue]) -> Value { read(claims[name]) }
}

extension Claim where Value == Bool {
  /// A yes-or-no claim.
  public init(_ name: String) {
    self.init(name: name) { $0 == .granted }
  }

  /// The claim holds one string, or none.
  public func string() -> Claim<String?> {
    Claim<String?>(name: name) { if case .value(let value) = $0 { value } else { nil } }
  }

  /// The claim holds one UUID, or none.
  public func uuid() -> Claim<String?> { string() }
}

/// The session the server verified (`meta`, the WebSocket `hello` and `session`).
public struct SessionState: Sendable, Hashable {
  /// Nil for anonymous sessions.
  public var viewer: SessionViewer?
  /// The session's claims by name, as the server's session callback set them; unset claims are absent.
  public var claims: [String: ClaimValue]
  /// The server refuses the session's writes (`ReadOnly`); anonymous sessions are always read-only.
  public var readOnly: Bool

  public init(viewer: SessionViewer?, claims: [String: ClaimValue] = [:], readOnly: Bool = false) {
    self.viewer = viewer
    self.claims = claims
    self.readOnly = readOnly
  }

  public init(json: JSONValue) {
    viewer = SessionViewer.from(json["viewer"])
    var claims: [String: ClaimValue] = [:]
    for (name, value) in json["claims"]?.objectValue ?? JSONObject() {
      if let claim = ClaimValue(json: value) { claims[name] = claim }
    }
    self.claims = claims
    readOnly = json["readOnly"]?.boolValue ?? false
  }

  public var json: JSONValue {
    ["viewer": viewer?.json ?? .null, "claims": .object(JSONObject(claims.keys.sorted().map { ($0, claims[$0]!.json) })), "readOnly": .bool(readOnly)]
  }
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
  /// The asking client (see `RevalidateRequest.clientId`).
  public var clientId: String?

  public init(model: String, ids: [String], clientId: String? = nil) {
    self.model = model
    self.ids = ids
    self.clientId = clientId
  }

  public var json: JSONValue {
    var object: JSONObject = ["model": .string(model), "ids": stringList(ids)]
    if let clientId { object["clientId"] = .string(clientId) }
    return .object(object)
  }
}

/// Answer to `POST …/force-sync`: the requested rows (and their eager-relation cascade) as the viewer reads them now,
/// and the requested ids it doesn't return (missing and hidden alike).
public struct ForceSyncResult: Sendable, Hashable {
  public var load: LoadResult
  public var missing: [String]

  public init(load: LoadResult, missing: [String]) {
    self.load = load
    self.missing = missing
  }

  public init(json: JSONValue) throws {
    load = try LoadResult(json: json)
    missing = strings(json["missing"])
  }
}

// MARK: - Streams and WebSocket messages

/// NDJSON lines of `GET …/bootstrap` and `POST …/pull`.
public enum StreamMessage: Sendable, Hashable {
  /// `modelHashes`: the server's hash of each model it syncs (nil from a server before 0.6.4).
  case meta(protocol: Int, syncId: String, tokens: [String], planHash: String, plan: AccessPlan?, schemaHash: String, modelHashes: [String: String]?, session: SessionState)
  case rows(model: String, rows: [WireRow])
  case done(model: String)
  /// Load keys the bootstrap's eager-relation cascade delivered completely.
  case covered([LoadKey])
  case actions([SyncAction])
  case replay(ReplayResult)
  case end(syncId: String?, confirmed: [String], rejected: [TransactionRejection])
  /// The server can't catch the client up from `since` (pruned past it): revalidate everything, then pull from the answer.
  case revalidate(reason: String)
  /// The server never issued `since` (restored from a backup): load afresh.
  case reset(reason: String)
  /// The pull named its interest by a hash the server doesn't have: nothing was applied; pull again with the whole set.
  case interestUnknown
  /// `permission` names what a `NotAllowed` error refused.
  case error(code: String, message: String, permission: SessionPermission?)

  public init(json: JSONValue) throws {
    switch json["t"]?.stringValue {
    case "meta":
      self = .meta(
        protocol: json["protocol"]?.intValue ?? 0, syncId: json["syncId"]?.stringValue ?? "0", tokens: strings(json["tokens"]),
        planHash: json["planHash"]?.stringValue ?? "", plan: try plan(json["plan"]), schemaHash: json["schemaHash"]?.stringValue ?? "",
        modelHashes: stringMap(json["modelHashes"]),
        session: SessionState(json: json))
    case "rows": self = .rows(model: try string(json, "model"), rows: (json["rows"]?.arrayValue ?? []).map { $0.arrayValue ?? [] })
    case "done": self = .done(model: try string(json, "model"))
    case "covered": self = .covered(try loadKeys(json["covered"]))
    case "actions": self = .actions(try (json["actions"]?.arrayValue ?? []).map(SyncAction.init(json:)))
    case "replay": self = .replay(try ReplayResult(json: json))
    case "end":
      self = .end(
        syncId: json["syncId"]?.stringValue, confirmed: strings(json["confirmed"]),
        rejected: try (json["rejected"]?.arrayValue ?? []).map(TransactionRejection.init(json:)))
    case "revalidate": self = .revalidate(reason: json["reason"]?.stringValue ?? "")
    case "reset": self = .reset(reason: json["reason"]?.stringValue ?? "")
    case "interestUnknown": self = .interestUnknown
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
  case replay(ReplayResult)
  /// Answers the client's `sync` barrier: every packet it needed came before this message; the stream is at `syncId`.
  case synced(id: String, syncId: String?)
  /// Answers a `hello` the server can't catch up from `since`: revalidate, then reconnect from the answer.
  case revalidate(reason: String)
  /// Answers a `hello` whose `since` the server never issued, then closes the socket: load afresh.
  case reset(reason: String)
  /// `permission` names what a `NotAllowed` error refused (the server then closes the socket with 4403).
  case error(code: String, message: String, permission: SessionPermission?)

  public init(json: JSONValue) throws {
    switch json["t"]?.stringValue {
    case "hello": self = .hello(SessionState(json: json))
    case "session": self = .session(SessionState(json: json))
    case "packet": self = .packet(try SyncPacket(json: json["packet"] ?? [:]))
    case "replay": self = .replay(try ReplayResult(json: json))
    case "synced": self = .synced(id: try string(json, "id"), syncId: json["syncId"]?.stringValue)
    case "revalidate": self = .revalidate(reason: json["reason"]?.stringValue ?? "")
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
  /// More addresses the client wants changes of; `replay` asks for what they received behind the stream.
  case interest(add: [String], replay: Replay?)

  public var json: JSONValue {
    switch self {
    case .hello(let hello):
      var object: JSONObject = ["t": "hello"]
      for (key, value) in hello.json { object[key] = value }
      return .object(object)
    case .transactions(let transactions): return ["t": "transactions", "transactions": .array(transactions.map(\.json))]
    case .token(let token): return ["t": "token", "token": .string(token)]
    case .sync(let id): return ["t": "sync", "id": .string(id)]
    case .interest(let add, let replay):
      var object: JSONObject = ["t": "interest", "add": stringList(add)]
      if let replay { object["replay"] = replay.json }
      return .object(object)
    }
  }
}
