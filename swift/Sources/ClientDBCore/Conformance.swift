import Foundation

/// Conformance vectors (`spec/vectors/*.json`): a schema, steps, and after each step the observable
/// state every implementation must reproduce exactly (`spec/replica.md` §8).
public enum Conformance {
  public struct Mismatch: CustomStringConvertible {
    public let step: Int
    public let kind: String
    public let expected: JSONValue
    public let actual: JSONValue

    public var description: String {
      var difference: [String] = []
      if case .object(let expected) = expected, case .object(let actual) = actual {
        for key in Set(expected.keys).union(actual.keys).sorted() where expected[key] != actual[key] {
          difference.append(
            "  \(key):\n    expected \((expected[key] ?? .null).serialized(sortedKeys: true))\n    actual   \((actual[key] ?? .null).serialized(sortedKeys: true))")
        }
      }
      return "step \(step) (\(kind)):\n" + difference.joined(separator: "\n")
    }
  }

  /// The replica a vector runs against (its client id, undo limit and load mode).
  public static func replica(for vector: JSONValue, schema: Schema) -> Replica {
    Replica(
      schema: schema, clientId: vector["clientId"]?.stringValue ?? "client", undoLimit: vector["undoLimit"]?.intValue ?? 100,
      load: vector["load"]?.stringValue.flatMap(LoadMode.init(rawValue:)) ?? .schema)
  }

  /// Replays a vector; returns the first mismatch, or nil when the implementation conforms.
  public static func check(vector: JSONValue, schema: Schema) throws -> Mismatch? {
    let replica = replica(for: vector, schema: schema)
    for (index, step) in (vector["steps"]?.arrayValue ?? []).enumerated() {
      let actual = try runStep(replica, step)
      if let expected = step["expect"], expected != actual {
        return Mismatch(step: index, kind: step["do"]?.stringValue ?? "?", expected: expected, actual: actual)
      }
    }
    return nil
  }

  /// Runs one step and returns what an implementation must observe afterwards.
  public static func runStep(_ replica: Replica, _ step: JSONValue) throws -> JSONValue {
    var error: JSONValue = .null
    var extra = Extra()
    do {
      try perform(replica, step, &extra)
    } catch let coreError as CoreError {
      error = .string(coreError.code.rawValue)
    }
    let changes = replica.take()
    return observe(replica, error: error, changes: changes, extra: extra)
  }

  struct Extra {
    var skipped: [SkippedField]?
    var unloaded: Int?
    var retry = false
  }

  static func perform(_ replica: Replica, _ step: JSONValue, _ extra: inout Extra) throws {
    let model = step["model"]?.stringValue ?? ""
    let id = step["id"]?.stringValue ?? ""
    let transactionId = step["transactionId"]?.stringValue ?? ""
    switch step["do"]?.stringValue {
    case "ingest":
      replica.ingest(model, (step["rows"]?.arrayValue ?? []).map { $0.arrayValue ?? [] })
    case "commit":
      let mode = step["mode"]?.stringValue.flatMap(TransactionMode.init(rawValue:)) ?? .normal
      let operations = try (step["operations"]?.arrayValue ?? []).map(WriteOperation.init(json:))
      try replica.begin(transactionId, mode: mode)
      var unloaded = 0
      do {
        for operation in operations { unloaded += try replica.apply(operation) }
      } catch {
        replica.abort()
        throw error
      }
      try replica.seal()
      if operations.contains(where: \.isDelete) { extra.unloaded = unloaded }
    case "draft":
      try replica.setDraft(model, id, step["data"]?.objectValue ?? [:])
    case "revertDraft":
      replica.revertDraft(model, id)
    case "discardPreview":
      replica.discardPreview(transactionId)
    case "save":
      try replica.begin(transactionId)
      for pair in step["rows"]?.arrayValue ?? [] {
        try replica.includeDraft(pair.arrayValue?[0].stringValue ?? "", pair.arrayValue?[1].stringValue ?? "")
      }
      try replica.seal()
    case "receive":
      replica.receive(try SyncPacket(json: step["packet"] ?? [:]))
    case "undo", "redo":
      let result = step["do"]?.stringValue == "undo" ? try replica.undo(transactionId) : try replica.redo(transactionId)
      if let result { extra.skipped = result.skipped }
    case "undoGroup":
      let opened = replica.beginUndoGroup()
      defer { if opened { replica.endUndoGroup() } }
      var ignored = Extra()
      for inner in step["steps"]?.arrayValue ?? [] { try perform(replica, inner, &ignored) }
    case "markCovered":
      replica.markCovered(model, step["field"]?.stringValue, step["key"] ?? .null)
    case "access":
      let plan = step["plan"].flatMap { $0.isNull ? nil : $0 }
      replica.setAccess(
        tokens: step["tokens"]?.arrayValue?.compactMap(\.stringValue) ?? [], planHash: step["planHash"]?.stringValue ?? "",
        plan: try plan.map(AccessPlan.init(json:)))
    case "finishLoad":
      let result = step["result"] ?? .null
      let ids = step["ids"].map { (model: $0["model"]?.stringValue ?? "", ids: $0["ids"]?.arrayValue?.compactMap(\.stringValue) ?? []) }
      if replica.finishLoad(result.isNull ? nil : try LoadResult(json: result), ids: ids).retry { extra.retry = true }
    case "answer":
      replica.answer(step["id"]?.intValue ?? 0, try RevalidateResult(json: step["result"] ?? [:]))
    case "retry":
      replica.retry(step["id"]?.intValue ?? 0)
    case "replay":
      replica.applyReplay(try ReplayResult(json: step["result"] ?? [:]))
    case "advance":
      replica.advance(step["syncId"]?.stringValue ?? "")
    case "reload":
      let generation = try replica.startReload(model)
      replica.ingest(model, (step["rows"]?.arrayValue ?? []).map { $0.arrayValue ?? [] })
      try replica.finishReload(model, generation)
    case "load":
      var rows: [String: [WireRow]] = [:]
      for (name, list) in step["rows"]?.objectValue ?? [:] { rows[name] = (list.arrayValue ?? []).map { $0.arrayValue ?? [] } }
      let plan = step["plan"].flatMap { $0.isNull ? nil : $0 }
      replica.load(
        ReplicaSnapshot(
          rows: rows, tokens: step["tokens"]?.arrayValue?.compactMap(\.stringValue) ?? [], plan: try plan.map(AccessPlan.init(json:)),
          syncId: step["syncId"]?.stringValue, outbox: try (step["outbox"]?.arrayValue ?? []).map(WireTransaction.init(json:))))
    default:
      throw ProtocolError("Unknown step \(step["do"]?.serialized() ?? "")")
    }
  }

