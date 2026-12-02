import Foundation

/// Wire protocol v2 (`spec/protocol.md`, `spec/protocol.schema.json`). Rows travel as arrays in schema
/// field order; operations are keyed by field name.
public let protocolVersion = 2

public typealias RowData = JSONObject
/// A row as stored and bootstrapped: `[...fields, revision, groups]`.
public typealias WireRow = [JSONValue]

public struct ProtocolError: Error, CustomStringConvertible {
  public let description: String
  public init(_ description: String) { self.description = description }
}

private func string(_ json: JSONValue, _ key: String) throws -> String {
  guard let s = json[key]?.stringValue else { throw ProtocolError("Missing \"\(key)\" in \(json.serialized())") }
  return s
}

private func strings(_ json: JSONValue?) -> [String] { json?.arrayValue?.compactMap(\.stringValue) ?? [] }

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
  /// Custom server mutator call.
  case call(name: String, args: JSONValue)

  public var model: String? {
    switch self {
    case .create(let m, _, _), .update(let m, _, _), .delete(let m, _), .archive(let m, _, _, _), .unarchive(let m, _): m
    case .restore, .call: nil
    }
  }

  public var id: String? {
    switch self {
    case .create(_, let id, _), .update(_, let id, _), .delete(_, let id), .archive(_, let id, _, _), .unarchive(_, let id): id
    case .restore, .call: nil
    }
  }

  public var isDelete: Bool { if case .delete = self { true } else { false } }

  public init(json: JSONValue) throws {
    switch json["type"]?.stringValue {
    case "create": self = .create(model: try string(json, "model"), id: try string(json, "id"), data: json["data"]?.objectValue ?? [:])
    case "update": self = .update(model: try string(json, "model"), id: try string(json, "id"), data: json["data"]?.objectValue ?? [:])
    case "delete": self = .delete(model: try string(json, "model"), id: try string(json, "id"))
    case "archive":
      self = .archive(model: try string(json, "model"), id: try string(json, "id"), archivedAt: json["archivedAt"]?.doubleValue ?? 0, archivedBy: json["archivedBy"]?.stringValue)
    case "unarchive": self = .unarchive(model: try string(json, "model"), id: try string(json, "id"))
    case "restore":
      self = .restore(rows: try (json["rows"]?.arrayValue ?? []).map { RestoreRow(model: try string($0, "model"), data: $0["data"]?.objectValue ?? [:]) })
    case "call": self = .call(name: try string(json, "name"), args: json["args"] ?? .null)
    default: throw ProtocolError("Unknown operation \(json.serialized())")
    }
  }

  public var json: JSONValue {
    switch self {
    case .create(let model, let id, let data): ["type": "create", "model": .string(model), "id": .string(id), "data": .object(data)]
    case .update(let model, let id, let data): ["type": "update", "model": .string(model), "id": .string(id), "data": .object(data)]
    case .delete(let model, let id): ["type": "delete", "model": .string(model), "id": .string(id)]
    case .archive(let model, let id, let at, let by):
      ["type": "archive", "model": .string(model), "id": .string(id), "archivedAt": .number(at), "archivedBy": by.map(JSONValue.string) ?? .null]
    case .unarchive(let model, let id): ["type": "unarchive", "model": .string(model), "id": .string(id)]
    case .restore(let rows): ["type": "restore", "rows": .array(rows.map { ["model": .string($0.model), "data": .object($0.data)] })]
    case .call(let name, let args): ["type": "call", "name": .string(name), "args": args]
    }
  }
}

public struct WireTransaction: Sendable, Hashable {
  public let clientId: String
  public let clientTransactionId: String
  public let operations: [WriteOperation]

  public init(clientId: String, clientTransactionId: String, operations: [WriteOperation]) {
    self.clientId = clientId
    self.clientTransactionId = clientTransactionId
    self.operations = operations
  }

  public init(json: JSONValue) throws {
    clientId = try string(json, "clientId")
    clientTransactionId = try string(json, "clientTransactionId")
    operations = try (json["operations"]?.arrayValue ?? []).map(WriteOperation.init(json:))
  }

  public var json: JSONValue { ["clientId": .string(clientId), "clientTransactionId": .string(clientTransactionId), "operations": .array(operations.map(\.json))] }
}

public enum SyncAction: Sendable, Hashable {
  /// Full row (schema field order), its revision and the groups through which the viewer sees it.
  case upsert(model: String, id: String, revision: Int, row: [JSONValue], groups: [String]?)
  /// `moved`: the row left the viewer's groups; otherwise it was deleted and owned children cascade.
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
        groups: json["groups"]?.arrayValue.map { $0.compactMap(\.stringValue) })
    case "delete":
      self = .delete(model: try string(json, "model"), id: try string(json, "id"), revision: json["revision"]?.intValue ?? 0, moved: json["moved"]?.boolValue ?? false)
    case "invalidate": self = .invalidate(model: try string(json, "model"))
    case "groups": self = .groups(add: strings(json["add"]), remove: strings(json["remove"]))
    default: throw ProtocolError("Unknown action \(json.serialized())")
    }
  }

  public var json: JSONValue {
    switch self {
    case .upsert(let model, let id, let revision, let row, let groups):
      var o: JSONObject = ["type": "upsert", "model": .string(model), "id": .string(id), "revision": .number(Double(revision)), "row": .array(row)]
      if let groups { o["groups"] = .array(groups.map(JSONValue.string)) }
      return .object(o)
    case .delete(let model, let id, let revision, let moved):
      var o: JSONObject = ["type": "delete", "model": .string(model), "id": .string(id), "revision": .number(Double(revision))]
      if moved { o["moved"] = true }
      return .object(o)
    case .invalidate(let model): return ["type": "invalidate", "model": .string(model)]
    case .groups(let add, let remove): return ["type": "groups", "add": .array(add.map(JSONValue.string)), "remove": .array(remove.map(JSONValue.string))]
    }
  }
}

