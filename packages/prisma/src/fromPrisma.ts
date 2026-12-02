import { model, schema, t, withStorage, type AnyField, type AnyModel, type Edge, type Field, type LoadStrategy, type ModelDef, type OnDelete, type Schema } from "@baredb/schema";
import type { PrismaDatamodel, PrismaField, PrismaModel } from "./dmmf";
import { idFromOf, isEngineModel, modelKey } from "./keys";
import { prismaMapping } from "./mapping";

export { idFromOf, modelKey };

/* ------------------------------------------------------------------------------------------------
 * Types: the baredb schema inferred from the `as const` datamodel
 * ---------------------------------------------------------------------------------------------- */

type ModelsOf<D extends PrismaDatamodel> = D["models"][number];
type ModelNamed<D extends PrismaDatamodel, N> = Extract<ModelsOf<D>, { readonly name: N }>;
type EngineTable = `baredb_${string}`;

/** App models (the engine's own Prisma models are never synced). */
export type PrismaModelName<D extends PrismaDatamodel> = Exclude<ModelsOf<D>, { readonly dbName: EngineTable }>["name"];

type ScalarFields<M extends PrismaModel> = Extract<M["fields"][number], { readonly kind: "scalar" | "enum" }>;
type FkRelations<M extends PrismaModel> = Extract<M["fields"][number], { readonly kind: "object"; readonly relationFromFields: readonly [string] }>;

type ScalarKey<D extends PrismaDatamodel> = { [N in PrismaModelName<D>]: `${N}.${ScalarFields<ModelNamed<D, N>>["name"]}` }[PrismaModelName<D>];

type OwnedKey<D extends PrismaDatamodel> = { [N in PrismaModelName<D>]: `${N}.${FkRelations<ModelNamed<D, N>>["name"]}` }[PrismaModelName<D>];

export interface FromPrismaOptions<D extends PrismaDatamodel> {
  /** Models that never sync (auth sessions, secrets, server-side queues). */
  readonly exclude?: readonly PrismaModelName<D>[];
  /** Fields that never sync (token hashes, secrets). Omitted columns keep their database defaults on insert. */
  readonly omit?: { readonly [N in PrismaModelName<D>]?: readonly ScalarFields<ModelNamed<D, N>>["name"][] };
  /**
   * Relations (`"Model.relationField"`) whose children belong to the parent: deleted with it client-side
   * and, unless the permission rules say otherwise, readable exactly when the parent is.
   */
  readonly owned?: readonly OwnedKey<D>[];
  readonly load?: { readonly [N in PrismaModelName<D>]?: LoadStrategy };
  /**
   * Fields (`"Model.field"`) holding the signed-in viewer's id, e.g. `"Todo.authorId"`: left out of client
   * `create` input and filled from the viewer (see `t.uuid().viewer()`). Pair them with
   * `enforce: { authorId: $.viewer.id }` in the rules.
   */
  readonly viewerFields?: readonly ScalarKey<D>[];
}

type ExcludedOf<O> = O extends { readonly exclude: readonly (infer X)[] } ? X : never;
type OmittedOf<O, N> = O extends { readonly omit: infer Om } ? (N extends keyof Om ? (Om[N] extends readonly (infer F)[] | undefined ? F : never) : never) : never;
type OwnedOf<O> = O extends { readonly owned: readonly (infer X)[] } ? X : never;
type Kept<D extends PrismaDatamodel, O> = Exclude<PrismaModelName<D>, ExcludedOf<O>>;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type EnumValues<D extends PrismaDatamodel, N> = Extract<D["enums"][number], { readonly name: N }>["values"][number]["name"];
type ScalarType<D extends PrismaDatamodel, F extends PrismaField> = F["kind"] extends "enum"
  ? EnumValues<D, F["type"]>
  : F["type"] extends "String" | "Decimal"
    ? string
    : F["type"] extends "Int" | "Float" | "BigInt" | "DateTime"
      ? number
      : F["type"] extends "Boolean"
        ? boolean
        : F["type"] extends "Json"
          ? JsonValue
          : never;

type FieldFor<D extends PrismaDatamodel, F extends PrismaField> = Field<
  F["isList"] extends true ? ScalarType<D, F>[] : ScalarType<D, F>,
  F["isRequired"] extends true ? false : true,
  F["hasDefaultValue"] extends true ? true : F["isUpdatedAt"] extends true ? true : false
>;

type FieldsFor<D extends PrismaDatamodel, M extends PrismaModel, Omitted, ViewerFields> = {
  [F in Exclude<ScalarFields<M>, { readonly name: Omitted | "id" }> as F["name"]]: F["name"] extends ViewerFields
    ? Field<ScalarType<D, F>, F["isRequired"] extends true ? false : true, true, true>
    : FieldFor<D, F>;
} & { id: Field<string, false, true> };

