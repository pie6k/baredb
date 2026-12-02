import Foundation

public enum CoreErrorCode: String, Sendable {
  case validation = "Validation"
  case conflict = "Conflict"
  case notFound = "NotFound"
  case restrict = "Restrict"
  case readOnly = "ReadOnly"
}

/// A local operation the core refuses before anything is sent.
public struct CoreError: Error, CustomStringConvertible, Sendable {
  public let code: CoreErrorCode
  public let message: String
  public init(_ code: CoreErrorCode, _ message: String) {
    self.code = code
    self.message = message
  }
  public var description: String { "\(code.rawValue): \(message)" }
}

/// Clock and id source, injected so the core stays deterministic.
public struct ClientEnvironment: Sendable {
  public var now: @Sendable () -> Double
  public var newId: @Sendable () -> String

  public init(now: @escaping @Sendable () -> Double, newId: @escaping @Sendable () -> String) {
    self.now = now
    self.newId = newId
  }

  public static let live = ClientEnvironment(now: { (Date().timeIntervalSince1970 * 1000).rounded(.down) }, newId: { UUIDv7.generate() })
}

public func toRowArray(_ meta: ModelMeta, _ data: RowData) throws -> [JSONValue] {
  var out: [JSONValue] = []
  out.reserveCapacity(meta.fieldNames.count)
  for name in meta.fieldNames {
    guard let value = data[name] else { throw CoreError(.validation, "Missing field \"\(name)\" for \(meta.name)") }
    out.append(value)
  }
  return out
}

public func toRowObject(_ meta: ModelMeta, _ row: [JSONValue]) -> RowData {
  var out = RowData()
  for (i, name) in meta.fieldNames.enumerated() { out[name] = row[i] }
  return out
}

/// Completes an update or draft (`spec/replica.md` §4.1): when `data` changes a field of `current` other than
/// the `updatedAt` fields, each `updatedAt` field it doesn't set becomes `environment.now()`.
public func completeUpdate(_ meta: ModelMeta, _ data: RowData, current: [JSONValue], environment: ClientEnvironment) -> RowData {
  if meta.updatedAtFields.isEmpty { return data }
  let changes = data.contains { name, value in
    !meta.updatedAtFields.contains(name) && meta.fieldIndex[name].map { current[$0] != value } ?? true
  }
  if !changes { return data }
  var out = data
  let now = environment.now()
  for name in meta.updatedAtFields where out[name] == nil { out[name] = .number(now) }
  return out
}

/// Completes an insert (`spec/replica.md` §4.1): `@updatedAt` fields, IR defaults, nullable fields as
/// null, and the id (the `idFrom` fields joined with `|`, else the given id, else a new UUIDv7).
public func completeRow(_ meta: ModelMeta, _ input: RowData, environment: ClientEnvironment) throws -> RowData {
  for (name, _) in input where meta.fieldIndex[name] == nil {
    throw CoreError(.validation, "Unknown field \"\(name)\" on \(meta.name)")
  }
  var out = RowData()
  let now = environment.now()
  for field in meta.fields where field.name != "id" {
    if let value = input[field.name] {
      out[field.name] = value
    } else if meta.updatedAtFields.contains(field.name) {
      out[field.name] = .number(now)
    } else if let d = field.defaultValue, d != .computed {
      switch d {
      case .now: out[field.name] = .number(now)
      case .uuid: out[field.name] = .string(environment.newId())
      case .value(let v): out[field.name] = v
      case .computed: break
      }
    } else if field.nullable {
      out[field.name] = .null
    } else {
      throw CoreError(.validation, "Missing required field \"\(field.name)\" when creating \(meta.name)")
    }
  }
  var derived: String?
  if let idFrom = meta.idFrom {
    derived = idFrom.map { out[$0]?.jsString ?? "undefined" }.joined(separator: "|")
  }
  if let derived, let given = input["id"], given != .string(derived) {
    throw CoreError(.validation, "\(meta.name) id must be \(meta.idFrom!.joined(separator: " | "))")
  }
  var result: RowData = ["id": .string(derived ?? input["id"]?.stringValue ?? environment.newId())]
  for (k, v) in out { result[k] = v }
  return result
}

/// Time-ordered UUIDs (RFC 9562 v7), monotonic within a process.
public enum UUIDv7 {
  private static let state = LockedState()