public struct TransactionRejection: Sendable, Hashable, Error {
  public let clientTransactionId: String
  /// `Forbidden`, `AccessLost`, `Conflict`, `Validation`, `SchemaOutdated` or `NotFound`.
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

public struct SyncPacket: Sendable, Hashable {
  public var syncId: String?
  public var actions: [SyncAction]
  public var confirmed: [String]
  public var rejected: [TransactionRejection]

  public init(syncId: String?, actions: [SyncAction] = [], confirmed: [String] = [], rejected: [TransactionRejection] = []) {
    self.syncId = syncId
    self.actions = actions
    self.confirmed = confirmed
    self.rejected = rejected
  }

  public init(json: JSONValue) throws {
    syncId = json["syncId"]?.stringValue
    actions = try (json["actions"]?.arrayValue ?? []).map(SyncAction.init(json:))
    confirmed = strings(json["confirmed"])
    rejected = try (json["rejected"]?.arrayValue ?? []).map(TransactionRejection.init(json:))
  }
}

/// Resume point sent by `POST …/pull` and the WebSocket `hello`.
public struct Hello: Sendable, Hashable {
  public var clientId: String
  /// Last applied sync id; nil for a client that needs a bootstrap.
  public var since: String?
  public var knownGroups: [String]

  public init(clientId: String, since: String?, knownGroups: [String]) {
    self.clientId = clientId
    self.since = since
    self.knownGroups = knownGroups
  }

  public var json: JSONObject {
    ["protocol": .number(Double(protocolVersion)), "clientId": .string(clientId), "since": since.map(JSONValue.string) ?? .null, "knownGroups": .array(knownGroups.map(JSONValue.string))]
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
    var o = hello.json
    if !transactions.isEmpty { o["transactions"] = .array(transactions.map(\.json)) }
    if !pending.isEmpty { o["pending"] = .array(pending.map(JSONValue.string)) }
    return .object(o)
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
}

/// NDJSON lines of `GET …/bootstrap` and `POST …/pull`.
public enum StreamMessage: Sendable, Hashable {
  /// `viewer`: who the server verified this session as (nil for anonymous sessions).
  case meta(protocol: Int, syncId: String, groups: [String], schemaHash: String, viewer: SessionViewer?)
  case rows(model: String, rows: [WireRow])
  case done(model: String)
  case actions([SyncAction])
  case end(syncId: String?, confirmed: [String], rejected: [TransactionRejection])
  case reset(reason: String)
  case error(code: String, message: String)

  public init(json: JSONValue) throws {
    switch json["t"]?.stringValue {
    case "meta":
      self = .meta(
        protocol: json["protocol"]?.intValue ?? 0, syncId: json["syncId"]?.stringValue ?? "0", groups: strings(json["groups"]), schemaHash: json["schemaHash"]?.stringValue ?? "",
        viewer: SessionViewer.from(json["viewer"]))
    case "rows": self = .rows(model: try string(json, "model"), rows: (json["rows"]?.arrayValue ?? []).map { $0.arrayValue ?? [] })
    case "done": self = .done(model: try string(json, "model"))
    case "actions": self = .actions(try (json["actions"]?.arrayValue ?? []).map(SyncAction.init(json:)))
    case "end":
      self = .end(syncId: json["syncId"]?.stringValue, confirmed: strings(json["confirmed"]), rejected: try (json["rejected"]?.arrayValue ?? []).map(TransactionRejection.init(json:)))
    case "reset": self = .reset(reason: json["reason"]?.stringValue ?? "")
    case "error": self = .error(code: json["code"]?.stringValue ?? "Error", message: json["message"]?.stringValue ?? "")
    default: throw ProtocolError("Unknown stream message \(json.serialized())")
    }
  }
}

/// WebSocket messages.
public enum ServerMessage: Sendable, Hashable {
  /// First message on a connection: who the server verified it as (nil for anonymous sessions).
  case hello(viewer: SessionViewer?)
  case packet(SyncPacket)
  case error(code: String, message: String)

  public init(json: JSONValue) throws {
    switch json["t"]?.stringValue {
    case "hello": self = .hello(viewer: SessionViewer.from(json["viewer"]))
    case "packet": self = .packet(try SyncPacket(json: json["packet"] ?? [:]))
    case "error": self = .error(code: json["code"]?.stringValue ?? "Error", message: json["message"]?.stringValue ?? "")
    default: throw ProtocolError("Unknown server message \(json.serialized())")
    }
  }
}

public enum ClientMessage: Sendable, Hashable {
  case hello(Hello)
  case transactions([WireTransaction])

  public var json: JSONValue {
    switch self {
    case .hello(let hello):
      var o: JSONObject = ["t": "hello"]
      for (k, v) in hello.json { o[k] = v }
      return .object(o)
    case .transactions(let transactions): return ["t": "transactions", "transactions": .array(transactions.map(\.json))]
    }
  }
}
