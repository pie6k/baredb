import type { SchemaManifest } from "@clientdb/schema";
import type { AccessPlan } from "./access";

/**
 * How a client's schema relates to the server's (`meta.compatibility`, `db.$version`):
 * - `"current"`: the same schema.
 * - `"updateAvailable"`: every model the client has is unchanged on the server (the server added models, or changed
 *   only models the client doesn't have). The client keeps syncing what it knows.
 * - `"reloadRequired"`: a model the client has changed or is gone on the server, or the server's rules make one of its
 *   models depend on a model it lacks. Rows are positional, so the client can't read them: it must load the new code.
 */
export type SchemaCompatibility = "current" | "updateAvailable" | "reloadRequired";

/** The client's manifest against the server's, under the server's access plan. */
export function schemaCompatibility(client: SchemaManifest, server: SchemaManifest, plan: AccessPlan): SchemaCompatibility {
  const clientModels = Object.keys(client);
  if (clientModels.length === Object.keys(server).length && clientModels.every((model) => server[model] === client[model])) return "current";
  if (clientModels.some((model) => server[model] !== client[model])) return "reloadRequired";
  for (const [model, access] of Object.entries(plan.models)) {
    if (!(model in client)) continue;
    for (const term of [...access.read, ...Object.values(access.fields).flat()]) {
      for (const atom of term.atoms) if ((atom.type === "edge" || atom.type === "parent") && !(atom.model in client)) return "reloadRequired";
    }
  }
  return "updateAvailable";
}

/** The models of the server's manifest a client with `client` reads: those whose hash it shares. */
export function sharedModels(client: SchemaManifest, server: SchemaManifest): ReadonlySet<string> {
  return new Set(Object.keys(server).filter((model) => client[model] === server[model]));
}
