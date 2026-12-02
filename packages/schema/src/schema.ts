import type { AnyField, FieldConfig, FieldIsOptionalOnInsert, FieldValue } from "./fields";
import { hashString, stableStringify } from "./hash";
import type { AnyModel, LoadStrategy } from "./model";
import { createRelationBuilder, type AnyEdge, type Edge, type OnDelete, type RelationBuilder, type ValidateEdges } from "./relations";

export interface ForwardRelationMeta {
  readonly name: string;
  readonly fk: string;
  readonly target: string;
  readonly nullable: boolean;
  readonly owned: boolean;
  readonly onDelete: OnDelete;
}

export interface InverseRelationMeta {
  readonly name: string;
  readonly source: string;
  readonly fk: string;
  readonly owned: boolean;
}

export interface ModelMeta {
  readonly name: string;
  /** Ordered field names; `id` is always slot 0. Rows are stored as arrays in this order. */
  readonly fieldNames: readonly string[];
  readonly fieldIndex: Readonly<Record<string, number>>;
  readonly fields: Readonly<Record<string, FieldConfig>>;
  readonly forward: Readonly<Record<string, ForwardRelationMeta>>;
  readonly inverse: Readonly<Record<string, InverseRelationMeta>>;
  /** The owning relation, if this model is owned by a parent. */
  readonly owner: ForwardRelationMeta | null;
  readonly ownedChildren: readonly InverseRelationMeta[];
  /** Index key lists; every FK is indexed automatically. */
  readonly indexes: readonly (readonly string[])[];
  readonly load: LoadStrategy;
  /** `load: "partial"`: the foreign keys rows load by (one per relation to a parent); otherwise empty. */
  readonly loadKeys: readonly string[];
  readonly archivable: boolean;
  /** Never synced to clients (`serverOnly: true`). */
  readonly serverOnly: boolean;
  /** Fields the `id` is derived from (joined with `|`), or null when `id` is stored as such. */
  readonly idFrom: readonly string[] | null;
  readonly updatedAtFields: readonly string[];
  /** Everything a client must agree on: fields, relations (with `onDelete`) and `load`. */
  readonly hash: string;
  /** Fields and relations without `onDelete` and `load`: what the stored data depends on (migrations). */
  readonly shapeHash: string;
  readonly fieldHashes: Readonly<Record<string, string>>;
}

export interface Schema<
  M extends Record<string, AnyModel> = Record<string, AnyModel>,
  E extends readonly AnyEdge[] = readonly AnyEdge[],
  V extends string = string,
> {
  readonly models: M;
  readonly edges: E;
  readonly meta: Readonly<Record<keyof M & string, ModelMeta>>;
  readonly hash: string;
  /** The model whose rows are the signed-in users (`db.$viewer`, `$.viewer`), or null when there is none. */
  readonly viewer: V | null;
}

export type AnySchema = Schema<Record<string, AnyModel>, readonly AnyEdge[], string>;

/** The viewer model of a schema (`never` when it has none). */
export type ViewerModel<S extends AnySchema> = S extends Schema<any, any, infer V> ? (string extends V ? never : V) : never;

/** `{ viewer }` when given, else `"user"` when the schema has a `user` model. */
type DefaultViewer<M, O> = O extends { readonly viewer: infer V extends string } ? V : "user" extends keyof M ? "user" : never;

export interface SchemaOptions<M> {
  /** The model whose rows are the signed-in users. Default: the `user` model, when there is one. */
  readonly viewer?: keyof M & string;
}

type ModelMap<M> = { [K in keyof M]: M[K] extends AnyModel ? (M[K]["name"] extends K ? M[K] : never) : never };

export function schema<M extends Record<string, AnyModel> & ModelMap<M>, const E extends readonly AnyEdge[] = [], const O extends SchemaOptions<M> = {}>(
  models: M,
  relations?: (r: RelationBuilder<M>) => E & ValidateEdges<M, E>,
  options?: O,
): Schema<M, E, DefaultViewer<M, O>> {
  const edges = (relations ? relations(createRelationBuilder<M>()) : []) as E;
  const meta = buildMeta(models, edges);
  const hash = hashString(stableStringify(Object.values(meta).map((m) => [m.name, m.hash])));
  const viewer = options?.viewer ?? (meta.user && !meta.user.serverOnly ? "user" : null);
  if (viewer !== null && !meta[viewer]) throw new Error(`schema: unknown viewer model "${viewer}"`);
  if (viewer !== null && meta[viewer]!.serverOnly) throw new Error(`schema: the viewer model "${viewer}" can't be serverOnly`);
  return { models, edges, meta: meta as Schema<M, E>["meta"], hash, viewer: viewer as never };
}

function fieldSignature(config: FieldConfig) {
  return { kind: config.kind, nullable: config.nullable, values: config.values };
}

