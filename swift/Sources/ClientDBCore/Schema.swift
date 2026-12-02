import Foundation

/// The schema IR (`clientdb.schema.json`, `spec/schema-ir.schema.json`) with the derived metadata
/// the replica needs: field order, indexes, relations, owners.
public final class Schema: Sendable {
  public let hash: String
  public let models: [ModelMeta]
  public let relations: [RelationIR]
  private let byName: [String: ModelMeta]

  public subscript(model: String) -> ModelMeta? { byName[model] }

  public convenience init(json: String) throws { try self.init(ir: JSONValue.parse(json)) }
  public convenience init(data: Data) throws { try self.init(ir: JSONValue.parse(data)) }

  public init(ir: JSONValue) throws {
    guard ir["format"]?.stringValue == "clientdb.schema", ir["version"]?.intValue == 1 else {
      throw SchemaError("Not a clientdb.schema v1 document")
    }
    hash = ir["hash"]?.stringValue ?? ""
    let relations = try (ir["relations"]?.arrayValue ?? []).map(RelationIR.init(json:))
    self.relations = relations
    let modelIRs = ir["models"]?.arrayValue ?? []
    var models: [ModelMeta] = []
    for m in modelIRs { models.append(try ModelMeta(json: m, relations: relations)) }
    self.models = models
    var byName: [String: ModelMeta] = [:]
    for m in models { byName[m.name] = m }
    self.byName = byName
    for r in relations where byName[r.child] == nil || byName[r.parent] == nil {
      throw SchemaError("Relation \(r.child).\(r.as) references a model outside this schema")
    }
  }
}

public struct SchemaError: Error, CustomStringConvertible {
  public let description: String
  public init(_ description: String) { self.description = description }
}

public enum FieldKind: String, Sendable {
  case id, string, uuid, number, boolean, timestamp, `enum`, json
}

public enum FieldDefault: Sendable, Hashable {
  case now
  case uuid
  case computed
  case value(JSONValue)
}

public struct FieldMeta: Sendable {
  public let name: String
  public let kind: FieldKind
  public let nullable: Bool
  public let defaultValue: FieldDefault?
  public let values: [String]?
  public let indexed: Bool
  public let hash: String

  init(json: JSONValue) throws {
    guard let name = json["name"]?.stringValue, let kind = json["kind"]?.stringValue.flatMap(FieldKind.init(rawValue:)) else {
      throw SchemaError("Bad field \(json.serialized())")
    }
    self.name = name
    self.kind = kind
    nullable = json["nullable"]?.boolValue ?? false
    switch json["default"]?["kind"]?.stringValue {
    case "now": defaultValue = .now
    case "uuid": defaultValue = .uuid
    case "computed": defaultValue = .computed
    case "value": defaultValue = .value(json["default"]?["value"] ?? .null)
    default: defaultValue = nil
    }
    values = json["values"]?.arrayValue?.compactMap(\.stringValue)
    indexed = json["indexed"]?.boolValue ?? false
    hash = json["hash"]?.stringValue ?? ""
  }
}

public enum LoadStrategy: Sendable, Hashable {
  /// `partial`: rows load per parent; every relation's foreign key is a load key (`ModelMeta.loadKeys`).
  case eagerCritical, eager, lazy, partial

  init(json: JSONValue?) throws {
    switch json {
    case .string("eager:critical"): self = .eagerCritical
    // Older schema files may say "onDemand", which always behaved like "lazy".
    case .string("lazy"), .string("onDemand"): self = .lazy
    case .string("local"): throw SchemaError("load: \"local\" was removed; server-only models are marked serverOnly; regenerate clientdb.schema.json")
    case .string("partial"): self = .partial
    case .object: throw SchemaError("load: { partial: [...] } was replaced by load: \"partial\"; regenerate clientdb.schema.json")
    default: self = .eager
    }
  }
}

public enum OnDelete: String, Sendable {
  case restrict, setNull, cascade
}

public struct RelationIR: Sendable {
  public let child: String
  public let fk: String
  public let parent: String
  public let `as`: String
  public let inverse: String
  public let nullable: Bool
  public let owned: Bool
  public let inheritAccess: Bool
  public let onDelete: OnDelete

