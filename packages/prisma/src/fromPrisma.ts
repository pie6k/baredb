import { createSchema, model, t, withStorage, type AnyField, type BelongsTo, type Edge, type Field, type LoadMode, type Model, type ModelDef, type OnDelete, type Schema } from "@clientdb/schema";
import type { PrismaDatamodel, PrismaField, PrismaModel } from "./dmmf";
import { idFromOf, isEngineModel, modelKey } from "./keys";
import { prismaMapping } from "./mapping";

export { idFromOf, modelKey };

/* ------------------------------------------------------------------------------------------------
 * Types: the clientdb schema inferred from the `as const` datamodel
 * ---------------------------------------------------------------------------------------------- */

type ModelsOf<D extends PrismaDatamodel> = D["models"][number];
type ModelNamed<D extends PrismaDatamodel, N> = Extract<ModelsOf<D>, { readonly name: N }>;
type EngineTable = `clientdb_${string}`;

/** App models (the engine's own Prisma models are never synced). */
export type PrismaModelName<D extends PrismaDatamodel> = Exclude<ModelsOf<D>, { readonly dbName: EngineTable }>["name"];

type ScalarFields<M extends PrismaModel> = Extract<M["fields"][number], { readonly kind: "scalar" | "enum" }>;
type FkRelations<M extends PrismaModel> = Extract<M["fields"][number], { readonly kind: "object"; readonly relationFromFields: readonly [string] }>;

type ScalarKey<D extends PrismaDatamodel> = { [N in PrismaModelName<D>]: `${N}.${ScalarFields<ModelNamed<D, N>>["name"]}` }[PrismaModelName<D>];

type OwnedKey<D extends PrismaDatamodel> = { [N in PrismaModelName<D>]: `${N}.${FkRelations<ModelNamed<D, N>>["name"]}` }[PrismaModelName<D>];

export interface FromPrismaOptions<D extends PrismaDatamodel> {
  /** Models left out of the clientdb schema entirely (auth sessions, secrets, server-side queues). */
  readonly exclude?: readonly PrismaModelName<D>[];
  /**
   * Models that stay in the schema, so rules can read them, but never sync: no rules needed, no client API.
   * For example a membership table that decides access but that devices never see.
   */
  readonly serverOnly?: readonly PrismaModelName<D>[];
  /** Auth models excluded by default (`Session`, `Account`, `Verification`, `VerificationToken`) to sync anyway. */
  readonly include?: readonly PrismaModelName<D>[];
  /**
   * Columns whose names look secret (token, secret, hash, password, salt, key) that are fine to sync. Every such
   * column must be in `omit` or here, so a new `apiToken` column never reaches browsers by accident.
   */
  readonly notSecret?: { readonly [N in PrismaModelName<D>]?: readonly ScalarFields<ModelNamed<D, N>>["name"][] };
  /** Fields that never sync (token hashes, secrets). Omitted columns keep their database defaults on insert. */
  readonly omit?: { readonly [N in PrismaModelName<D>]?: readonly ScalarFields<ModelNamed<D, N>>["name"][] };
  /**
   * Fields only some viewers receive (`.restricted()`): each needs a field rule, `read: { when, fields: { key } }`.
   * Listing a column here also decides a secret-looking name.
   */
  readonly restricted?: { readonly [N in PrismaModelName<D>]?: readonly ScalarFields<ModelNamed<D, N>>["name"][] };
  /**
   * Relations (`"Model.relationField"`) whose children belong to the parent: deleted with it, and, without a
   * read rule of their own, readable exactly when the parent is.
   */
  readonly owned?: readonly OwnedKey<D>[];
  /** The model whose rows are the signed-in users (`db.$viewer`, `$.viewer`). Default: `User`, when there is one. */
  readonly viewer?: PrismaModelName<D>;
  readonly load?: { readonly [N in PrismaModelName<D>]?: LoadMode };
}