function buildMeta(models: Record<string, AnyModel>, edges: readonly AnyEdge[]): Record<string, ModelMeta> {
  const result: Record<string, ModelMeta> = {};
  const props = new Map<string, string>();

  for (const [key, def] of Object.entries(models)) {
    if (key !== def.name) throw new Error(`Schema key "${key}" must match model name "${def.name}"`);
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
    if (!models[edge.child] || !models[edge.parent]) throw new Error(`Relation "${edge.as}" references a model outside this schema`);
    claim(edge.child, edge.as, "relation");
    claim(edge.parent, edge.inverse, "inverse");
    (forward[edge.child] ??= {})[edge.as] = {
      name: edge.as,
      fk: edge.fk,
      target: edge.parent,
      nullable: edge.nullable,
      owned: edge.owned,
      onDelete: edge.onDelete,
    };
    (inverse[edge.parent] ??= {})[edge.inverse] = { name: edge.inverse, source: edge.child, fk: edge.fk, owned: edge.owned };
  }

  for (const [name, def] of Object.entries(models)) {
    const fieldNames = ["id", ...Object.keys(def.fields).filter((f) => f !== "id")];
    const fieldIndex = Object.fromEntries(fieldNames.map((f, i) => [f, i]));
    const fields = Object.fromEntries(fieldNames.map((f) => [f, def.fields[f]!.config]));
    const modelForward = forward[name] ?? {};
    const owners = Object.values(modelForward).filter((r) => r.owned);
    if (owners.length > 1) throw new Error(`Model "${name}" has more than one owner relation`);
    const fkIndexes = Object.values(modelForward).map((r) => [r.fk]);
    const declared = (def.options.indexes ?? []).map((i) => [...i]);
    const indexed = fieldNames.filter((f) => fields[f]!.indexed && f !== "id").map((f) => [f]);
    const indexes = dedupeIndexes([...fkIndexes, ...declared, ...indexed]);
    const fieldHashes = Object.fromEntries(fieldNames.map((f) => [f, hashString(stableStringify(fieldSignature(fields[f]!)))]));
    // The fifth slot was `inheritAccess` (always equal to `owned` unless disabled); kept so hashes stay stable.
    const relationsSignature = Object.values(modelForward).map((r) => [r.name, r.fk, r.target, r.owned, r.owned]);
    const shapeHash = hashString(stableStringify({ fieldNames, fieldHashes, relationsSignature }));
    const load = def.options.load ?? "eager";
    const hash = hashString(
      stableStringify({ shape: shapeHash, load, onDelete: Object.values(modelForward).map((r) => [r.name, r.onDelete]), serverOnly: def.serverOnly === true || undefined }),
    );
    const loadKeys = load === "partial" ? [...new Set(Object.values(modelForward).map((r) => r.fk))] : [];
    if (load === "partial" && loadKeys.length === 0) {
      throw new Error(`Model "${name}" is load: "partial" but has no relation to a parent to load by; use load: "lazy"`);
    }
    result[name] = {
      name,
      fieldNames,
      fieldIndex,
      fields,
      forward: modelForward,
      inverse: inverse[name] ?? {},
      owner: owners[0] ?? null,
      ownedChildren: Object.values(inverse[name] ?? {}).filter((r) => r.owned),
      indexes,
      load,
      loadKeys,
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

export type Row<S extends AnySchema, N extends ModelNames<S>> = {
  -readonly [K in keyof FieldsOf<S, N>]: FieldValue<FieldsOf<S, N>[K]>;
};

type InsertOfFields<F extends Record<string, AnyField>> = {
  [K in keyof F as FieldIsOptionalOnInsert<F[K]> extends true ? never : K]: FieldValue<F[K]>;
} & {
  [K in keyof F as FieldIsOptionalOnInsert<F[K]> extends true ? K : never]?: FieldValue<F[K]>;
};

export type Insert<S extends AnySchema, N extends ModelNames<S>> = Simplify<InsertOfFields<FieldsOf<S, N>>>;
export type Update<S extends AnySchema, N extends ModelNames<S>> = Partial<Omit<Row<S, N>, "id">>;

type Simplify<T> = { [K in keyof T]: T[K] } & {};

type EdgesOf<S extends AnySchema> = S["edges"][number];

/** `child[as]` relations of model N: name → target model and nullability. */
export type ForwardRelations<S extends AnySchema, N extends string> = {
  [E in Extract<EdgesOf<S>, Edge<N, any, any, any, any, any, any>> as E["as"]]: {
    target: E["parent"];
    nullable: E["nullable"];
    fk: E["fk"];
  };
};

/** `parent[inverse]` collections of model N: name → source model. */
export type InverseRelations<S extends AnySchema, N extends string> = {
  [E in Extract<EdgesOf<S>, Edge<any, any, N, any, any, any, any>> as E["inverse"]]: {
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
