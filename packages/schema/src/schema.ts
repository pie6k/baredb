import type { AnyField, FieldConfig, FieldIsGenerated, FieldIsOptionalOnInsert, FieldIsRestricted, FieldValue } from "./fields";
import { hashString, stableStringify } from "./hash";
import type { AnyModel, AnyModelInput, Columns, LoadMode, ModelDef, ModelFields, ModelServerOnly, ModelUniqueKeys } from "./model";
import type { AnyEdge, BelongsTo, Edge, KeyColumn, OnDelete } from "./relations";
import { checkedClaims, type ClaimKind, type ClaimType, type ClaimTypes } from "./claims";

export interface ForwardRelationMeta {
  readonly name: string;
  readonly fk: string;
  readonly target: string;
  readonly nullable: boolean;
  readonly onDelete: OnDelete;
  /** Rows of this model come along whenever their target row arrives on a device. */
  readonly eager: boolean;
  /** The target may be unreadable where the row is readable (`.mayBeUnreadable()`): clients read it as null then. */
  readonly mayBeUnreadable?: boolean;
}

export interface InverseRelationMeta {
  readonly name: string;
  readonly source: string;
  readonly fk: string;
  readonly onDelete: OnDelete;
}

export interface ModelMeta {
  readonly name: string;
  /** Ordered field names; `id` is always slot 0. Rows are stored as arrays in this order. */
  readonly fieldNames: readonly string[];
  readonly fieldIndex: Readonly<Record<string, number>>;
  readonly fields: Readonly<Record<string, FieldConfig>>;
  readonly forward: Readonly<Record<string, ForwardRelationMeta>>;
  readonly inverse: Readonly<Record<string, InverseRelationMeta>>;
  /** Relations whose target's delete deletes this row (`onDelete: "cascade"`); it is archived while any of their targets is. */
  readonly cascadingParents: readonly ForwardRelationMeta[];
  /** Relations to this model whose rows go with it on delete and archive (the `cascadingParents` of other models). */
  readonly cascadingChildren: readonly InverseRelationMeta[];
  /** Index key lists; every FK and every unique field is indexed automatically. */
  readonly indexes: readonly (readonly string[])[];
  /** Keys that identify one row: each `.unique()` field, and the `unique` option's keys, in declaration order. */
  readonly uniqueKeys: readonly (readonly string[])[];
  readonly load: LoadMode;
  /**
   * The fields a lazy load can name: `id`, every unique field, every foreign key. A read by any other field
   * loads the whole model.
   */
  readonly loadKeys: readonly string[];
  /** Fields the database fills in (`.generated()`): never written by clients. */
  readonly generatedFields: readonly string[];
  /** Fields only some viewers receive (`.restricted()`), each with its own read rule. */
  readonly restrictedFields: readonly string[];
  readonly archivable: boolean;
  /** Never synced to clients (`serverOnly: true`). */
  readonly serverOnly: boolean;
  /** Fields the `id` is derived from (joined with `|`), or null when `id` is stored as such. */
  readonly idFrom: readonly string[] | null;
  readonly updatedAtFields: readonly string[];
  /** Everything a client must agree on: fields, relations (with `onDelete` and `eager`), `load`, id prefixes and restricted fields. */
  readonly hash: string;
  /** Fields and relations without `onDelete` and `load`: what the stored data depends on (migrations). */
  readonly shapeHash: string;
  readonly fieldHashes: Readonly<Record<string, string>>;
}

export interface Schema<
  M extends Record<string, AnyModel> = Record<string, AnyModel>,
  E extends readonly AnyEdge[] = readonly AnyEdge[],
  V extends string = string,
  C extends ClaimTypes = {},
> {
  readonly models: M;
  readonly edges: E;
  readonly meta: Readonly<Record<keyof M & string, ModelMeta>>;
  readonly hash: string;
  /** The model whose rows are the signed-in users (`db.$viewer`, `$.viewer`), or null when there is none. */
  readonly viewer: V | null;
  /** Values the session callback sets on each session (`claims` of `createSchema`), by name. */
  readonly claims: C;
}

export type AnySchema = Schema<Record<string, AnyModel>, readonly AnyEdge[], string, ClaimTypes>;

/**
 * The type of a built schema, to name it once so editor hovers stay short:
 *
 * ```ts
 * const builtSchema = createSchema({ user, todo });
 * export interface Schema extends InferSchema<typeof builtSchema> {}
 * export const schema: Schema = builtSchema;
 * ```
 */
