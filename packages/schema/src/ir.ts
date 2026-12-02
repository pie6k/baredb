import { t, type AnyField, type FieldConfig, type FieldKind } from "./fields";
import { model, type AnyModel, type ArchivableOptions, type LoadStrategy } from "./model";
import type { OnDelete } from "./relations";
import { schema, type AnySchema } from "./schema";

/**
 * The language-neutral schema (`clientdb.schema.json`): what every client implementation and code
 * generator reads. Field order is the wire order of row arrays.
 */
export interface SchemaIR {
  readonly format: "clientdb.schema";
  readonly version: 1;
  readonly hash: string;
  readonly models: readonly ModelIR[];
  readonly relations: readonly RelationIR[];
}

export interface ModelIR {
  readonly name: string;
  readonly hash: string;
  readonly load: LoadStrategy;
  readonly sync: boolean;
  readonly archivable: ArchivableOptions | null;
  readonly idFrom: readonly string[] | null;
  readonly updatedAt: readonly string[];
  readonly indexes: readonly (readonly string[])[];
  readonly fields: readonly FieldIR[];
}

export type DefaultIR = { readonly kind: "now" } | { readonly kind: "uuid" } | { readonly kind: "viewer" } | { readonly kind: "value"; readonly value: unknown } | { readonly kind: "computed" };

export interface FieldIR {
  readonly name: string;
  readonly kind: FieldKind;
  readonly nullable: boolean;
  /** `id` fields always default to a new UUIDv7 (or the joined `idFrom` fields). */
  readonly default: DefaultIR | null;
  readonly values?: readonly string[];
  readonly indexed: boolean;
  readonly hash: string;
}

export interface RelationIR {
  readonly child: string;
  readonly fk: string;
  readonly parent: string;
  readonly as: string;
  readonly inverse: string;
  readonly nullable: boolean;
  readonly owned: boolean;
  readonly inheritAccess: boolean;
  readonly onDelete: OnDelete;
}

function defaultIR(config: FieldConfig): DefaultIR | null {
  if (config.kind === "id" || !config.hasDefault) return null;
  if (config.defaultKind) return { kind: config.defaultKind };
  // Functions can't be exported; clients in other languages must receive the value explicitly.
  return typeof config.defaultValue === "function" ? { kind: "computed" } : { kind: "value", value: config.defaultValue ?? null };
}

export function exportSchema(s: AnySchema): SchemaIR {
  const models: ModelIR[] = Object.values(s.meta).map((meta) => ({
    name: meta.name,
    hash: meta.hash,
    load: meta.load,
    sync: meta.sync,
    archivable: meta.archivable,
    idFrom: meta.idFrom,
    updatedAt: meta.updatedAtFields,
    indexes: s.models[meta.name]!.options.indexes ?? [],
    fields: meta.fieldNames.map((name) => {
      const config = meta.fields[name]!;
      return {
        name,
        kind: config.kind,
        nullable: config.nullable,
        default: defaultIR(config),
        ...(config.values ? { values: config.values } : {}),
        indexed: config.indexed,
        hash: meta.fieldHashes[name]!,
      };
    }),
  }));
  const relations: RelationIR[] = s.edges.map((e) => ({
    child: e.child,
    fk: e.fk,
    parent: e.parent,
    as: e.as,
    inverse: e.inverse,
    nullable: e.nullable,
    owned: e.owned,
    inheritAccess: e.inheritAccess,
    onDelete: e.onDelete,
  }));
  return { format: "clientdb.schema", version: 1, hash: s.hash, models, relations };
}

function fieldFromIR(f: FieldIR): AnyField {
  let field: AnyField;
  switch (f.kind) {
    case "id":
      return t.id();
    case "string":
      field = t.string();
      break;
    case "uuid":
      field = t.uuid();
      break;
    case "number":
      field = t.number();
      break;
    case "boolean":
      field = t.boolean();
      break;
    case "timestamp":
      field = t.timestamp();
      break;
    case "enum":
      field = t.enum(f.values as [string, ...string[]]);
      break;
    case "json":
      field = t.json();
      break;
  }
  if (f.nullable) field = field.nullable();
  if (f.default?.kind === "now") field = (field as never as ReturnType<typeof t.timestamp>).defaultNow();
  else if (f.default?.kind === "uuid") field = (field as never as ReturnType<typeof t.string>).defaultUuid();
  else if (f.default?.kind === "viewer") field = (field as never as ReturnType<typeof t.string>).viewer();
  else if (f.default?.kind === "value") field = field.default(f.default.value as never);
  else if (f.default?.kind === "computed") field = field.default(undefined as never);
  if (f.indexed) field = field.indexed();
  return field;
}

/** Rebuilds a runtime schema from its IR (same field order, relations and hashes). */
export function schemaFromIR(ir: SchemaIR): AnySchema {
  const models: Record<string, AnyModel> = {};
  for (const m of ir.models) {
    const fields: Record<string, AnyField> = {};
    for (const f of m.fields) {
      if (m.archivable && (f.name === "archivedAt" || f.name === "archivedBy")) continue;
      fields[f.name] = fieldFromIR(f);
    }
    models[m.name] = model(m.name, fields as never, {
      load: m.load,
      sync: m.sync,
      ...(m.archivable ? { archivable: m.archivable } : {}),
      ...(m.idFrom ? { idFrom: m.idFrom } : {}),
      ...(m.updatedAt.length ? { updatedAt: m.updatedAt } : {}),
      ...(m.indexes.length ? { indexes: m.indexes } : {}),
    } as never);
  }
  const built = schema(models as never, (r) =>
    ir.relations.map((e) =>
      r.belongsTo(models[e.child] as never, e.fk as never, models[e.parent] as never, {
        as: e.as,
        inverse: e.inverse,
        ...(e.owned ? { owned: e.inheritAccess ? true : { inheritAccess: false } } : { onDelete: e.onDelete }),
      } as never),
    ) as never,
  ) as AnySchema;
  if (built.hash !== ir.hash) throw new Error(`Schema IR hash mismatch: ${built.hash} vs ${ir.hash}`);
  return built;
}
