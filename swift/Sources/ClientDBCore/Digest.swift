import Foundation

/// Revalidation digests (`spec/protocol.md`, "Revalidation"): the XOR of a 64-bit FNV-1a hash per row of `model`, `id`
/// and the row's canonical encoding (values in field order as a JSON array, object keys sorted, hidden restricted
/// fields as `~`), so it doesn't depend on row order.
public struct Digest {
  private var value: UInt64 = 0

  public static let empty = "0000000000000000"

  public init() {}

  public mutating func add(model: String, id: String, encoded: String) {
    value ^= fnv1a64("\(model)\u{0}\(id)\u{0}\(encoded)")
  }

  public var description: String {
    let hex = String(value, radix: 16)
    return String(repeating: "0", count: 16 - hex.count) + hex
  }
}

/// The canonical encoding of a row's fields; `hidden` names the restricted fields the viewer can't read.
public func canonicalRow(_ fieldNames: [String], _ row: [JSONValue], hidden: [String]?) -> String {
  var parts: [String] = []
  for (index, name) in fieldNames.enumerated() {
    parts.append(hidden?.contains(name) == true ? "~" : canonical(index < row.count ? row[index] : .null))
  }
  return "[\(parts.joined(separator: ","))]"
}

private func canonical(_ value: JSONValue) -> String {
  switch value {
  case .array(let items): return "[\(items.map(canonical).joined(separator: ","))]"
  case .object(let object):
    let keys = object.keys.sorted { $0.jsLess($1) }
    return "{\(keys.map { "\(JSONValue.string($0).serialized()):\(canonical(object[$0]!))" }.joined(separator: ","))}"
  default: return value.serialized()
  }
}

private func fnv1a64(_ text: String) -> UInt64 {
  var hash: UInt64 = 0xcbf2_9ce4_8422_2325
  for byte in text.utf8 {
    hash ^= UInt64(byte)
    hash = hash &* 0x0000_0100_0000_01b3
  }
  return hash
}

/// A hash of an interest set that doesn't depend on order (`PullRequest.interestHash`): the address count, then the
/// sums mod 2^32 of two FNV-1a hashes (different offset bases) of each address's UTF-16 code units, in hex.
public func interestHash(_ addresses: some Sequence<String>) -> String {
  var count = 0
  var first: UInt32 = 0
  var second: UInt32 = 0
  for address in addresses {
    var a: UInt32 = 0x811c_9dc5
    var b: UInt32 = 0x050c_5d1f
    for unit in address.utf16 {
      a = (a ^ UInt32(unit)) &* 0x0100_0193
      b = (b ^ UInt32(unit)) &* 0x0100_0193
    }
    first = first &+ a
    second = second &+ b
    count += 1
  }
  func hex(_ value: UInt32) -> String {
    let digits = String(value, radix: 16)
    return String(repeating: "0", count: 8 - digits.count) + digits
  }
  return "\(count).\(hex(first))\(hex(second))"
}