export type InferSchema<S extends AnySchema> = S;

/** The viewer model of a schema (`never` when it has none). */
export type ViewerModel<S extends AnySchema> = S extends Schema<any, any, infer V> ? (string extends V ? never : V) : never;

/** `{ viewer }` when given, else `"user"` when the schema has a `user` model. */
type DefaultViewer<M, O> = O extends { readonly viewer: infer V extends string } ? V : "user" extends keyof M ? "user" : never;

export interface SchemaOptions<M> {
  /** The model whose rows are the signed-in users. Default: the `user` model, when there is one. */
  readonly viewer?: keyof M & string;
  /**
   * Values the session callback sets on each session, which rules read as `$.claims.<name>`:
   * `claims: { staff: claim.boolean(), currentTeam: claim.idOf("team") }`. A claim is whatever the callback sets, so
   * the callback checks it (that the viewer belongs to the team), or the rules that use it also check membership.
   */
  readonly claims?: Readonly<Record<string, ClaimType<ClaimKind, (keyof M & string) | null>>>;
}

/** The `claims` option's types (none when it is left out). */
export type ClaimsOf<O> = O extends { readonly claims: infer C extends ClaimTypes } ? C : {};

/** The claims a schema declares. */
export type SchemaClaims<S extends AnySchema> = S["claims"];

/* ------------------------------------------------------------------------------------------------
 * createSchema(): names the models, derives the relations, reports cross-model mistakes on the model's key
 * ---------------------------------------------------------------------------------------------- */

export type NamedModels<M extends Record<string, AnyModelInput>> = {
  [K in keyof M & string]: ModelDef<K, ModelFields<M[K]>, ModelServerOnly<M[K]>, M[K]["declared"], ModelUniqueKeys<M[K]>>;
};

type EdgesOfModel<Name extends string, D> = {
  [R in keyof D & string]: D[R] extends BelongsTo<infer Target, infer Inverse, infer Key, infer Nullable, any, any>
    ? Edge<Name, KeyColumn<R, Key>, Target, R, Inverse, Nullable>
    : never;
}[keyof D & string];

export type EdgesOf<M extends Record<string, AnyModelInput>> = { [K in keyof M & string]: EdgesOfModel<K, M[K]["declared"]> }[keyof M & string];

/** Every property of a model: fields, key columns, relations. */
type PropertiesOf<Model extends AnyModelInput> = keyof Model["declared"] | keyof Columns<Model["declared"]> | "id" | "archivedAt" | "archivedBy";

type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;

type SchemaCheck<M extends Record<string, AnyModelInput>, E = EdgesOf<M>> = {
  [K in keyof M]: {
    declared: {
      [R in keyof M[K]["declared"]]: M[K]["declared"][R] extends BelongsTo<infer Target, infer Inverse, any, any, any, any>
        ? Target extends keyof M
          ? Inverse extends PropertiesOf<M[Target]>
            ? `inverse "${Inverse}" collides with the property ${Target}.${Inverse}`
            : true extends IsUnion<Extract<E, { parent: Target; inverse: Inverse }>>
              ? `two relations add "${Inverse}" to ${Target}: rename one inverse`
              : unknown
          : `unknown model "${Target}"`
        : unknown;
    };
  };
};

/**
 * The schema: every model under its name. Relations name their target by this key
 * (`t.belongsTo("user", …)`), and the viewer model is `user` unless `{ viewer }` names another.
 */
