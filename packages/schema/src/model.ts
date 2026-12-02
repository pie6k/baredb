import { Field, t, type AnyField } from "./fields";

/**
 * `"partial"`: rows load per parent, the first time a parent's collection is read. Every foreign key of the
 * model's relations is a load key (`todo.comments` loads by `todoId`, `user.comments` by `authorId`).
 */
export type LoadStrategy = "eager:critical" | "eager" | "lazy" | "onDemand" | "local" | "partial";

export interface ArchivableOptions {
  /** How long archived rows are kept on the server before the purge job hard-deletes them. */
  readonly retain: "forever" | `${number}d`;
}

export interface ModelOptions<F> {
  readonly load?: LoadStrategy;
  readonly indexes?: readonly (readonly (keyof F & string)[])[];
  readonly archivable?: ArchivableOptions;
  /** Server-only models never sync to clients. */
  readonly sync?: boolean;
  /**
   * When the stored primary key is not a single `id` column (composite or differently named keys), `id` is
   * derived from these fields, joined with `|`.
   */
  readonly idFrom?: readonly (keyof F & string)[];
  /** Fields set to the current time on every write (Prisma `@updatedAt`). */
  readonly updatedAt?: readonly (keyof F & string)[];
}

export type ArchiveFields = {
  archivedAt: Field<number, true, true>;
  archivedBy: Field<string, true, true>;
};

export type FieldsWithArchive<F, O> = O extends { archivable: ArchivableOptions } ? F & ArchiveFields : F;

export interface ModelDef<Name extends string = string, F extends Record<string, AnyField> = Record<string, AnyField>> {
  readonly kind: "model";
  readonly name: Name;
  readonly fields: F;
  readonly options: ModelOptions<Record<string, AnyField>>;
}

export type AnyModel = ModelDef<string, Record<string, AnyField>>;

export function model<
  const Name extends string,
  F extends { id: Field<string, false, true> } & Record<string, AnyField>,
  const O extends ModelOptions<F> = {},
>(name: Name, fields: F, options?: O): ModelDef<Name, FieldsWithArchive<F, O>> {
  const allFields: Record<string, AnyField> = { ...fields };
  if (options?.archivable) {
    allFields.archivedAt = t.timestamp().nullable().default(null as never);
    allFields.archivedBy = t.uuid().nullable().default(null as never);
  }
  const load: unknown = options?.load;
  if (typeof load === "object" && load !== null) {
    throw new Error(`Model "${name}": \`load: { partial: [...] }\` was replaced by \`load: "partial"\` (every relation's foreign key is a load key)`);
  }
  if (!("id" in allFields) || allFields.id!.config.kind !== "id") {
    throw new Error(`Model "${name}" must declare "id: t.id()"`);
  }
  return { kind: "model", name, fields: allFields as never, options: (options ?? {}) as never };
}
