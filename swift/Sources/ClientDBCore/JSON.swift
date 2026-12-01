import Foundation

/// A JSON value. Objects keep their key order (it is observable in a few places, e.g. the order of
/// `skipped` fields after an undo), but compare equal regardless of order.
public enum JSONValue: Sendable, Hashable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([JSONValue])
  case object(JSONObject)

  public var isNull: Bool { if case .null = self { true } else { false } }

  public var stringValue: String? { if case .string(let s) = self { s } else { nil } }
  public var doubleValue: Double? { if case .number(let n) = self { n } else { nil } }
  public var intValue: Int? { if case .number(let n) = self, let i = Int(exactly: n) { i } else { nil } }
  public var boolValue: Bool? { if case .bool(let b) = self { b } else { nil } }
  public var arrayValue: [JSONValue]? { if case .array(let a) = self { a } else { nil } }
  public var objectValue: JSONObject? { if case .object(let o) = self { o } else { nil } }

  public subscript(key: String) -> JSONValue? { objectValue?[key] }

  /// `String(value)` in JavaScript, used for coverage keys.
  public var jsString: String {
    switch self {
    case .null: "null"
    case .bool(let b): b ? "true" : "false"
    case .number(let n): JSONValue.formatNumber(n)
    case .string(let s): s
    case .array(let a): a.map { $0.isNull ? "" : $0.jsString }.joined(separator: ",")
    case .object: "[object Object]"
    }
  }

  static func formatNumber(_ n: Double) -> String {
    if n.isNaN { return "NaN" }
    if n.isInfinite { return n < 0 ? "-Infinity" : "Infinity" }
    if n == n.rounded(), abs(n) < 1e21 {
      if n == 0 { return "0" }
      if abs(n) < 9.007199254740992e15 { return String(Int64(n)) }
    }
    var s = "\(n)"
    if s.hasSuffix(".0") { s.removeLast(2) }
    return s
  }
}

extension JSONValue: ExpressibleByNilLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral,
  ExpressibleByStringLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral
{
  public init(nilLiteral: ()) { self = .null }
  public init(booleanLiteral value: Bool) { self = .bool(value) }
  public init(integerLiteral value: Int) { self = .number(Double(value)) }
  public init(floatLiteral value: Double) { self = .number(value) }
  public init(stringLiteral value: String) { self = .string(value) }
  public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
  public init(dictionaryLiteral elements: (String, JSONValue)...) { self = .object(JSONObject(elements)) }
}

/// An insertion-ordered JSON object.
public struct JSONObject: Sendable, Hashable, Sequence, ExpressibleByDictionaryLiteral {
  public private(set) var keys: [String] = []
  private var storage: [String: JSONValue] = [:]

  public init() {}
  public init(_ pairs: some Sequence<(String, JSONValue)>) {
    for (k, v) in pairs { self[k] = v }
  }
  public init(dictionaryLiteral elements: (String, JSONValue)...) { self.init(elements) }

  public var count: Int { keys.count }
  public var isEmpty: Bool { keys.isEmpty }

  public subscript(key: String) -> JSONValue? {
    get { storage[key] }
    set {
      if let newValue {
        if storage.updateValue(newValue, forKey: key) == nil { keys.append(key) }
      } else if storage.removeValue(forKey: key) != nil {
        keys.removeAll { $0 == key }
      }
    }
  }

  public func contains(_ key: String) -> Bool { storage[key] != nil }

  public func makeIterator() -> some IteratorProtocol<(key: String, value: JSONValue)> {
    keys.lazy.map { ($0, storage[$0]!) }.makeIterator()
  }

  public static func == (a: JSONObject, b: JSONObject) -> Bool { a.storage == b.storage }
  public func hash(into hasher: inout Hasher) { hasher.combine(storage) }
}

// MARK: - Parsing and serialization

public struct JSONError: Error, CustomStringConvertible {
  public let description: String
}

extension JSONValue {
  public static func parse(_ text: String) throws -> JSONValue { try parse(Array(text.utf8)) }

  public static func parse(_ data: Data) throws -> JSONValue { try parse([UInt8](data)) }

