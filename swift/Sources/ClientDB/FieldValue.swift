import ClientDBCore
import Foundation

/// A Swift type stored in a row field. Decoding is lenient: rows come from a server that validated them
/// against the same schema (the schema hash guarantees it), so a mismatch falls back to a neutral value.
public protocol FieldValue: Equatable, Sendable {
  init(json: JSONValue)
  var json: JSONValue { get }
}

extension String: FieldValue {
  public init(json: JSONValue) { self = json.stringValue ?? (json.isNull ? "" : json.jsString) }
  public var json: JSONValue { .string(self) }
}

extension Double: FieldValue {
  public init(json: JSONValue) { self = json.doubleValue ?? 0 }
  public var json: JSONValue { .number(self) }
}

extension Int: FieldValue {
  public init(json: JSONValue) { self = json.doubleValue.map { Int($0) } ?? 0 }
  public var json: JSONValue { .number(Double(self)) }
}

extension Bool: FieldValue {
  public init(json: JSONValue) { self = json.boolValue ?? false }
  public var json: JSONValue { .bool(self) }
}

/// Timestamps travel as epoch milliseconds.
extension Date: FieldValue {
  public init(json: JSONValue) { self = Date(timeIntervalSince1970: (json.doubleValue ?? 0) / 1000) }
  public var json: JSONValue { .number((timeIntervalSince1970 * 1000).rounded()) }
}

extension JSONValue: FieldValue {
  public init(json: JSONValue) { self = json }
  public var json: JSONValue { self }
}

extension Optional: FieldValue where Wrapped: FieldValue {
  public init(json: JSONValue) { self = json.isNull ? nil : Wrapped(json: json) }
  public var json: JSONValue { map(\.json) ?? .null }
}

/// Generated schema enums (`enum Role: String, FieldEnum`).
public protocol FieldEnum: FieldValue, RawRepresentable, CaseIterable where RawValue == String {}

extension FieldEnum {
  public init(json: JSONValue) { self = Self(rawValue: json.stringValue ?? "") ?? Self.allCases.first! }
  public var json: JSONValue { .string(rawValue) }
}

extension JSONValue {
  /// Decodes a field value (used by generated code).
  @inlinable public func decode<V: FieldValue>(_: V.Type = V.self) -> V { V(json: self) }
}
