import { Field, t, type AnyField } from "./fields";

/**
 * `"partial"`: rows load per parent, the first time a parent's collection is read. Every foreign key of the
 * model's relations is a load key (`todo.comments` loads by `todoId`, `user.comments` by `authorId`).
 */
export type LoadStrategy = "eager:critical" | "eager" | "lazy" | "partial";

export interface ModelOptions<F> {
  readonly load?: LoadStrategy;
  readonly indexes?: readonly (readonly (keyof F & string)[])[];
  /** Adds `archivedAt` and `archivedBy` and enables `archive()` / `unarchive()`. Archived rows are kept. */
  readonly archivable?: boolean;
  /**
   * Never synced: no rules needed, writes from clients are refused, and the model and its relations are left
   * out of client types. Rules can still read it (e.g. a membership table that decides access).
   */
  readonly serverOnly?: boolean;
  /**
   * When the stored primary key is not a single `id` column (composite or differently named keys), `id` is
   * derived from these fields, joined with `|`.
   */
  readonly idFrom?: readonly (keyof F & string)[];
}

export type ArchiveFields = {
  archivedAt: Field<number, true, true>;
  archivedBy: Field<string, true, true>;
};

export type FieldsWithArchive<F, O> = O extends { archivable: true } ? F & ArchiveFields : F;

/** Every model has `id: t.id()`; declaring it is optional. */
export type FieldsWithId<F> = "id" extends keyof F ? F : { id: Field<string, false, true> } & F;

export interface ModelDef<Name extends string = string, F extends Record<string, AnyField> = Record<string, AnyField>, ServerOnly extends boolean = boolean> {
  readonly kind: "model";
  readonly name: Name;
  readonly fields: F;
  readonly serverOnly: ServerOnly;
  readonly options: ModelOptions<Record<string, AnyField>>;
}

export type AnyModel = ModelDef<string, Record<string, AnyField>, boolean>;

export function model<
  const Name extends string,
  F extends { id?: Field<string, false, true> } & Record<string, AnyField>,
  const O extends ModelOptions<F> = {},
>(name: Name, fields: F, options?: O): ModelDef<Name, FieldsWithArchive<FieldsWithId<F>, O>, O extends { serverOnly: true } ? true : false> {
  const allFields: Record<string, AnyField> = { id: t.id(), ...fields };
  if (options?.archivable !== undefined && typeof options.archivable !== "boolean") {
    throw new Error(`Model "${name}": archivable takes true or false (archived rows are kept; there is no retention setting)`);
  }
  if (options?.archivable) {
    allFields.archivedAt = t.timestamp().nullable().default(null as never);
    allFields.archivedBy = t.uuid().nullable().default(null as never);
  }
  const load: unknown = options?.load;
  if (typeof load === "object" && load !== null) {
    throw new Error(`Model "${name}": \`load: { partial: [...] }\` was replaced by \`load: "partial"\` (every relation's foreign key is a load key)`);
  }
  if (load === "onDemand") throw new Error(`Model "${name}": \`load: "onDemand"\` was removed; use \`load: "lazy"\` (they behaved the same)`);
  if (load === "local") throw new Error(`Model "${name}": \`load: "local"\` was removed; use \`serverOnly: true\` for models that never reach clients`);
  if ((options as { updatedAt?: unknown } | undefined)?.updatedAt !== undefined) {
    throw new Error(`Model "${name}": the \`updatedAt\` model option was replaced by the field modifier: \`updatedAt: t.timestamp().updatedAt()\``);
  }
  if ((options as { sync?: unknown } | undefined)?.sync !== undefined) {
    throw new Error(`Model "${name}": \`sync: false\` was replaced by \`serverOnly: true\``);
  }
  if (!("id" in allFields) || allFields.id!.config.kind !== "id") {
    throw new Error(`Model "${name}": "id" must be t.id() (or left out; every model gets one)`);
  }
  return { kind: "model", name, fields: allFields as never, serverOnly: (options?.serverOnly === true) as never, options: (options ?? {}) as never };
}
