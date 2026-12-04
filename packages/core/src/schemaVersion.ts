import type { AccessPlan } from "./access";

/**
 * How a client's schema relates to the server's (`db.$version`):
 * - `"current"`: the same schema.
 * - `"updateAvailable"`: the server is newer, but every model the client has is unchanged there (the server added
 *   models, or changed only models the client doesn't have). The client keeps syncing what it knows.
 * - `"reloadRequired"`: a model the client has changed or is gone on the server, or the server's rules make one of its
 *   models depend on a model it lacks. Rows are positional, so the client can't read them: it must load the new code.
 */
export type SchemaVersion = "current" | "updateAvailable" | "reloadRequired";

export interface SchemaIdentity {
  readonly schemaHash: string;
  /** Each model's hash (`ModelMeta.hash`); a server without them (before 0.6.4) can only be compared as a whole. */
  readonly modelHashes?: Readonly<Record<string, string>>;
}

export function schemaVersion(client: Required<SchemaIdentity>, server: SchemaIdentity, plan?: AccessPlan | null): SchemaVersion {
  if (server.schemaHash === client.schemaHash) return "current";
  if (!server.modelHashes) return "reloadRequired";
  for (const [model, hash] of Object.entries(client.modelHashes)) if (server.modelHashes[model] !== hash) return "reloadRequired";
  if (plan) {
    for (const [model, access] of Object.entries(plan.models)) {
      if (!(model in client.modelHashes)) continue;
      for (const term of [...access.read, ...Object.values(access.fields).flat()]) {
        for (const atom of term.atoms) if ((atom.t === "edge" || atom.t === "parent") && !(atom.model in client.modelHashes)) return "reloadRequired";
      }
    }
  }
  return "updateAvailable";
}