/** Auth-library models that never sync unless `include` names them. */
export const AUTH_MODELS = ["Session", "Account", "Verification", "VerificationToken"] as const;
type IncludedOf<O> = O extends { readonly include: readonly (infer X)[] } ? X : never;
type ExcludedOf<O> = (O extends { readonly exclude: readonly (infer X)[] } ? X : never) | Exclude<(typeof AUTH_MODELS)[number], IncludedOf<O>>;
type ListedOf<O, Key extends string, N> = O extends { readonly [K in Key]: infer Om } ? (N extends keyof Om ? (Om[N] extends readonly (infer F)[] | undefined ? F : never) : never) : never;
/** Fields with a `/// @clientdb.omit` comment in schema.prisma. */
type CommentOmitted<M extends PrismaModel> = Extract<M["fields"][number], { readonly documentation: `${string}@clientdb.omit${string}` }>["name"];
type OmittedOf<O, N, M extends PrismaModel = PrismaModel> = ListedOf<O, "omit", N> | CommentOmitted<M>;

type SecretWord = "token" | "secret" | "hash" | "password" | "salt" | "key";
type LooksSecret<F extends string> = Lowercase<F> extends `${string}${SecretWord}${string}` ? true : false;
/** `Model.field` keys of synced columns that look secret and are neither omitted nor listed in `notSecret`. */
type UndecidedSecrets<D extends PrismaDatamodel, O> = {
  [N in Exclude<Kept<D, O>, ServerOnlyOf<O>>]: {
    [F in ScalarFields<ModelNamed<D, N>>["name"]]: LooksSecret<F> extends true
      ? F extends OmittedOf<O, N, ModelNamed<D, N>> | ListedOf<O, "notSecret", N> | ListedOf<O, "restricted", N> | "id"
        ? never
        : `${N}.${F}`
      : never;
  }[ScalarFields<ModelNamed<D, N>>["name"]];
}[Exclude<Kept<D, O>, ServerOnlyOf<O>>];
/** A type error naming the undecided columns (the runtime check names them too). */
type SecretCheck<D extends PrismaDatamodel, O> = [UndecidedSecrets<D, O>] extends [never] ? unknown : { readonly "add these columns to omit or sync": UndecidedSecrets<D, O> };
type OwnedOf<O> = O extends { readonly owned: readonly (infer X)[] } ? X : never;
type ServerOnlyOf<O> = O extends { readonly serverOnly: readonly (infer X)[] } ? X : never;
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

/** `@default(autoincrement())`, `sequence()` and `dbgenerated(…)`: filled in by the database. */
type IsGenerated<F extends PrismaField> = F["default"] extends { readonly name: GeneratedDefault } ? true : false;
type GeneratedDefault = "autoincrement" | "sequence" | "dbgenerated";

type FieldFor<D extends PrismaDatamodel, F extends PrismaField, Restricted extends boolean> = Field<
  F["isList"] extends true ? ScalarType<D, F>[] : ScalarType<D, F>,
  F["isRequired"] extends true ? false : true,
  IsGenerated<F> extends true ? false : F["hasDefaultValue"] extends true ? true : F["isUpdatedAt"] extends true ? true : false,
  IsGenerated<F>,
  Restricted
>;

type FieldsFor<D extends PrismaDatamodel, M extends PrismaModel, Omitted, Restricted> = {
  [F in Exclude<ScalarFields<M>, { readonly name: Omitted | "id" }> as F["name"]]: FieldFor<D, F, F["name"] extends Restricted ? true : false>;
} & { id: Field<string, false, true> };

/** The relations of model N as `t.belongsTo` would declare them: one per foreign key to a kept model. */
type DeclaredRelationsFor<D extends PrismaDatamodel, O, N extends string> = {
  [R in FkRelations<ModelNamed<D, N>> as R["type"] extends Kept<D, O> ? R["name"] : never]: BelongsTo<
    Uncapitalize<R["type"]>,
    BackRelation<D, R>,
    NonNullable<R["relationFromFields"]>[0],
    FkNullable<ModelNamed<D, N>, NonNullable<R["relationFromFields"]>[0]>,
    `${N}.${R["name"]}` extends OwnedOf<O> ? true : false,
    undefined
  >;
};