type ViewerFieldsOf<O, N extends string> = O extends { readonly viewerFields: readonly (infer X)[] } ? (X extends `${N}.${infer F}` ? F : never) : never;

type ModelsFor<D extends PrismaDatamodel, O> = {
  [N in Kept<D, O> as Uncapitalize<N>]: ModelDef<Uncapitalize<N>, FieldsFor<D, ModelNamed<D, N>, OmittedOf<O, N>, ViewerFieldsOf<O, N>>>;
};

type BackRelation<D extends PrismaDatamodel, R extends PrismaField> = Extract<
  ModelNamed<D, R["type"]>["fields"][number],
  { readonly kind: "object"; readonly relationName: R["relationName"]; readonly relationFromFields: readonly [] }
>["name"];

type FkNullable<M extends PrismaModel, Fk> = Extract<M["fields"][number], { readonly name: Fk }>["isRequired"] extends true ? false : true;

type EdgeFor<D extends PrismaDatamodel, O, N extends string, R> = R extends PrismaField
  ? R["type"] extends Kept<D, O>
    ? Edge<
        Uncapitalize<N>,
        NonNullable<R["relationFromFields"]>[0],
        Uncapitalize<R["type"]>,
        R["name"],
        BackRelation<D, R>,
        FkNullable<ModelNamed<D, N>, NonNullable<R["relationFromFields"]>[0]>,
        `${N}.${R["name"]}` extends OwnedOf<O> ? true : false
      >
    : never
  : never;

type EdgesFor<D extends PrismaDatamodel, O> = { [N in Kept<D, O>]: EdgeFor<D, O, N, FkRelations<ModelNamed<D, N>>> }[Kept<D, O>];

export type PrismaSchema<D extends PrismaDatamodel, O = {}> = Schema<ModelsFor<D, O>, readonly EdgesFor<D, O>[]>;

/* ------------------------------------------------------------------------------------------------
 * Runtime
 * ---------------------------------------------------------------------------------------------- */


type PrismaDefault = { readonly kind: "now" } | { readonly kind: "uuid" } | { readonly kind: "value"; readonly value: unknown };

function defaultValue(model: PrismaModel, f: PrismaField): PrismaDefault {
  const value = f.default;
  if (value && typeof value === "object" && !Array.isArray(value) && "name" in value) {
    const name = (value as { name: string }).name;
    if (name === "now") return { kind: "now" };
    if (name === "uuid" || name === "cuid" || name === "ulid" || name === "nanoid") return { kind: "uuid" };
    throw new Error(
      `${model.name}.${f.name}: @default(${name}()) is computed by the database, so clients cannot create rows with it; omit the field or exclude the model`,
    );
  }
  if (f.type === "DateTime" && typeof value === "string") return { kind: "value", value: Date.parse(value) };
  if (f.type === "BigInt" && typeof value === "string") return { kind: "value", value: Number(value) };
  if (f.type === "Json" && typeof value === "string") return { kind: "value", value: JSON.parse(value) };
  return { kind: "value", value };
}

function scalarField(dm: PrismaDatamodel, model: PrismaModel, f: PrismaField): AnyField {
  let field: AnyField;
  if (f.isList) field = t.json();
  else if (f.kind === "enum") {
    const e = dm.enums.find((x) => x.name === f.type)!;
    if (e.values.some((v) => v.dbName && v.dbName !== v.name)) throw new Error(`Enum ${e.name}: @map on enum values is not supported`);
    field = t.enum(e.values.map((v) => v.name) as [string, ...string[]]);
  } else {
    switch (f.type) {
      case "String":
        field = f.nativeType?.[0] === "Uuid" ? t.uuid() : t.string();
        break;
      case "Int":
      case "Float":
      case "BigInt":
        field = t.number();
        break;
      case "Boolean":
        field = t.boolean();
        break;
      case "DateTime":
        field = t.timestamp();
        break;
      case "Decimal":
        field = t.string();
        break;
      case "Json":
        field = t.json();
        break;
      default:
        throw new Error(`${model.name}.${f.name}: ${f.type} fields cannot sync; add it to \`omit\``);
    }
  }
  if (!f.isRequired) field = field.nullable();
  if (f.hasDefaultValue) {
    const d = defaultValue(model, f);
    field = d.kind === "now" ? (field as never as Field<number>).defaultNow() : d.kind === "uuid" ? (field as never as Field<string>).defaultUuid() : field.default(d.value as never);
  } else if (f.isUpdatedAt) field = (field as never as Field<number>).defaultNow();
  return field;
}


