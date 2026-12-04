/// How a client's schema relates to the server's (`ClientDB.version`), as in the TypeScript client:
/// - `current`: the same schema.
/// - `updateAvailable`: the server is newer, but every model the client has is unchanged there. The client keeps syncing
///   what it knows.
/// - `reloadRequired`: a model the client has changed or is gone on the server, or the server's rules make one of its
///   models depend on a model it lacks. The client can't read its rows: it must update.
public enum SchemaVersion: String, Sendable, Hashable {
  case current
  case updateAvailable
  case reloadRequired
}

/// Compares the client's schema hash and model hashes with the server's (`modelHashes` is nil for a server before
/// 0.6.4, which can only be compared as a whole).
public func schemaVersion(clientSchemaHash: String, clientModelHashes: [String: String], serverSchemaHash: String, serverModelHashes: [String: String]?, plan: AccessPlan?) -> SchemaVersion {
  if serverSchemaHash == clientSchemaHash { return .current }
  guard let serverModelHashes else { return .reloadRequired }
  for (model, hash) in clientModelHashes where serverModelHashes[model] != hash { return .reloadRequired }
  if let plan {
    for (model, access) in plan.models where clientModelHashes[model] != nil {
      for term in access.read + access.fields.values.flatMap({ $0 }) {
        for atom in term.atoms {
          switch atom {
          case .edge(_, _, let target), .parent(_, _, let target, _):
            if clientModelHashes[target] == nil { return .reloadRequired }
          default:
            continue
          }
        }
      }
    }
  }
  return .updateAvailable
}

extension Schema {
  /// This client's hash of each model it syncs (`Hello.modelHashes`).
  public var syncedModelHashes: [String: String] {
    Dictionary(uniqueKeysWithValues: models.filter { !$0.serverOnly }.map { ($0.name, $0.hash) })
  }
}