type ModelsFor<D extends PrismaDatamodel, O> = {
  [N in Kept<D, O> as Uncapitalize<N>]: ModelDef<
    Uncapitalize<N>,
    FieldsFor<D, ModelNamed<D, N>, OmittedOf<O, N, ModelNamed<D, N>>, ListedOf<O, "restricted", N>>,
    N extends ServerOnlyOf<O> ? true : false,
    DeclaredRelationsFor<D, O, N>
  >;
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

type ViewerFor<D extends PrismaDatamodel, O> = O extends { readonly viewer: infer V extends string } ? Uncapitalize<V> : "user" extends keyof ModelsFor<D, O> ? "user" : never;

export type PrismaSchema<D extends PrismaDatamodel, O = {}> = Schema<ModelsFor<D, O>, readonly EdgesFor<D, O>[], ViewerFor<D, O>>;

/* ------------------------------------------------------------------------------------------------
 * Runtime
 * ---------------------------------------------------------------------------------------------- */


type PrismaDefault = { readonly kind: "now" } | { readonly kind: "uuid" } | { readonly kind: "generated" } | { readonly kind: "value"; readonly value: unknown };

const GENERATED_DEFAULTS: readonly string[] = ["autoincrement", "sequence", "dbgenerated"] satisfies readonly GeneratedDefault[];

function defaultValue(model: PrismaModel, f: PrismaField): PrismaDefault {
  const value = f.default;
  if (value && typeof value === "object" && !Array.isArray(value) && "name" in value) {
    const name = (value as { name: string }).name;
    if (name === "now") return { kind: "now" };
    if (name === "uuid" || name === "cuid" || name === "ulid" || name === "nanoid") return { kind: "uuid" };
    if (GENERATED_DEFAULTS.includes(name)) return { kind: "generated" };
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
        field = t.decimal();
        break;
      case "Json":
        field = t.json();
        break;
      default:
        throw new Error(`${model.name}.${f.name}: ${f.type} fields cannot sync; add it to \`omit\``);
    }
  }
  if (!f.isRequired) field = field.nullable();
  if (f.isUnique) field = field.unique();
  if (f.isUpdatedAt) return (field as never as Field<number>).updatedAt();
  if (!f.hasDefaultValue) return field;
  const d = defaultValue(model, f);
  if (d.kind === "now") return (field as never as Field<number>).defaultNow();
  if (d.kind === "uuid") return (field as never as Field<string>).defaultUuid();
  if (d.kind === "generated") return (field as never as Field<unknown>).generated();
  return field.default(d.value as never);
}


const SECRET = /token|secret|hash|password|salt|key/i;

/** Columns whose values change shape on clients: `BigInt` → number (exact up to 2^53), `cuid()`/`ulid()`/`nanoid()` → UUIDv7. */
function conversions(models: readonly PrismaModel[]): string[] {
  const bigints: string[] = [];
  const ids: string[] = [];
  for (const m of models) {
    for (const f of m.fields) {
      if (f.kind !== "scalar") continue;
      if (f.type === "BigInt") bigints.push(`${m.name}.${f.name}`);
      const name = f.default && typeof f.default === "object" && !Array.isArray(f.default) && "name" in f.default ? (f.default as { name: string }).name : null;
      if (name === "cuid" || name === "ulid" || name === "nanoid") ids.push(`${m.name}.${f.name}`);
    }
  }
  return [
    ...(bigints.length ? [`BigInt columns sync as numbers, exact up to 2^53 (${bigints.join(", ")})`] : []),
    ...(ids.length ? [`cuid()/ulid()/nanoid() columns get UUIDv7 values from clients (${ids.join(", ")})`] : []),
  ];
}

let conversionsReported = false;

/** Once per process, on the server in development: the columns whose values change shape on clients. */
function reportConversions(models: readonly PrismaModel[]) {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (conversionsReported || env?.NODE_ENV === "production" || "window" in globalThis) return;
  conversionsReported = true;
  const notes = conversions(models);
  if (notes.length) console.info(`clientdb: ${notes.join("; ")}.`);
}

/**
 * The clientdb schema of a Prisma datamodel: models (camelCase keys, like Prisma Client), fields with their
 * nullability and defaults, ids (composite keys become a virtual `id`), and relations from foreign keys with
 * their back-relations as inverses and Prisma's referential actions as `onDelete`.
 */