  public static func parse(_ bytes: [UInt8]) throws -> JSONValue {
    var parser = JSONParser(bytes: bytes)
    parser.skipWhitespace()
    let value = try parser.parseValue()
    parser.skipWhitespace()
    guard parser.index == bytes.count else { throw JSONError(description: "Trailing characters at \(parser.index)") }
    return value
  }

  /// Compact JSON, keys in insertion order (or sorted with `sortedKeys`).
  public func serialized(sortedKeys: Bool = false) -> String {
    var out = ""
    write(to: &out, sortedKeys: sortedKeys)
    return out
  }

  public var data: Data { Data(serialized().utf8) }

  private func write(to out: inout String, sortedKeys: Bool) {
    switch self {
    case .null: out += "null"
    case .bool(let b): out += b ? "true" : "false"
    case .number(let n): out += n.isFinite ? JSONValue.formatNumber(n) : "null"
    case .string(let s): JSONValue.writeString(s, to: &out)
    case .array(let a):
      out += "["
      for (i, v) in a.enumerated() {
        if i > 0 { out += "," }
        v.write(to: &out, sortedKeys: sortedKeys)
      }
      out += "]"
    case .object(let o):
      out += "{"
      let keys = sortedKeys ? o.keys.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) } : o.keys
      for (i, k) in keys.enumerated() {
        if i > 0 { out += "," }
        JSONValue.writeString(k, to: &out)
        out += ":"
        o[k]!.write(to: &out, sortedKeys: sortedKeys)
      }
      out += "}"
    }
  }

  private static func writeString(_ s: String, to out: inout String) {
    out += "\""
    for scalar in s.unicodeScalars {
      switch scalar {
      case "\"": out += "\\\""
      case "\\": out += "\\\\"
      case "\n": out += "\\n"
      case "\r": out += "\\r"
      case "\t": out += "\\t"
      case "\u{08}": out += "\\b"
      case "\u{0C}": out += "\\f"
      default:
        if scalar.value < 0x20 {
          out += "\\u" + String(repeating: "0", count: 4 - String(scalar.value, radix: 16).count) + String(scalar.value, radix: 16)
        } else {
          out.unicodeScalars.append(scalar)
        }
      }
    }
    out += "\""
  }
}

private struct JSONParser {
  let bytes: [UInt8]
  var index = 0

  mutating func skipWhitespace() {
    while index < bytes.count, bytes[index] == 0x20 || bytes[index] == 0x0A || bytes[index] == 0x0D || bytes[index] == 0x09 { index += 1 }
  }

  func fail(_ message: String) -> JSONError { JSONError(description: "\(message) at offset \(index)") }

  mutating func parseValue() throws -> JSONValue {
    guard index < bytes.count else { throw fail("Unexpected end") }
    switch bytes[index] {
    case UInt8(ascii: "{"): return .object(try parseObject())
    case UInt8(ascii: "["): return .array(try parseArray())
    case UInt8(ascii: "\""): return .string(try parseString())
    case UInt8(ascii: "t"): try expect("true"); return .bool(true)
    case UInt8(ascii: "f"): try expect("false"); return .bool(false)
    case UInt8(ascii: "n"): try expect("null"); return .null
    default: return .number(try parseNumber())
    }
  }

  mutating func expect(_ word: String) throws {
    for b in word.utf8 {
      guard index < bytes.count, bytes[index] == b else { throw fail("Expected \(word)") }
      index += 1
    }
  }

  mutating func parseObject() throws -> JSONObject {
    index += 1
    var object = JSONObject()
    skipWhitespace()
    if index < bytes.count, bytes[index] == UInt8(ascii: "}") {
      index += 1
      return object
    }
    while true {
      skipWhitespace()
      guard index < bytes.count, bytes[index] == UInt8(ascii: "\"") else { throw fail("Expected key") }
      let key = try parseString()
      skipWhitespace()
      guard index < bytes.count, bytes[index] == UInt8(ascii: ":") else { throw fail("Expected :") }
      index += 1
      skipWhitespace()
      object[key] = try parseValue()
      skipWhitespace()
      guard index < bytes.count else { throw fail("Unterminated object") }
      if bytes[index] == UInt8(ascii: ",") {
        index += 1
        continue
      }
      guard bytes[index] == UInt8(ascii: "}") else { throw fail("Expected , or }") }
      index += 1
      return object
    }
  }

