import { Field, implicitId, t, type AnyField, type FieldIsUnique } from "./fields";
import { BelongsTo, type AnyBelongsTo, type KeyColumn, type RelationConfig } from "./relations";

/**
 * When rows reach a device. `"eager"`: when the client starts, every row the session may read. `"lazy"` (the
 * default): when something reads them, by `id`, by a unique field or by a foreign key (`todo.comments` loads the
 * comments of one todo), or the whole model when a read names none of those.
 */
export type LoadMode = "eager" | "lazy";

export interface ModelOptions<F> {
  readonly load?: LoadMode;
  readonly indexes?: readonly (readonly (keyof F & string)[])[];
  /**
   * Keys of several fields that identify one row, as the database's unique indexes do: `unique: [["teamId", "nameKey"]]`.
   * A single field is unique with `.unique()`. Refusals of a duplicate name the key (see `defineMessages`).
   */
  readonly unique?: readonly (readonly (keyof F & string)[])[];
  /**
   * Adds `archivedAt` and `archivedBy` and enables `archive()` / `unarchive()`. Archived rows are kept until the
   * engine's `retention.archived` deletes them.
   */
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

/**
 * What a model is written with: fields, and relations declared with `t.belongsTo`. Constrained structurally
 * (`__relation`), never by `BelongsTo` itself: a wide `BelongsTo` here would become the expected type of every
 * `t.belongsTo(…)` call and widen its inferred key and flags.
 */
export type ModelShape = Record<string, AnyField | { readonly __relation: unknown }>;

/** The stored columns of a model as written: its fields, with each relation replaced by its key column, in place. */
export type Columns<D> = {
  [K in keyof D & string as ColumnName<K, D[K]>]: D[K] extends BelongsTo<any, any, any, infer Nullable, any, any> ? Field<string, Nullable, false> : D[K];
};

/** A separate alias: written inline in `as`, the conditional makes `keyof Columns<{}>` a string index. */
type ColumnName<K extends string, V> = V extends BelongsTo<any, any, infer Key, any, any, any> ? KeyColumn<K, Key> : K;

/** Mistakes visible in one model, reported on the offending property. */
type ModelCheck<D> = {
  [K in keyof D & string]: D[K] extends BelongsTo<any, any, infer Key, infer Nullable, infer Delete, any>
    ? KeyColumn<K, Key> extends keyof D
      ? `"${KeyColumn<K, Key>}" is the key column of "${K}": remove it, or pass another foreignKey`
      : [Delete, Nullable] extends ["setNull", false]
        ? `onDelete "setNull" needs .nullable()`
        : unknown
    : K extends "id"
      ? D[K] extends { readonly __id: true }
        ? unknown
        : "declare the id with .id(), e.g. id: t.uuid().id()"
      : D[K] extends { readonly __id: true }
        ? ".id() only goes on the field named id"
        : unknown;
};

export type ArchiveFields = {
  archivedAt: Field<number, true, true>;
  archivedBy: Field<string, true, true>;
};

export type FieldsWithArchive<F, O> = O extends { archivable: true } ? F & ArchiveFields : F;

/** Every model has `id`; declaring it is optional. */
export type FieldsWithId<F> = "id" extends keyof F ? F : { id: Field<string, false, true> } & F;

/** A relation of a model, with its key column resolved. */
export interface ModelRelation {
  readonly name: string;
  readonly key: string;
  readonly config: RelationConfig;
}

/** A model as `model()` returns it; it gets its name from its key in `createSchema({ … })`. */
export interface Model<D = ModelShape, O = ModelOptions<Record<string, AnyField>>> {
  readonly kind: "model";
  /** The fields and relations as written. */
  readonly declared: D;
  readonly options: O;
  /** Stored columns in wire order: `id`, then the fields as written (a relation's key column in its place), then archive fields. */
  readonly columns: Readonly<Record<string, AnyField>>;
  readonly relations: readonly ModelRelation[];
}

export type AnyModelInput = Model<ModelShape, ModelOptions<any>>;

/** The column fields of a model (`id`, key columns and archive fields included). */
export type ModelFields<M> = M extends Model<infer D, infer O> ? FieldsWithArchive<FieldsWithId<Columns<D>>, O> : never;
export type ModelServerOnly<M> = M extends Model<any, infer O> ? (O extends { serverOnly: true } ? true : false) : never;

/** A unique key as one string: its fields, in order, joined with commas (`"teamId,nameKey"`). */
export type UniqueKeyName<K> = K extends readonly [infer First extends string, ...infer Rest] ? (Rest extends readonly [] ? First : `${First},${UniqueKeyName<Rest>}`) : K extends readonly string[] ? string : never;

/** A model's unique keys: its `.unique()` fields, and the `unique` option's keys. */
export type ModelUniqueKeys<M> = M extends Model<any, infer O>
  ? { [F in keyof ModelFields<M>]: FieldIsUnique<ModelFields<M>[F]> extends true ? F : never }[keyof ModelFields<M>] & string | (O extends { readonly unique: readonly (infer K)[] } ? UniqueKeyName<K> : never)
  : never;

/** A model inside a schema, under its name. */
export interface ModelDef<
  Name extends string = string,
  F extends Record<string, AnyField> = Record<string, AnyField>,
  ServerOnly extends boolean = boolean,
  Declared = ModelShape,
  UniqueKeys extends string = string,
> {
  readonly kind: "model";
  readonly name: Name;
  readonly fields: F;
  readonly serverOnly: ServerOnly;
  readonly options: ModelOptions<Record<string, AnyField>>;
  /** The fields and relations as written (client and permission types map over it, keeping each property's declaration). */
  readonly declared: Declared;
  /** Types only: the model's unique keys (see `UniqueKeyName`). */
  readonly __uniqueKeys?: UniqueKeys;
}

export type AnyModel = ModelDef<string, Record<string, AnyField>, boolean, any, string>;

/**
 * A model: its fields and its relations to other models, which are named by their key in `createSchema`.
 * (`NoInfer` in the return type: inside `createSchema({ … })` the expected model type must not become an
 * inference source for the shape or the options.)
 *
 * ```ts
 * export const todo = model({
 *   author: t.belongsTo("user", { inverse: "todos" }),
 *   title: t.string(),
 * });
 * ```
 */
export function model<D extends ModelShape, const O extends ModelOptions<FieldsWithId<Columns<D>>> = {}>(fields: D & ModelCheck<D>, options?: O): Model<NoInfer<D>, NoInfer<O>> {
  const declared = fields as D;
  const columns: Record<string, AnyField> = { id: implicitId() };
  const relations: ModelRelation[] = [];
  for (const [name, value] of Object.entries(declared as Record<string, AnyField | AnyBelongsTo>)) {
    if (!(value instanceof BelongsTo)) {
      if (name in columns && name !== "id") throw new Error(`model(): "${name}" is also the key column of a relation`);
      if (name === "id" && value.config.kind !== "id") throw new Error(`model(): declare the id with .id(), e.g. id: t.uuid().id()`);
      if (name !== "id" && value.config.kind === "id") throw new Error(`model(): "${name}": .id() only goes on the field named id`);
      if (name === "id" && value.config.restricted) throw new Error(`model(): the id can't be restricted`);
      if (value.config.generated && value.config.hasDefault) throw new Error(`model(): "${name}" is generated by the database, so it can't have a default`);
      columns[name] = value;
      continue;
    }
    const { config } = value;
    const key = config.foreignKey ?? `${name}Id`;
    if (key in declared || key in columns) throw new Error(`model(): "${key}" is the key column of "${name}": remove it, or pass another foreignKey`);
    if (config.onDelete !== undefined && config.onDelete !== "restrict" && config.onDelete !== "setNull" && config.onDelete !== "cascade") {
      throw new Error(`model(): "${name}" takes onDelete "restrict", "setNull" or "cascade"`);
    }
    if (config.onDelete === "setNull" && !config.nullable) throw new Error(`model(): "${name}" has onDelete: "setNull" but isn't nullable`);
    columns[key] = config.nullable ? t.uuid().nullable() : t.uuid();
    relations.push({ name, key, config });
  }
  if (options?.load !== undefined && options.load !== "eager" && options.load !== "lazy") throw new Error(`model(): load takes "eager" or "lazy"`);
  if (options?.archivable !== undefined && typeof options.archivable !== "boolean") {
    throw new Error(`model(): archivable takes true or false`);
  }
  if (options?.archivable) {
    columns.archivedAt = t.timestamp().nullable().default(null as never);
    columns.archivedBy = t.uuid().nullable().default(null as never);
  }
  return { kind: "model", declared, options: (options ?? {}) as O, columns, relations };
}