export function fromPrisma<const D extends PrismaDatamodel, const O extends FromPrismaOptions<D> = {}>(datamodel: D, options?: O & SecretCheck<D, O>): PrismaSchema<D, O> {
  const included = new Set<string>(options?.include ?? []);
  const excluded = new Set<string>([...(options?.exclude ?? []), ...AUTH_MODELS.filter((name) => !included.has(name) && datamodel.models.some((m) => m.name === name))]);
  const allowed = (options?.notSecret ?? {}) as Record<string, readonly string[] | undefined>;
  const owned = new Set<string>(options?.owned ?? []);
  const omit = (options?.omit ?? {}) as Record<string, readonly string[] | undefined>;
  const restricted = (options?.restricted ?? {}) as Record<string, readonly string[] | undefined>;
  const load = (options?.load ?? {}) as Record<string, LoadMode | undefined>;
  const serverOnly = new Set<string>(options?.serverOnly ?? []);
  if (options?.viewer && (excluded.has(options.viewer) || !datamodel.models.some((m) => m.name === options.viewer))) {
    throw new Error(`viewer: "${options.viewer}" is not a synced model`);
  }
  for (const name of excluded) if (!datamodel.models.some((m) => m.name === name)) throw new Error(`exclude: unknown model "${name}"`);
  for (const name of serverOnly) {
    if (!datamodel.models.some((m) => m.name === name)) throw new Error(`serverOnly: unknown model "${name}"`);
    if (excluded.has(name)) throw new Error(`serverOnly: "${name}" is also excluded; pick one (exclude removes it, serverOnly keeps it for rules)`);
  }
  const kept = datamodel.models.filter((m) => !isEngineModel(m) && !excluded.has(m.name));
  for (const key of owned) {
    const [modelName, relation] = key.split(".");
    if (!kept.some((m) => m.name === modelName && m.fields.some((f) => f.name === relation && f.kind === "object"))) throw new Error(`owned: unknown relation "${key}"`);
  }

  const models: Record<string, Model> = {};
  for (const m of kept) {
    const omitted = new Set([...(omit[m.name] ?? []), ...m.fields.filter((f) => f.documentation?.includes("@clientdb.omit")).map((f) => f.name)]);
    for (const name of omitted) if (!m.fields.some((f) => f.name === name)) throw new Error(`omit: ${m.name} has no field "${name}"`);
    const restrictedFields = new Set(restricted[m.name] ?? []);
    const idFrom = idFromOf(m);
    const relationsByKey = relationsOf(m, kept, owned);
    const declared: Record<string, AnyField | BelongsTo<string, string, string, boolean, boolean, OnDelete | undefined>> = {};
    for (const f of m.fields) {
      if ((f.kind !== "scalar" && f.kind !== "enum") || f.name === "id" || omitted.has(f.name)) continue;
      const relation = relationsByKey.get(f.name);
      if (!relation) {
        const field = scalarField(datamodel, m, f);
        declared[f.name] = restrictedFields.has(f.name) ? field.restricted() : field;
        continue;
      }
      if (restrictedFields.has(f.name)) throw new Error(`restricted: ${m.name}.${f.name} is the key of the relation "${relation.name}"; only plain fields can be restricted`);
      const belongsTo = t.belongsTo(relation.target, {
        inverse: relation.inverse,
        foreignKey: f.name,
        ...(relation.owned ? { owned: true } : { onDelete: relation.onDelete }),
      } as never);
      declared[relation.name] = f.isRequired ? belongsTo : belongsTo.nullable();
    }
    for (const name of restrictedFields) {
      if (name === "id" || idFrom?.includes(name)) throw new Error(`restricted: ${m.name}.${name} identifies the row, so it can't be restricted`);
      if (omitted.has(name)) throw new Error(`restricted: ${m.name}.${name} is also omitted; pick one (omit keeps it on the server, restricted sends it to some viewers)`);
      if (!m.fields.some((f) => f.name === name && (f.kind === "scalar" || f.kind === "enum"))) throw new Error(`restricted: ${m.name} has no field "${name}"`);
    }
    for (const k of idFrom ?? []) if (!m.fields.some((f) => f.name === k) || omitted.has(k)) throw new Error(`omit: ${m.name}.${k} is part of the primary key`);
    models[modelKey(m.name)] = model(declared as never, {
      ...(load[m.name] ? { load: load[m.name] } : {}),
      ...(serverOnly.has(m.name) ? { serverOnly: true } : {}),
      ...(idFrom ? { idFrom } : {}),
    } as never);
  }

  reportConversions(kept.filter((m) => !serverOnly.has(m.name)).map((m) => ({ ...m, fields: m.fields.filter((f) => f.name in models[modelKey(m.name)]!.columns) })));

  const undecided: string[] = [];
  for (const m of kept) {
    if (serverOnly.has(m.name)) continue;
    for (const f of m.fields) {
      if ((f.kind !== "scalar" && f.kind !== "enum") || f.name === "id" || !SECRET.test(f.name)) continue;
      if (omit[m.name]?.includes(f.name) || allowed[m.name]?.includes(f.name) || restricted[m.name]?.includes(f.name) || f.documentation?.includes("@clientdb.omit")) continue;
      undecided.push(`${m.name}.${f.name}`);
    }
  }
  if (undecided.length) {
    throw new Error(
      `fromPrisma: ${undecided.join(", ")} ${undecided.length === 1 ? "looks" : "look"} secret (the name matches ${SECRET}). ` +
        `Add ${undecided.length === 1 ? "it" : "each"} to \`omit\` to keep it on the server, to \`restricted\` to send it only to viewers a field rule allows, or to \`notSecret\` to send it to clients (or add \`/// @clientdb.omit\` above it in schema.prisma).`,
    );
  }

  const built = createSchema(models as never, (options?.viewer ? { viewer: modelKey(options.viewer) } : {}) as never);
  // Rows live in Prisma's tables: the engine reads this mapping from the schema its permissions were made from.
  return withStorage(built, prismaMapping(datamodel, built)) as never;
}