  static func observe(_ replica: Replica, error: JSONValue, changes: ChangeSet, extra: Extra) -> JSONValue {
    var visible = JSONObject()
    var archived: [String] = []
    var drafts = JSONObject()
    for table in replica.tables {
      let rows = table.rows.values.sorted { $0.id.jsLess($1.id) }
      var out: [JSONValue] = []
      for row in rows {
        if row.visible {
          out.append(.array(row.data))
          if row.archived { archived.append("\(table.name):\(row.id)") }
        }
        if let draft = row.draft {
          var fields = JSONObject()
          for (field, value) in draft.sorted(by: { $0.key < $1.key }) { fields[table.meta.fieldNames[field]] = value }
          drafts["\(table.name):\(row.id)"] = .object(fields)
        }
      }
      if !out.isEmpty { visible[table.name] = .array(out) }
    }
    let persist = (changes.persist?.rows ?? []).enumerated().sorted { left, right in
      let leftKey = left.element.model + left.element.id
      let rightKey = right.element.model + right.element.id
      return leftKey == rightKey ? left.offset < right.offset : leftKey.jsLess(rightKey)
    }.map(\.element)
    var observation: JSONObject = [
      "error": error,
      "visible": .object(visible),
      "archived": .array(archived.sorted { $0.jsLess($1) }.map(JSONValue.string)),
      "drafts": .object(drafts),
      "outbox": .array(replica.outbox().map { ["clientId": .string($0.clientId), "clientTransactionId": .string($0.clientTransactionId), "operations": .array($0.operations.map(\.json))] }),
      "settled": .array(changes.settled.map { ["transactionId": .string($0.transactionId), "rejection": $0.rejection?.json ?? .null] }),
      "persist": .array(persist.map(\.json)),
      "syncId": replica.syncId.map(JSONValue.string) ?? .null,
      "tokens": .array(replica.tokens.elements.sorted { $0.jsLess($1) }.map(JSONValue.string)),
      "canUndo": .bool(replica.canUndo),
      "canRedo": .bool(replica.canRedo),
      "requests": .array(changes.requests.map { ["id": .number(Double($0.id)), "request": $0.request.json] }),
      "interest": changes.interest.map { interest in
        [
          "add": .array(interest.add.sorted { $0.jsLess($1) }.map(JSONValue.string)),
          "replays": .array(interest.replays.map(\.json)),
        ]
      } ?? .null,
    ]
    if extra.retry { observation["retry"] = true }
    if let skipped = extra.skipped {
      observation["skipped"] = .array(skipped.map { ["model": .string($0.model), "id": .string($0.id), "field": .string($0.field)] })
    }
    if let unloaded = extra.unloaded { observation["unloaded"] = .number(Double(unloaded)) }
    return .object(observation)
  }
}

extension PersistRow {
  public var json: JSONValue {
    var object: JSONObject = ["model": .string(model), "id": .string(id), "row": row.map(JSONValue.array) ?? .null, "stamp": .number(Double(stamp))]
    if let hidden { object["hidden"] = .array(hidden.map(JSONValue.string)) }
    return .object(object)
  }
}