/**
 * The baredb schema of a Prisma datamodel: models (camelCase keys, like Prisma Client), fields with their
 * nullability and defaults, ids (composite keys become a virtual `id`), and relations from foreign keys with
 * their back-relations as inverses and Prisma's referential actions as `onDelete`.
 */
export function fromPrisma<const D extends PrismaDatamodel, const O extends FromPrismaOptions<D> = {}>(datamodel: D, options?: O): PrismaSchema<D, O> {
  const excluded = new Set<string>(options?.exclude ?? []);
  const owned = new Set<string>(options?.owned ?? []);
  const omit = (options?.omit ?? {}) as Record<string, readonly string[] | undefined>;
  const load = (options?.load ?? {}) as Record<string, LoadStrategy | undefined>;
  const viewerDefaults = new Set<string>(options?.viewerFields ?? []);
  for (const key of viewerDefaults) {
    const [modelName, field] = key.split(".");
    const f = datamodel.models.find((m) => m.name === modelName)?.fields.find((x) => x.name === field);
    if (!f || f.kind !== "scalar" || f.type !== "String") throw new Error(`viewerFields: "${key}" is not a String field`);
  }
  for (const name of excluded) if (!datamodel.models.some((m) => m.name === name)) throw new Error(`exclude: unknown model "${name}"`);
  const kept = datamodel.models.filter((m) => !isEngineModel(m) && !excluded.has(m.name));
  for (const key of owned) {
    const [modelName, relation] = key.split(".");
    if (!kept.some((m) => m.name === modelName && m.fields.some((f) => f.name === relation && f.kind === "object"))) throw new Error(`owned: unknown relation "${key}"`);
  }

  const models: Record<string, AnyModel> = {};
  for (const m of kept) {
    const omitted = new Set(omit[m.name] ?? []);
    for (const name of omitted) if (!m.fields.some((f) => f.name === name)) throw new Error(`omit: ${m.name} has no field "${name}"`);
    const idFrom = idFromOf(m);
    const fields: Record<string, AnyField> = { id: t.id() };
    for (const f of m.fields) {
      if ((f.kind !== "scalar" && f.kind !== "enum") || f.name === "id" || omitted.has(f.name)) continue;
      const field = scalarField(datamodel, m, f);
      fields[f.name] = viewerDefaults.has(`${m.name}.${f.name}`) ? (field as Field<string>).viewer() : field;
    }
    for (const k of idFrom ?? []) if (!(k in fields)) throw new Error(`omit: ${m.name}.${k} is part of the primary key`);
    const updatedAt = m.fields.filter((f) => f.isUpdatedAt && f.name in fields).map((f) => f.name);
    const key = modelKey(m.name);
    models[key] = model(key, fields as never, {
      ...(load[m.name] ? { load: load[m.name] } : {}),
      ...(idFrom ? { idFrom } : {}),
      ...(updatedAt.length ? { updatedAt } : {}),
    } as never);
  }

  const built = schema(models as never, (r) => {
    const edges: unknown[] = [];
    for (const m of kept) {
      for (const f of m.fields) {
        if (f.kind !== "object" || !f.relationFromFields?.length) continue;
        const parent = kept.find((p) => p.name === f.type);
        if (!parent) continue;
        if (f.relationFromFields.length > 1) throw new Error(`${m.name}.${f.name}: composite foreign keys are not supported`);
        const fk = f.relationFromFields[0]!;
        if (!(fk in models[modelKey(m.name)]!.fields)) continue;
        const back = parent.fields.find((b) => b.kind === "object" && b.relationName === f.relationName && !b.relationFromFields?.length && b !== f);
        if (!back) throw new Error(`${m.name}.${f.name}: no back-relation on ${parent.name}`);
        const nullable = !m.fields.find((x) => x.name === fk)!.isRequired;
        const isOwned = owned.has(`${m.name}.${f.name}`);
        const onDelete: OnDelete =
          f.relationOnDelete === "Cascade" ? "cascade" : f.relationOnDelete === "SetNull" || (!f.relationOnDelete && nullable) ? "setNull" : "restrict";
        edges.push(
          r.belongsTo(models[modelKey(m.name)] as never, fk as never, models[modelKey(parent.name)] as never, {
            as: f.name,
            inverse: back.name,
            ...(isOwned ? { owned: true } : { onDelete }),
          } as never),
        );
      }
    }
    return edges as never;
  });
  // Rows live in Prisma's tables: the engine reads this mapping (`createEngine({ schema })`).
  return withStorage(built, prismaMapping(datamodel, built)) as never;
}