  init(json: JSONValue) throws {
    guard let child = json["child"]?.stringValue, let fk = json["fk"]?.stringValue, let parent = json["parent"]?.stringValue else {
      throw SchemaError("Bad relation \(json.serialized())")
    }
    self.child = child
    self.fk = fk
    self.parent = parent
    self.as = json["as"]?.stringValue ?? parent
    inverse = json["inverse"]?.stringValue ?? child
    nullable = json["nullable"]?.boolValue ?? false
    owned = json["owned"]?.boolValue ?? false
    inheritAccess = json["inheritAccess"]?.boolValue ?? false
    onDelete = json["onDelete"]?.stringValue.flatMap(OnDelete.init(rawValue:)) ?? .restrict
  }
}

public struct ModelMeta: Sendable {
  public let name: String
  public let hash: String
  /// Field names in row order; `id` is always field 0.
  public let fieldNames: [String]
  public let fields: [FieldMeta]
  public let fieldIndex: [String: Int]
  /// Relations from this model to a parent (this model holds the foreign key), in schema order.
  public let forward: [RelationIR]
  /// Relations from children to this model, in schema order.
  public let inverse: [RelationIR]
  /// The owning relation, if this model is owned by a parent.
  public let owner: RelationIR?
  public let ownedChildren: [RelationIR]
  /// Index key lists; every foreign key is indexed.
  public let indexes: [[String]]
  public let declaredIndexes: [[String]]
  public let load: LoadStrategy
  /// `load: partial`: the foreign keys rows load by (one per relation to a parent); otherwise empty.
  public let loadKeys: [String]
  public let archivable: Bool
  /// Never synced (`serverOnly: true`): no rows, no generated API, and relations to or from it are skipped.
  public let serverOnly: Bool
  public let idFrom: [String]?
  public let updatedAtFields: [String]

  init(json: JSONValue, relations: [RelationIR]) throws {
    guard let name = json["name"]?.stringValue else { throw SchemaError("Model without name") }
    self.name = name
    hash = json["hash"]?.stringValue ?? ""
    let fields = try (json["fields"]?.arrayValue ?? []).map(FieldMeta.init(json:))
    guard fields.first?.name == "id" else { throw SchemaError("Model \(name): field 0 must be id") }
    self.fields = fields
    fieldNames = fields.map(\.name)
    var fieldIndex: [String: Int] = [:]
    for (i, f) in fields.enumerated() { fieldIndex[f.name] = i }
    self.fieldIndex = fieldIndex
    forward = relations.filter { $0.child == name }
    inverse = relations.filter { $0.parent == name }
    let owners = forward.filter(\.owned)
    if owners.count > 1 { throw SchemaError("Model \(name) has more than one owner relation") }
    owner = owners.first
    ownedChildren = inverse.filter(\.owned)
    declaredIndexes = (json["indexes"]?.arrayValue ?? []).map { $0.arrayValue?.compactMap(\.stringValue) ?? [] }
    var indexes: [[String]] = []
    var seen = Set<[String]>()
    for index in forward.map({ [$0.fk] }) + declaredIndexes + fields.filter({ $0.indexed && $0.name != "id" }).map({ [$0.name] }) {
      if seen.insert(index).inserted { indexes.append(index) }
    }
    self.indexes = indexes
    load = try LoadStrategy(json: json["load"])
    if load == .partial {
      var keys: [String] = []
      for r in forward where !keys.contains(r.fk) { keys.append(r.fk) }
      if keys.isEmpty { throw SchemaError("Model \(name) is load: \"partial\" but has no relation to a parent to load by") }
      loadKeys = keys
    } else {
      loadKeys = []
    }
    switch json["archivable"] ?? .null {
    case .bool(let value): archivable = value
    // Older schema files wrote `{ "retain": "forever" }`.
    case .object: archivable = true
    default: archivable = false
    }
    // Older schema files wrote `"sync": false` for server-only models.
    serverOnly = json["serverOnly"]?.boolValue ?? (json["sync"]?.boolValue == false)
    idFrom = json["idFrom"]?.arrayValue?.compactMap(\.stringValue)
    updatedAtFields = json["updatedAt"]?.arrayValue?.compactMap(\.stringValue) ?? []
  }

  public func field(_ name: String) -> FieldMeta? { fieldIndex[name].map { fields[$0] } }

  /// Whether `(model, field)` is loaded on demand (`field == nil`: the whole model).
  public func isPartialSource(_ field: String?) -> Bool {
    switch load {
    case .partial: field.map(loadKeys.contains) ?? false
    case .lazy: true
    default: false
    }
  }
}
