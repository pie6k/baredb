/// How a client's schema relates to the server's (`ClientDB.version`), as the server computes it (`meta`, the
/// WebSocket `hello`):
/// - `current`: the same schema.
/// - `updateAvailable`: every model the client has is unchanged on the server. The client keeps syncing what it knows.
/// - `reloadRequired`: a model the client has changed or is gone on the server, or the server's rules make one of its
///   models depend on a model it lacks. The client can't read its rows: it must update.
public enum SchemaCompatibility: String, Sendable, Hashable {
  case current
  case updateAvailable
  case reloadRequired
}

/// The schema the server serves (its id) and how the client's compares.
public struct SchemaState: Sendable, Hashable {
  public let schema: String
  public let compatibility: SchemaCompatibility

  public init(schema: String, compatibility: SchemaCompatibility) {
    self.schema = schema
    self.compatibility = compatibility
  }

  init(json: JSONValue) {
    schema = json["schema"]?.stringValue ?? ""
    compatibility = json["compatibility"]?.stringValue.flatMap(SchemaCompatibility.init(rawValue:)) ?? .reloadRequired
  }
}

/// A manifest's schema id: the first 32 hex digits of the SHA-256 of its canonical JSON (keys sorted, no spaces), as
/// `spec/schema-ids.json` lists.
public func schemaId(of manifest: [String: String]) -> String {
  let canonical = JSONValue.object(JSONObject(manifest.keys.sorted { $0.jsLess($1) }.map { ($0, .string(manifest[$0]!)) })).serialized()
  return String(sha256Hex(Array(canonical.utf8)).prefix(32))
}

extension Schema {
  /// Each model this client syncs, with its hash: what `POST …/schema` registers.
  public var manifest: [String: String] {
    Dictionary(uniqueKeysWithValues: models.filter { !$0.serverOnly }.map { ($0.name, $0.hash) })
  }

  /// The schema id every request names (`ClientDB-Schema`, the WebSocket `hello`'s `schema`).
  public var id: String { schemaId(of: manifest) }
}

private let roundConstants: [UInt32] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
  0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

/// SHA-256 in hex: dependency-free, so schema ids are computed the same on every platform (Linux has no CryptoKit).
func sha256Hex(_ message: [UInt8]) -> String {
  var bytes = message
  let bitLength = UInt64(message.count) * 8
  bytes.append(0x80)
  while bytes.count % 64 != 56 { bytes.append(0) }
  for shift in stride(from: 56, through: 0, by: -8) { bytes.append(UInt8(truncatingIfNeeded: bitLength >> UInt64(shift))) }
  var hash: [UInt32] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  var w = [UInt32](repeating: 0, count: 64)
  func rotate(_ x: UInt32, _ n: UInt32) -> UInt32 { (x >> n) | (x << (32 - n)) }
  for chunk in stride(from: 0, to: bytes.count, by: 64) {
    for i in 0..<16 {
      let o = chunk + i * 4
      w[i] = UInt32(bytes[o]) << 24 | UInt32(bytes[o + 1]) << 16 | UInt32(bytes[o + 2]) << 8 | UInt32(bytes[o + 3])
    }
    for i in 16..<64 {
      let s0 = rotate(w[i - 15], 7) ^ rotate(w[i - 15], 18) ^ (w[i - 15] >> 3)
      let s1 = rotate(w[i - 2], 17) ^ rotate(w[i - 2], 19) ^ (w[i - 2] >> 10)
      w[i] = w[i - 16] &+ s0 &+ w[i - 7] &+ s1
    }
    var (a, b, c, d, e, f, g, h) = (hash[0], hash[1], hash[2], hash[3], hash[4], hash[5], hash[6], hash[7])
    for i in 0..<64 {
      let t1 = h &+ (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) &+ ((e & f) ^ (~e & g)) &+ roundConstants[i] &+ w[i]
      let t2 = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) &+ ((a & b) ^ (a & c) ^ (b & c))
      (h, g, f, e, d, c, b, a) = (g, f, e, d &+ t1, c, b, a, t1 &+ t2)
    }
    hash[0] = hash[0] &+ a
    hash[1] = hash[1] &+ b
    hash[2] = hash[2] &+ c
    hash[3] = hash[3] &+ d
    hash[4] = hash[4] &+ e
    hash[5] = hash[5] &+ f
    hash[6] = hash[6] &+ g
    hash[7] = hash[7] &+ h
  }
  return hash.map { word in
    let hex = String(word, radix: 16)
    return String(repeating: "0", count: 8 - hex.count) + hex
  }.joined()
}
