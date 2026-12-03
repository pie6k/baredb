import { t, type AnyField, type FieldConfig, type FieldKind } from "./fields";
import { model, type AnyModelInput, type LoadMode } from "./model";
import type { AnyBelongsTo, OnDelete } from "./relations";
import { createSchema, type AnySchema } from "./schema";

/**
 * The language-neutral schema (`clientdb.schema.json`): what every client implementation and code
 * generator reads. Field order is the wire order of row arrays.
 */
export interface SchemaIR {
  readonly format: "clientdb.schema";
  readonly version: 2;
  readonly hash: string;
  readonly models: readonly ModelIR[];
  readonly relations: readonly RelationIR[];
}

export interface ModelIR {
  readonly name: string;
  readonly hash: string;
  readonly load: LoadMode;
  /** The fields a lazy load can name (`id`, unique fields, foreign keys); a read by any other field loads the whole model. */
  readonly loadKeys: readonly string[];
  readonly serverOnly: boolean;
  readonly archivable: boolean;
  readonly idFrom: readonly string[] | null;
  readonly updatedAt: readonly string[];
  readonly indexes: readonly (readonly string[])[];
  readonly fields: readonly FieldIR[];
}

export type DefaultIR = { readonly kind: "now" } | { readonly kind: "uuid" } | { readonly kind: "value"; readonly value: unknown } | { readonly kind: "computed" };

export interface FieldIR {
  readonly name: string;
  readonly kind: FieldKind;
  readonly nullable: boolean;
  /** `id` fields always default to a new UUIDv7, after the prefix if any (or the joined `idFrom` fields). */
  readonly default: DefaultIR | null;
  readonly values?: readonly string[];
  readonly indexed: boolean;
  readonly unique: boolean;
  /** Filled in by the database: clients never send it, and it is null until the insert is confirmed. */
  readonly generated: boolean;
  /** Generated uuids (the id, `uuid` defaults) are `<prefix>_<UUIDv7>`. */
  readonly prefix?: string;
  /** Only viewers its field read rule allows receive its value; for others it is hidden (`undefined` on clients). */
  readonly restricted?: true;
  readonly hash: string;
}

export interface RelationIR {
  readonly child: string;
  readonly fk: string;
  readonly parent: string;
  readonly as: string;
  readonly inverse: string;
  readonly nullable: boolean;
  readonly onDelete: OnDelete;
  /** Children come along whenever their parent row arrives on a device. */
  readonly eager: boolean;
  /** The parent may be unreadable where the child is readable: clients type the relation as optional. */
  readonly mayBeUnreadable?: true;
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
    loadKeys: meta.loadKeys,
    serverOnly: meta.serverOnly,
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
        unique: config.unique === true,
        generated: config.generated === true,
        ...(config.prefix !== undefined ? { prefix: config.prefix } : {}),
        ...(config.restricted ? { restricted: true as const } : {}),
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
    onDelete: e.onDelete,
    eager: e.eager,
    ...(e.mayBeUnreadable ? { mayBeUnreadable: true as const } : {}),
  }));
  return { format: "clientdb.schema", version: 2, hash: s.hash, models, relations };
}

function fieldFromIR(f: FieldIR, updatedAt: boolean): AnyField {
  let field: AnyField;
  switch (f.kind) {
    case "id":
      return t.uuid(f.prefix === undefined ? {} : { prefix: f.prefix }).id();
    case "string":
      field = t.string();
      break;
    case "uuid":
      field = t.uuid(f.prefix === undefined ? {} : { prefix: f.prefix });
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
    case "decimal":
      field = t.decimal();
      break;
  }
  if (f.nullable) field = field.nullable();
  if (f.default?.kind === "now") field = (field as never as ReturnType<typeof t.timestamp>).defaultNow();
  else if (f.default?.kind === "uuid") field = (field as never as ReturnType<typeof t.string>).defaultUuid();
  else if (f.default?.kind === "value") field = field.default(f.default.value as never);
  else if (f.default?.kind === "computed") field = field.default(undefined as never);
  if (updatedAt) field = (field as never as ReturnType<typeof t.timestamp>).updatedAt();
  if (f.indexed) field = field.indexed();
  if (f.unique) field = field.unique();
  if (f.generated) field = (field as never as ReturnType<typeof t.number>).generated();
  if (f.restricted) field = field.restricted();
  return field;
}

/** Rebuilds a runtime schema from its IR (same field order, relations and hashes). */
export function schemaFromIR(ir: SchemaIR): AnySchema {
  const models: Record<string, AnyModelInput> = {};
  for (const m of ir.models) {
    const relations = new Map(ir.relations.filter((relation) => relation.child === m.name).map((relation) => [relation.fk, relation]));
    const declared: Record<string, AnyField | AnyBelongsTo> = {};
    for (const f of m.fields) {
      if ((f.kind === "id" && f.prefix === undefined) || (m.archivable && (f.name === "archivedAt" || f.name === "archivedBy"))) continue;
      const relation = relations.get(f.name);
      if (!relation) {
        declared[f.name] = fieldFromIR(f, m.updatedAt.includes(f.name));
        continue;
      }
      let belongsTo = t.belongsTo(relation.parent, {
        inverse: relation.inverse,
        foreignKey: relation.fk,
        onDelete: relation.onDelete,
        ...(relation.eager ? { eager: true } : {}),
      } as never) as AnyBelongsTo;
      if (relation.mayBeUnreadable) belongsTo = (belongsTo as unknown as { mayBeUnreadable(): AnyBelongsTo }).mayBeUnreadable();
      declared[relation.as] = relation.nullable ? (belongsTo as unknown as { nullable(): AnyBelongsTo }).nullable() : belongsTo;
    }
    models[m.name] = model(declared as never, {
      load: m.load,
      serverOnly: m.serverOnly,
      ...(m.archivable ? { archivable: true } : {}),
      ...(m.idFrom ? { idFrom: m.idFrom } : {}),
      ...(m.indexes.length ? { indexes: m.indexes } : {}),
    } as never);
  }
  const built = createSchema(models as never) as AnySchema;
  if (built.hash !== ir.hash) throw new Error(`Schema IR hash mismatch: ${built.hash} vs ${ir.hash}`);
  return built;
}