export function createSchema<const M extends Record<string, AnyModelInput>, const O extends SchemaOptions<M> = {}>(
  models: M & SchemaCheck<M>,
  options?: O,
): Schema<NamedModels<M>, readonly EdgesOf<M>[], DefaultViewer<M, O>, ClaimsOf<O>> {
  const named: Record<string, AnyModel> = {};
  const edges: AnyEdge[] = [];
  for (const [name, input] of Object.entries(models as Record<string, AnyModelInput>)) {
    if (input?.kind !== "model") throw new Error(`createSchema: "${name}" is not a model`);
    named[name] = { kind: "model", name, fields: input.columns, serverOnly: input.options.serverOnly === true, options: input.options, declared: input.declared };
    for (const relation of input.relations) {
      const { config } = relation;
      const nullable = config.nullable;
      edges.push({
        kind: "belongsTo",
        child: name,
        fk: relation.key,
        parent: config.target,
        as: relation.name,
        inverse: config.inverse,
        nullable,
        onDelete: config.onDelete ?? (nullable ? "setNull" : "restrict"),
        eager: config.eager,
        ...(config.mayBeUnreadable ? { mayBeUnreadable: true } : {}),
      });
    }
  }
  for (const edge of edges) {
    if (!named[edge.parent]) throw new Error(`createSchema: ${edge.child}.${edge.as} belongs to "${edge.parent}", which is not a model of this schema`);
  }
  const meta = buildMeta(named, edges);
  const hash = hashString(stableStringify(Object.values(meta).map((m) => [m.name, m.hash])));
  const viewer = options?.viewer ?? (meta.user && !meta.user.serverOnly ? "user" : null);
  if (viewer !== null && !meta[viewer]) throw new Error(`createSchema: unknown viewer model "${viewer}"`);
  if (viewer !== null && meta[viewer]!.serverOnly) throw new Error(`createSchema: the viewer model "${viewer}" can't be serverOnly`);
  const claims = checkedClaims(options?.claims, meta, "createSchema");
  return { models: named, edges, meta, hash, viewer, claims } as never;
}

/** What stored data depends on (an id prefix only changes new ids, so it is in the model hash instead). */
function fieldSignature(config: FieldConfig) {
  return { kind: config.kind, nullable: config.nullable, values: config.values, unique: config.unique || undefined, generated: config.generated || undefined };
}

function buildMeta(models: Record<string, AnyModel>, edges: readonly AnyEdge[]): Record<string, ModelMeta> {
  const result: Record<string, ModelMeta> = {};
  const props = new Map<string, string>();

  for (const [key, def] of Object.entries(models)) {
    for (const field of Object.keys(def.fields)) props.set(`${key}.${field}`, "field");
  }

  const claim = (model: string, prop: string, what: string) => {
    const key = `${model}.${prop}`;
    if (props.has(key)) throw new Error(`${what} "${prop}" on "${model}" collides with an existing ${props.get(key)}`);
    props.set(key, "relation");
  };

  const forward: Record<string, Record<string, ForwardRelationMeta>> = {};
  const inverse: Record<string, Record<string, InverseRelationMeta>> = {};
  for (const edge of edges) {
    claim(edge.child, edge.as, "relation");
    claim(edge.parent, edge.inverse, "inverse");
    (forward[edge.child] ??= {})[edge.as] = {
      name: edge.as,
      fk: edge.fk,
      target: edge.parent,
      nullable: edge.nullable,
      onDelete: edge.onDelete,
      eager: edge.eager,
      ...(edge.mayBeUnreadable ? { mayBeUnreadable: true } : {}),
    };
    (inverse[edge.parent] ??= {})[edge.inverse] = { name: edge.inverse, source: edge.child, fk: edge.fk, onDelete: edge.onDelete };
  }

  for (const [name, def] of Object.entries(models)) {
    const fieldNames = ["id", ...Object.keys(def.fields).filter((f) => f !== "id")];
    const fieldIndex = Object.fromEntries(fieldNames.map((f, i) => [f, i]));
    const fields = Object.fromEntries(fieldNames.map((f) => [f, def.fields[f]!.config]));
    const modelForward = forward[name] ?? {};
    const fkIndexes = Object.values(modelForward).map((r) => [r.fk]);
    const declared = (def.options.indexes ?? []).map((i) => [...i]);
    for (const key of def.options.unique ?? []) {
      if (key.length === 0) throw new Error(`createSchema: ${name}.unique has an empty key`);
      for (const field of key) if (!fieldNames.includes(field)) throw new Error(`createSchema: ${name}.unique names "${field}", which isn't a field of ${name}`);
    }
    const uniqueKeys = [...fieldNames.filter((f) => fields[f]!.unique === true).map((f) => [f]), ...(def.options.unique ?? []).map((key) => [...key])];
    const indexed = fieldNames.filter((f) => (fields[f]!.indexed || fields[f]!.unique) && f !== "id").map((f) => [f]);
    const indexes = dedupeIndexes([...fkIndexes, ...declared, ...indexed]);
    const fieldHashes = Object.fromEntries(fieldNames.map((f) => [f, hashString(stableStringify(fieldSignature(fields[f]!)))]));
    const relationsSignature = Object.values(modelForward).map((r) => [r.name, r.fk, r.target]);
    const shapeHash = hashString(stableStringify({ fieldNames, fieldHashes, relationsSignature }));
    const load = def.options.load ?? "lazy";
    const generatedFields = fieldNames.filter((f) => fields[f]!.generated === true);
    const prefixes = fieldNames.filter((f) => fields[f]!.prefix !== undefined).map((f) => [f, fields[f]!.prefix]);
    const restrictedFields = fieldNames.filter((f) => fields[f]!.restricted === true);
    const hash = hashString(
      stableStringify({
        shape: shapeHash,
        load,
        onDelete: Object.values(modelForward).map((r) => [r.name, r.onDelete]),
        eager: Object.values(modelForward).filter((r) => r.eager).map((r) => r.name),
        serverOnly: def.serverOnly === true || undefined,
        prefixes: prefixes.length ? prefixes : undefined,
        restricted: restrictedFields.length ? restrictedFields : undefined,
      }),
    );
    // A load by a restricted value would tell a viewer which row holds it.
    const uniqueFields = fieldNames.filter((f) => fields[f]!.unique === true && !fields[f]!.restricted);
    const loadKeys = [...new Set(["id", ...uniqueFields, ...Object.values(modelForward).map((r) => r.fk)])];
    result[name] = {
      name,
      fieldNames,
      fieldIndex,
      fields,
      forward: modelForward,
      inverse: inverse[name] ?? {},
      cascadingParents: Object.values(modelForward).filter((r) => r.onDelete === "cascade"),
      cascadingChildren: Object.values(inverse[name] ?? {}).filter((r) => r.onDelete === "cascade"),
      indexes,
      uniqueKeys,
      load,
      loadKeys,
      generatedFields,
      restrictedFields,
      archivable: def.options.archivable === true,
      serverOnly: def.serverOnly === true,
      idFrom: def.options.idFrom ? [...def.options.idFrom] : null,
      updatedAtFields: fieldNames.filter((f) => fields[f]!.updatedAt === true),
      hash,
      shapeHash,
      fieldHashes,
    };
  }
  return result;
}