interface PrismaRelation {
  readonly name: string;
  readonly target: string;
  readonly inverse: string;
  readonly owned: boolean;
  readonly onDelete: OnDelete;
}

/** The relations of `m` to kept models, by foreign key, with their back-relations as inverses and Prisma's referential actions as `onDelete`. */
function relationsOf(m: PrismaModel, kept: readonly PrismaModel[], owned: ReadonlySet<string>): Map<string, PrismaRelation> {
  const relations = new Map<string, PrismaRelation>();
  for (const f of m.fields) {
    if (f.kind !== "object" || !f.relationFromFields?.length) continue;
    const parent = kept.find((p) => p.name === f.type);
    if (!parent) continue;
    if (f.relationFromFields.length > 1) throw new Error(`${m.name}.${f.name}: composite foreign keys are not supported`);
    const fk = f.relationFromFields[0]!;
    const back = parent.fields.find((b) => b.kind === "object" && b.relationName === f.relationName && !b.relationFromFields?.length && b !== f);
    if (!back) throw new Error(`${m.name}.${f.name}: no back-relation on ${parent.name}`);
    const nullable = !m.fields.find((x) => x.name === fk)!.isRequired;
    const isOwned = owned.has(`${m.name}.${f.name}`);
    if (isOwned && nullable) throw new Error(`owned: ${m.name}.${f.name} is optional; owned relations need a non-null foreign key`);
    if (isOwned && f.relationOnDelete !== "Cascade") {
      throw new Error(
        `owned: ${m.name}.${f.name} deletes its children with the parent, but schema.prisma says onDelete: ${f.relationOnDelete ?? "Restrict (the default)"}. ` +
          `Add onDelete: Cascade to the relation so Prisma Client and clientdb agree, or drop it from owned.`,
      );
    }
    if (relations.has(fk)) throw new Error(`${m.name}.${fk}: the foreign key of more than one relation is not supported`);
    relations.set(fk, {
      name: f.name,
      target: modelKey(parent.name),
      inverse: back.name,
      owned: isOwned,
      onDelete: f.relationOnDelete === "Cascade" ? "cascade" : f.relationOnDelete === "SetNull" || (!f.relationOnDelete && nullable) ? "setNull" : "restrict",
    });
  }
  return relations;
}