  mutating func parseArray() throws -> [JSONValue] {
    index += 1
    var array: [JSONValue] = []
    skipWhitespace()
    if index < bytes.count, bytes[index] == UInt8(ascii: "]") {
      index += 1
      return array
    }
    while true {
      skipWhitespace()
      array.append(try parseValue())
      skipWhitespace()
      guard index < bytes.count else { throw fail("Unterminated array") }
      if bytes[index] == UInt8(ascii: ",") {
        index += 1
        continue
      }
      guard bytes[index] == UInt8(ascii: "]") else { throw fail("Expected , or ]") }
      index += 1
      return array
    }
  }

  mutating func parseHex4() throws -> UInt32 {
    guard index + 4 <= bytes.count else { throw fail("Bad unicode escape") }
    var value: UInt32 = 0
    for _ in 0..<4 {
      let c = bytes[index]
      index += 1
      value <<= 4
      switch c {
      case UInt8(ascii: "0")...UInt8(ascii: "9"): value |= UInt32(c - UInt8(ascii: "0"))
      case UInt8(ascii: "a")...UInt8(ascii: "f"): value |= UInt32(c - UInt8(ascii: "a") + 10)
      case UInt8(ascii: "A")...UInt8(ascii: "F"): value |= UInt32(c - UInt8(ascii: "A") + 10)
      default: throw fail("Bad hex digit")
      }
    }
    return value
  }

  mutating func parseString() throws -> String {
    index += 1
    let start = index
    // Fast path: no escapes.
    while index < bytes.count, bytes[index] != UInt8(ascii: "\""), bytes[index] != UInt8(ascii: "\\") { index += 1 }
    guard index < bytes.count else { throw fail("Unterminated string") }
    if bytes[index] == UInt8(ascii: "\"") {
      let s = String(decoding: bytes[start..<index], as: UTF8.self)
      index += 1
      return s
    }
    var scalars = Array(bytes[start..<index])
    while true {
      guard index < bytes.count else { throw fail("Unterminated string") }
      let c = bytes[index]
      index += 1
      if c == UInt8(ascii: "\"") { break }
      if c != UInt8(ascii: "\\") {
        scalars.append(c)
        continue
      }
      guard index < bytes.count else { throw fail("Bad escape") }
      let e = bytes[index]
      index += 1
      switch e {
      case UInt8(ascii: "\""): scalars.append(0x22)
      case UInt8(ascii: "\\"): scalars.append(0x5C)
      case UInt8(ascii: "/"): scalars.append(0x2F)
      case UInt8(ascii: "b"): scalars.append(0x08)
      case UInt8(ascii: "f"): scalars.append(0x0C)
      case UInt8(ascii: "n"): scalars.append(0x0A)
      case UInt8(ascii: "r"): scalars.append(0x0D)
      case UInt8(ascii: "t"): scalars.append(0x09)
      case UInt8(ascii: "u"):
        var code = try parseHex4()
        if code >= 0xD800, code < 0xDC00, index + 6 <= bytes.count, bytes[index] == UInt8(ascii: "\\"), bytes[index + 1] == UInt8(ascii: "u") {
          index += 2
          let low = try parseHex4()
          code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
        }
        let scalar = Unicode.Scalar(code) ?? "\u{FFFD}"
        scalars.append(contentsOf: Array(String(scalar).utf8))
      default: throw fail("Bad escape")
      }
    }
    return String(decoding: scalars, as: UTF8.self)
  }

  mutating func parseNumber() throws -> Double {
    let start = index
    while index < bytes.count {
      let c = bytes[index]
      if (c >= UInt8(ascii: "0") && c <= UInt8(ascii: "9")) || c == UInt8(ascii: "-") || c == UInt8(ascii: "+") || c == UInt8(ascii: ".")
        || c == UInt8(ascii: "e") || c == UInt8(ascii: "E")
      {
        index += 1
      } else {
        break
      }
    }
    guard index > start, let n = Double(String(decoding: bytes[start..<index], as: UTF8.self)) else { throw fail("Bad number") }
    return n
  }
}