function dedupeIndexes(indexes: string[][]): string[][] {
  const seen = new Set<string>();
  return indexes.filter((i) => {
    const key = i.join(",");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/* ------------------------------------------------------------------------------------------------
 * Type-level views of a schema
 * ---------------------------------------------------------------------------------------------- */

export type ModelNames<S extends AnySchema> = keyof S["models"] & string;
/** Models that reach clients: every model except `serverOnly` ones. */
export type ClientModelNames<S extends AnySchema> = { [K in ModelNames<S>]: S["models"][K]["serverOnly"] extends true ? never : K }[ModelNames<S>];
export type FieldsOf<S extends AnySchema, N extends ModelNames<S>> = S["models"][N]["fields"];

/** A model's unique keys, each its fields joined with commas: `"email"`, `"teamId,nameKey"`. */
export type UniqueKeysOf<S extends AnySchema, N extends ModelNames<S>> = NonNullable<S["models"][N]["__uniqueKeys"]>;

export type Row<S extends AnySchema, N extends ModelNames<S>> = {
  -readonly [K in keyof FieldsOf<S, N>]: FieldValue<FieldsOf<S, N>[K]>;
};

/** A row as a client holds it: restricted fields are `undefined` for viewers their field read rule doesn't allow. */
export type ClientRow<S extends AnySchema, N extends ModelNames<S>> = {
  -readonly [K in keyof FieldsOf<S, N>]: FieldIsRestricted<FieldsOf<S, N>[K]> extends true ? FieldValue<FieldsOf<S, N>[K]> | undefined : FieldValue<FieldsOf<S, N>[K]>;
};

/** Generated fields are left out: the database fills them in. */
type InsertOfFields<F extends Record<string, AnyField>> = {
  [K in keyof F as FieldIsGenerated<F[K]> extends true ? never : FieldIsOptionalOnInsert<F[K]> extends true ? never : K]: FieldValue<F[K]>;
} & {
  [K in keyof F as FieldIsGenerated<F[K]> extends true ? never : FieldIsOptionalOnInsert<F[K]> extends true ? K : never]?: FieldValue<F[K]>;
};

type WritableFields<F extends Record<string, AnyField>> = { [K in keyof F]: K extends "id" ? never : FieldIsGenerated<F[K]> extends true ? never : K }[keyof F];

export type Insert<S extends AnySchema, N extends ModelNames<S>> = Simplify<InsertOfFields<FieldsOf<S, N>>>;
/** Every field except `id` and generated ones. */
export type Update<S extends AnySchema, N extends ModelNames<S>> = Partial<Pick<Row<S, N>, WritableFields<FieldsOf<S, N>> & keyof Row<S, N>>>;

type Simplify<T> = { [K in keyof T]: T[K] } & {};

type SchemaEdges<S extends AnySchema> = S["edges"][number];

/** Model N as written; mapping over it keeps each property's declaration (go to definition, doc comments). */
type DeclaredOf<S extends AnySchema, N extends string> = N extends keyof S["models"] ? S["models"][N]["declared"] : {};

/** `child[as]` relations of model N: name → target model, nullability and key column. */
export type ForwardRelations<S extends AnySchema, N extends string> = {
  [K in keyof DeclaredOf<S, N> as DeclaredOf<S, N>[K] extends { readonly __relation: unknown } ? K : never]: DeclaredOf<S, N>[K] extends BelongsTo<
    infer Target,
    any,
    infer Key,
    infer Nullable,
    any,
    infer Unreadable
  >
    ? { target: Target; nullable: Nullable extends true ? true : Unreadable; fk: KeyColumn<K & string, Key> }
    : never;
};

/** `parent[inverse]` collections of model N: name → source model. */
export type InverseRelations<S extends AnySchema, N extends string> = {
  [E in Extract<SchemaEdges<S>, Edge<any, any, N, any, any, any>> as E["inverse"]]: {
    source: E["child"];
    fk: E["fk"];
  };
};

/* ------------------------------------------------------------------------------------------------
 * Snapshots and diffs (used by the migration runner's boot-time check and client upgrades)
 * ---------------------------------------------------------------------------------------------- */

export interface SchemaSnapshot {
  readonly hash: string;
  /** `shapeHash` is missing in snapshots written before 0.4, whose `hash` was the shape hash. */
  readonly models: Record<string, { hash: string; shapeHash?: string; fieldHashes: Record<string, string>; fields: Record<string, FieldConfig> }>;
}

/** The stored-data shape of a model in a snapshot (what migrations compare). */
export function snapshotShapeHash(snapshot: SchemaSnapshot, model: string): string | undefined {
  const entry = snapshot.models[model];
  return entry ? (entry.shapeHash ?? entry.hash) : undefined;
}

export function schemaSnapshot(s: AnySchema): SchemaSnapshot {
  return {
    hash: s.hash,
    models: Object.fromEntries(
      Object.values(s.meta).map((m) => [
        m.name,
        {
          hash: m.hash,
          shapeHash: m.shapeHash,
          fieldHashes: { ...m.fieldHashes },
          fields: Object.fromEntries(
            Object.entries(m.fields).map(([k, c]) => [k, { ...c, defaultValue: typeof c.defaultValue === "function" ? undefined : c.defaultValue }]),
          ),
        },
      ]),
    ),
  };
}

export type SchemaChange =
  | { readonly kind: "addModel" | "removeModel"; readonly model: string }
  | { readonly kind: "addField" | "removeField" | "changeField"; readonly model: string; readonly field: string }
  | { readonly kind: "relationsChanged"; readonly model: string };

export function diffSnapshots(from: SchemaSnapshot, to: SchemaSnapshot): SchemaChange[] {
  const changes: SchemaChange[] = [];
  for (const name of Object.keys(to.models)) {
    const before = from.models[name];
    const after = to.models[name]!;
    if (!before) {
      changes.push({ kind: "addModel", model: name });
      continue;
    }
    if (snapshotShapeHash(from, name) === snapshotShapeHash(to, name)) continue;
    let fieldChange = false;
    for (const field of Object.keys(after.fieldHashes)) {
      if (!(field in before.fieldHashes)) {
        changes.push({ kind: "addField", model: name, field });
        fieldChange = true;
      } else if (before.fieldHashes[field] !== after.fieldHashes[field]) {
        changes.push({ kind: "changeField", model: name, field });
        fieldChange = true;
      }
    }
    for (const field of Object.keys(before.fieldHashes)) {
      if (!(field in after.fieldHashes)) {
        changes.push({ kind: "removeField", model: name, field });
        fieldChange = true;
      }
    }
    if (!fieldChange) changes.push({ kind: "relationsChanged", model: name });
  }
  for (const name of Object.keys(from.models)) {
    if (!(name in to.models)) changes.push({ kind: "removeModel", model: name });
  }
  return changes;
}
