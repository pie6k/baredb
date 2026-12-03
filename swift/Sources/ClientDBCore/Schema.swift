import Foundation

/// The schema IR v2 (`clientdb.schema.json`, `spec/schema-ir.schema.json`) with the derived metadata
/// the replica needs: field order, indexes, relations, cascades, load keys.
public final class Schema: Sendable {
  public let hash: String
  public let models: [ModelMeta]
  public let relations: [RelationIR]
  private let byName: [String: ModelMeta]

  public subscript(model: String) -> ModelMeta? { byName[model] }

  public convenience init(json: String) throws { try self.init(ir: JSONValue.parse(json)) }
  public convenience init(data: Data) throws { try self.init(ir: JSONValue.parse(data)) }

  public init(ir: JSONValue) throws {
    guard ir["format"]?.stringValue == "clientdb.schema", ir["version"]?.intValue == 2 else {
      throw SchemaError("Not a clientdb.schema v2 document; export it again with exportSchema from @clientdb/schema")
    }
    hash = ir["hash"]?.stringValue ?? ""
    let relations = try (ir["relations"]?.arrayValue ?? []).map(RelationIR.init(json:))
    self.relations = relations
    let models = try (ir["models"]?.arrayValue ?? []).map { try ModelMeta(json: $0, relations: relations) }
    self.models = models
    var byName: [String: ModelMeta] = [:]
    for model in models { byName[model.name] = model }
    self.byName = byName
    for relation in relations where byName[relation.child] == nil || byName[relation.parent] == nil {
      throw SchemaError("Relation \(relation.child).\(relation.as) references a model outside this schema")
    }
  }
}

public struct SchemaError: Error, CustomStringConvertible {
  public let description: String
  public init(_ description: String) { self.description = description }
}

public enum FieldKind: String, Sendable {
  /// `decimal`: an exact decimal, a string such as `"49.00"` on the wire.
  case id, string, uuid, number, boolean, timestamp, `enum`, json, decimal

  /// Text kinds take the text operators of `where` (`contains`, `startsWith`, `endsWith`).
  public var isText: Bool {
    switch self {
    case .id, .string, .uuid, .enum: true
    default: false
    }
  }
}

public enum FieldDefault: Sendable, Hashable {
  case now
  case uuid
  /// A function default on the server: clients can't compute it and must pass the value.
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
  /// The field identifies one row: a load key of a lazy model.
  public let unique: Bool
  /// Filled in by the database: clients never write it, and it is null until the insert is confirmed.
  public let generated: Bool
  /// Generated uuids (the id, `uuid` defaults) are `<prefix>_<UUIDv7>`.
  public let prefix: String?
  /// Only viewers its field read rule allows receive its value; for others it is hidden.
  public let restricted: Bool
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
    unique = json["unique"]?.boolValue ?? false
    generated = json["generated"]?.boolValue ?? false
    prefix = json["prefix"]?.stringValue
    restricted = json["restricted"]?.boolValue ?? false
    hash = json["hash"]?.stringValue ?? ""
  }
}

/// `eager`: every row the session may read arrives with the bootstrap. `lazy`: rows load when read.
public enum ModelLoad: String, Sendable, Hashable {
  case eager, lazy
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
  public let onDelete: OnDelete
  /// Children come along whenever their parent row arrives on a device.
  public let eager: Bool
  /// The parent may be unreadable where the child is readable (`.mayBeUnreadable()`).
  public let mayBeUnreadable: Bool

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
    onDelete = json["onDelete"]?.stringValue.flatMap(OnDelete.init(rawValue:)) ?? .restrict
    eager = json["eager"]?.boolValue ?? false
    mayBeUnreadable = json["mayBeUnreadable"]?.boolValue ?? false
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
  /// Forward relations with `onDelete: cascade`: the row is deleted with, and archived through, any of these parents.
  public let cascadingParents: [RelationIR]
  /// Inverse relations with `onDelete: cascade`.
  public let cascadingChildren: [RelationIR]
  /// Index key lists: every foreign key, every unique field, then the declared and indexed fields.
  public let indexes: [[String]]
  public let declaredIndexes: [[String]]
  public let load: ModelLoad
  /// Fields a lazy load can name: `id`, every unique field, then the foreign key of every relation to a parent.
  public let loadKeys: [String]
  public let archivable: Bool
  /// Never synced (`serverOnly: true`): no rows, no generated API, and relations to or from it are skipped.
  public let serverOnly: Bool
  public let idFrom: [String]?
  public let updatedAtFields: [String]
  /// Fields only some viewers read (hidden for the others).
  public let restrictedFields: [String]
  /// Fields the database fills in (never written by clients).
  public let generatedFields: [String]

  init(json: JSONValue, relations: [RelationIR]) throws {
    guard let name = json["name"]?.stringValue else { throw SchemaError("Model without name") }
    self.name = name
    hash = json["hash"]?.stringValue ?? ""
    let fields = try (json["fields"]?.arrayValue ?? []).map(FieldMeta.init(json:))
    guard fields.first?.name == "id" else { throw SchemaError("Model \(name): field 0 must be id") }
    self.fields = fields
    fieldNames = fields.map(\.name)
    var fieldIndex: [String: Int] = [:]
    for (index, field) in fields.enumerated() { fieldIndex[field.name] = index }
    self.fieldIndex = fieldIndex
    forward = relations.filter { $0.child == name }
    inverse = relations.filter { $0.parent == name }
    cascadingParents = forward.filter { $0.onDelete == .cascade }
    cascadingChildren = inverse.filter { $0.onDelete == .cascade }
    declaredIndexes = (json["indexes"]?.arrayValue ?? []).map { $0.arrayValue?.compactMap(\.stringValue) ?? [] }
    var indexes: [[String]] = []
    var seen = Set<[String]>()
    let uniqueFields = fields.filter { $0.unique && $0.name != "id" }.map { [$0.name] }
    let indexedFields = fields.filter { $0.indexed && $0.name != "id" }.map { [$0.name] }
    for index in forward.map({ [$0.fk] }) + uniqueFields + declaredIndexes + indexedFields where seen.insert(index).inserted {
      indexes.append(index)
    }
    self.indexes = indexes
    switch json["load"]?.stringValue {
    case "eager": load = .eager
    case "lazy": load = .lazy
    default: throw SchemaError("Model \(name): load must be \"eager\" or \"lazy\"")
    }
    loadKeys = json["loadKeys"]?.arrayValue?.compactMap(\.stringValue) ?? ["id"]
    for key in loadKeys where fieldIndex[key] == nil { throw SchemaError("Model \(name): load key \"\(key)\" is not a field") }
    archivable = json["archivable"]?.boolValue ?? false
    serverOnly = json["serverOnly"]?.boolValue ?? false
    idFrom = json["idFrom"]?.arrayValue?.compactMap(\.stringValue)
    updatedAtFields = json["updatedAt"]?.arrayValue?.compactMap(\.stringValue) ?? []
    restrictedFields = fields.filter(\.restricted).map(\.name)
    generatedFields = fields.filter(\.generated).map(\.name)
  }

  public func field(_ name: String) -> FieldMeta? { fieldIndex[name].map { fields[$0] } }
}
