import { resolveDefault, type ModelMeta } from "@clientdb/schema";
import type { RowData } from "./protocol";

/** Clock and id source. Injected so the core stays deterministic (tests and conformance vectors fix them). */
export interface ClientEnvironment {
  now(): number;
  newId(): string;
  /** The signed-in viewer's id, for `.viewer()` fields. */
  viewer?(): string | null;
}

export function toRowArray(meta: ModelMeta, data: RowData): unknown[] {
  const out = new Array<unknown>(meta.fieldNames.length);
  for (let i = 0; i < meta.fieldNames.length; i++) {
    const name = meta.fieldNames[i]!;
    if (!(name in data) || data[name] === undefined) throw new CoreError("Validation", `Missing field "${name}" for ${meta.name}`);
    out[i] = data[name];
  }
  return out;
}

export function toRowObject(meta: ModelMeta, row: readonly unknown[]): RowData {
  const out: RowData = {};
  for (let i = 0; i < meta.fieldNames.length; i++) out[meta.fieldNames[i]!] = row[i];
  return out;
}

/**
 * Completes an insert: `@updatedAt` fields and portable defaults (`now`, `uuid`, values), nullable fields
 * as null, and the id (new UUIDv7, or the `idFrom` fields joined with `|`). Unknown fields are refused.
 */
export function completeRow(meta: ModelMeta, input: RowData, environment: ClientEnvironment): RowData {
  for (const name of Object.keys(input)) if (!(name in meta.fields)) throw new CoreError("Validation", `Unknown field "${name}" on ${meta.name}`);
  const out: RowData = {};
  const now = environment.now();
  for (const name of meta.fieldNames) {
    if (name === "id") continue;
    const config = meta.fields[name]!;
    if (config.defaultKind === "viewer" && environment.viewer) {
      // Set from the signed-in viewer, never by the app (the server enforces the same value).
      const viewer = environment.viewer();
      if (viewer === null && !config.nullable) throw new CoreError("Validation", `"${name}" of ${meta.name} is set from the signed-in viewer, but no viewer is known yet`);
      out[name] = viewer;
    } else if (input[name] !== undefined) out[name] = input[name];
    else if (meta.updatedAtFields.includes(name)) out[name] = now;
    else if (config.hasDefault) out[name] = resolveDefault(config, environment);
    else if (config.nullable) out[name] = null;
    else throw new CoreError("Validation", `Missing required field "${name}" when creating ${meta.name}`);
  }
  const derived = meta.idFrom ? meta.idFrom.map((f) => String(out[f])).join("|") : null;
  if (derived !== null && input.id !== undefined && input.id !== derived) throw new CoreError("Validation", `${meta.name} id must be ${meta.idFrom!.join(" | ")}`);
  return { id: derived ?? (input.id as string | undefined) ?? environment.newId(), ...out };
}

export type CoreErrorCode = "Validation" | "Conflict" | "NotFound" | "Restrict" | "ReadOnly";

/** A local operation the core refuses before anything is sent. */
export class CoreError extends Error {
  constructor(
    readonly code: CoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}
