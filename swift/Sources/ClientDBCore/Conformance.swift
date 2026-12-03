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
    var tickets: [Int] = []
    for (index, step) in (vector["steps"]?.arrayValue ?? []).enumerated() {
      let actual = try runStep(replica, step, tickets: &tickets)
      if let expected = step["expect"], expected != actual {
        return Mismatch(step: index, kind: step["do"]?.stringValue ?? "?", expected: expected, actual: actual)
      }
    }
    return nil
  }

  /// Runs one step and returns what an implementation must observe afterwards. `tickets`: the `beginLoad` tickets of
  /// the loads in flight, oldest first (a `finishLoad` step answers the oldest).
  public static func runStep(_ replica: Replica, _ step: JSONValue, tickets: inout [Int]) throws -> JSONValue {
    var error: JSONValue = .null
    var extra = Extra()
    do {
      try perform(replica, step, &extra, &tickets)
    } catch let coreError as CoreError {
      error = .string(coreError.code.rawValue)
    }
    let changes = replica.take()
    return observe(replica, error: error, changes: changes, extra: extra)
  }

  struct Extra {
    var skipped: [SkippedField]?
    var unloaded: Int?
  }

  static func perform(_ replica: Replica, _ step: JSONValue, _ extra: inout Extra, _ tickets: inout [Int]) throws {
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
      for inner in step["steps"]?.arrayValue ?? [] { try perform(replica, inner, &ignored, &tickets) }
    case "markCovered":
      replica.markCovered(model, step["field"]?.stringValue, step["key"] ?? .null)
    case "beginLoad":
      tickets.append(replica.beginLoad())
    case "finishLoad":
      guard !tickets.isEmpty else { throw CoreError(.validation, "finishLoad without a load in flight") }
      let result = step["result"] ?? .null
      replica.finishLoad(tickets.removeFirst(), result.isNull ? nil : try LoadResult(json: result))
    case "reload":
      let generation = try replica.startReload(model, replace: step["replace"]?.boolValue == true)
      replica.finishLoad(replica.beginLoad(), LoadResult(actions: try SyncPacket(json: step["packet"] ?? [:]).actions, covered: []))
      try replica.finishReload(model, generation)
    case "load":
      var rows: [String: [WireRow]] = [:]
      for (name, list) in step["rows"]?.objectValue ?? [:] { rows[name] = (list.arrayValue ?? []).map { $0.arrayValue ?? [] } }
      replica.load(
        ReplicaSnapshot(
          rows: rows, groups: step["groups"]?.arrayValue?.compactMap(\.stringValue) ?? [], syncId: step["syncId"]?.stringValue,
          outbox: try (step["outbox"]?.arrayValue ?? []).map(WireTransaction.init(json:))))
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
      "outbox": .array(replica.outbox().map(\.json)),
      "settled": .array(changes.settled.map { ["transactionId": .string($0.transactionId), "rejection": $0.rejection?.json ?? .null] }),
      "persist": .array(persist.map(\.json)),
      "syncId": replica.syncId.map(JSONValue.string) ?? .null,
      "groups": .array(replica.groups.elements.sorted { $0.jsLess($1) }.map(JSONValue.string)),
      "canUndo": .bool(replica.canUndo),
      "canRedo": .bool(replica.canRedo),
      "reload": .array(changes.reload.map(JSONValue.string)),
    ]
    if let skipped = extra.skipped {
      observation["skipped"] = .array(skipped.map { ["model": .string($0.model), "id": .string($0.id), "field": .string($0.field)] })
    }
    if let unloaded = extra.unloaded { observation["unloaded"] = .number(Double(unloaded)) }
    return .object(observation)
  }
}

extension PersistRow {
  public var json: JSONValue {
    var object: JSONObject = [
      "model": .string(model), "id": .string(id), "row": row.map(JSONValue.array) ?? .null, "revision": .number(Double(revision)),
      "groups": groups.map { .array($0.map(JSONValue.string)) } ?? .null,
    ]
    if let fieldGroups { object["fieldGroups"] = fieldGroupsJSON(fieldGroups) }
    return .object(object)
  }
}