  public static func generate() -> String {
    var bytes = [UInt8](repeating: 0, count: 16)
    for i in 0..<16 { bytes[i] = UInt8.random(in: 0...255) }
    let (ms, seq) = state.next(now: UInt64(Date().timeIntervalSince1970 * 1000), random: UInt16(bytes[6] & 0x0f))
    bytes[0] = UInt8((ms >> 40) & 0xff)
    bytes[1] = UInt8((ms >> 32) & 0xff)
    bytes[2] = UInt8((ms >> 24) & 0xff)
    bytes[3] = UInt8((ms >> 16) & 0xff)
    bytes[4] = UInt8((ms >> 8) & 0xff)
    bytes[5] = UInt8(ms & 0xff)
    bytes[6] = 0x70 | UInt8((seq >> 8) & 0x0f)
    bytes[7] = UInt8(seq & 0xff)
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    var out = ""
    for (i, b) in bytes.enumerated() {
      out += String(b, radix: 16).count == 1 ? "0" + String(b, radix: 16) : String(b, radix: 16)
      if i == 3 || i == 5 || i == 7 || i == 9 { out += "-" }
    }
    return out
  }

  private final class LockedState: @unchecked Sendable {
    private let lock = NSLock()
    private var lastMs: UInt64 = 0
    private var seq: UInt16 = 0

    func next(now: UInt64, random: UInt16) -> (UInt64, UInt16) {
      lock.lock()
      defer { lock.unlock() }
      if now <= lastMs {
        seq = (seq + 1) & 0xfff
        if seq == 0 { lastMs += 1 }
      } else {
        lastMs = now
        seq = random
      }
      return (lastMs, seq)
    }
  }
}

/// A set that iterates in insertion order with O(1) insert and remove. Iteration order is observable in
/// the replica (cascade visit order, eviction order), so it must match the reference's `Set`.
public struct OrderedSet<Element: Hashable>: Sequence {
  private var slots: [Element?] = []
  private var positions: [Element: Int] = [:]

  public init() {}

  public var count: Int { positions.count }
  public var isEmpty: Bool { positions.isEmpty }

  public func contains(_ element: Element) -> Bool { positions[element] != nil }

  @discardableResult
  public mutating func insert(_ element: Element) -> Bool {
    guard positions[element] == nil else { return false }
    positions[element] = slots.count
    slots.append(element)
    return true
  }

  public mutating func remove(_ element: Element) {
    guard let i = positions.removeValue(forKey: element) else { return }
    slots[i] = nil
    if slots.count > 16, positions.count * 2 < slots.count { compact() }
  }

  public mutating func removeAll() {
    slots = []
    positions = [:]
  }

  private mutating func compact() {
    slots = slots.filter { $0 != nil }
    for (i, e) in slots.enumerated() { positions[e!] = i }
  }

  public var elements: [Element] { slots.compactMap { $0 } }

  public func makeIterator() -> some IteratorProtocol<Element> { slots.lazy.compactMap { $0 }.makeIterator() }
}

/// A dictionary that iterates in insertion order (like a JavaScript `Map`).
public struct OrderedDictionary<Key: Hashable, Value>: Sequence {
  private var slots: [(key: Key, value: Value)?] = []
  private var positions: [Key: Int] = [:]

  public init() {}

  public var count: Int { positions.count }
  public var isEmpty: Bool { positions.isEmpty }

  public subscript(key: Key) -> Value? {
    get { positions[key].map { slots[$0]!.value } }
    set {
      if let newValue {
        if let i = positions[key] {
          slots[i]!.value = newValue
        } else {
          positions[key] = slots.count
          slots.append((key, newValue))
        }
      } else if let i = positions.removeValue(forKey: key) {
        slots[i] = nil
        if slots.count > 16, positions.count * 2 < slots.count { compact() }
      }
    }
  }

  private mutating func compact() {
    slots = slots.filter { $0 != nil }
    for (i, e) in slots.enumerated() { positions[e!.key] = i }
  }

  public var keys: [Key] { slots.compactMap { $0?.key } }
  public var values: [Value] { slots.compactMap { $0?.value } }

  public func makeIterator() -> some IteratorProtocol<(key: Key, value: Value)> { slots.lazy.compactMap { $0 }.makeIterator() }
}

extension String {
  /// JavaScript string ordering (UTF-16 code units).
  @inlinable public func jsLess(_ other: String) -> Bool { utf16.lexicographicallyPrecedes(other.utf16) }
}
