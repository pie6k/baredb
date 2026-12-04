import type { AnySchema, ClientModelNames, UniqueKeysOf } from "@clientdb/schema";

/** The refusals a person can be told about, and the codes they arrive with on the device. */
export type WordedRefusalCode = "Forbidden" | "Conflict" | "Validation" | "NotFound";

/** The write operations a rule refuses, as `forbidden` names them (`unarchive` is `archive`'s rule). */
export type RefusedOperation = "create" | "update" | "delete" | "archive";

/**
 * What a device is told when the server refuses its change, in the app's words (`createEngine({ messages })`).
 * Every entry is optional; what no entry covers keeps clientdb's own wording.
 */
export interface EngineMessages<S extends AnySchema> {
  /** A duplicate of a unique key, by model and key (its fields joined with commas, as declared): `tag: { "teamId,nameKey": "…" }`. */
  readonly conflict?: { readonly [M in ClientModelNames<S>]?: { readonly [K in UniqueKeysOf<S, M>]?: string } };
  /** A rule that refused, by model and operation: `tag: { update: "Only admins and the tag's creator can rename it." }`. */
  readonly forbidden?: { readonly [M in ClientModelNames<S>]?: { readonly [O in RefusedOperation]?: string } };
  /** Whatever the entries above don't name, by code. `Validation` also covers changes the server failed to apply. */
  readonly fallback?: { readonly [C in WordedRefusalCode]?: string };
}

/**
 * The app's wording of refusals, checked against the schema: models, each model's unique keys and the operations are
 * typed, and a name that doesn't exist fails when the engine module loads.
 *
 * ```ts
 * export const syncMessages = defineMessages(syncSchema, {
 *   conflict: { tag: { "teamId,nameKey": "Your team already has a tag with this name." } },
 *   forbidden: { tag: { update: "Only admins and the tag's creator can rename it." } },
 *   fallback: { Forbidden: "You don't have permission to do that." },
 * });
 * ```
 */
export function defineMessages<S extends AnySchema>(schema: S, messages: EngineMessages<NoInfer<S>>): EngineMessages<S> {
  const models = schema.meta as Readonly<Record<string, { readonly serverOnly: boolean; readonly uniqueKeys: readonly (readonly string[])[] }>>;
  const model = (section: string, name: string) => {
    const meta = Object.hasOwn(models, name) ? models[name] : undefined;
    if (!meta || meta.serverOnly) throw new Error(`defineMessages: ${section}.${name}: "${name}" isn't a model clients write`);
    return meta;
  };
  for (const [name, keys] of Object.entries(messages.conflict ?? {})) {
    const meta = model("conflict", name);
    const declared = meta.uniqueKeys.map((key) => key.join(","));
    for (const key of Object.keys(keys ?? {})) {
      if (!declared.includes(key)) throw new Error(`defineMessages: conflict.${name}: "${key}" isn't a unique key of ${name} (unique keys: ${declared.map((each) => `"${each}"`).join(", ") || "none"})`);
    }
  }
  for (const [name, operations] of Object.entries(messages.forbidden ?? {})) {
    model("forbidden", name);
    for (const operation of Object.keys(operations ?? {})) {
      if (!["create", "update", "delete", "archive"].includes(operation)) throw new Error(`defineMessages: forbidden.${name}: "${operation}" isn't an operation (create, update, delete, archive)`);
    }
  }
  for (const code of Object.keys(messages.fallback ?? {})) {
    if (!["Forbidden", "Conflict", "Validation", "NotFound"].includes(code)) throw new Error(`defineMessages: fallback: "${code}" isn't a refusal code (Forbidden, Conflict, Validation, NotFound)`);
  }
  return messages as EngineMessages<S>;
}

/**
 * Refuses a client's transaction with a message for people, from `beforeCommit` (or anything it calls): nothing of the
 * transaction commits, and the device gets `code` and `message` as they are.
 *
 * ```ts
 * if (activeSlots > 20) throw new TransactionRejected("Validation", "A request can have at most 20 slots.");
 * ```
 */
export class TransactionRejected extends Error {
  override readonly name = "TransactionRejected";
  constructor(
    readonly code: WordedRefusalCode,
    message: string,
  ) {
    super(message);
  }
}
