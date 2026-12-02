import { storageOf, type AnySchema, type ExternalModelStorage, type ExternalStorage } from "@clientdb/schema";
import type { PrismaDatamodel, PrismaField, PrismaModel } from "./dmmf";
import { idFromOf, isEngineModel, modelKey } from "./keys";

const NATIVE: Record<string, string> = {
  Text: "text",
  VarChar: "varchar",
  Char: "bpchar",
  Uuid: "uuid",
  Citext: "citext",
  Inet: "inet",
  Xml: "xml",
  Bit: "bit",
  VarBit: "varbit",
  Integer: "int4",
  SmallInt: "int2",
  Oid: "oid",
  BigInt: "int8",
  DoublePrecision: "float8",
  Real: "float4",
  Decimal: "numeric",
  Money: "money",
  Boolean: "bool",
  Timestamp: "timestamp",
  Timestamptz: "timestamptz",
  Date: "date",
  Time: "time",
  Timetz: "timetz",
  Json: "json",
  JsonB: "jsonb",
};

const DEFAULT_SQL: Record<string, string> = {
  String: "text",
  Int: "int4",
  BigInt: "int8",
  Float: "float8",
  Boolean: "bool",
  DateTime: "timestamp",
  Decimal: "numeric",
  Json: "jsonb",
};

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

function sqlType(dm: PrismaDatamodel, f: PrismaField): string {
  let base: string;
  if (f.kind === "enum") {
    const e = dm.enums.find((x) => x.name === f.type)!;
    base = quote(e.dbName ?? e.name);
  } else if (f.nativeType) {
    const native = NATIVE[f.nativeType[0]];
    if (!native) throw new Error(`${f.name}: unsupported native type @db.${f.nativeType[0]}`);
    base = native;
  } else base = DEFAULT_SQL[f.type] ?? "text";
  return f.isList ? `${base}[]` : base;
}

function conversion(f: PrismaField): ExternalModelStorage["columns"][string]["conversion"] {
  if (f.isList) return "plain";
  if (f.type === "DateTime") return "timestamp";
  if (f.type === "BigInt") return "bigint";
  if (f.type === "Decimal") return "decimal";
  if (f.type === "Json") return "json";
  return "plain";
}

/** Where each synced model of `schema` lives in the Prisma-managed database. */
export function prismaMapping(datamodel: PrismaDatamodel, schema: AnySchema): ExternalStorage {
  const models: Record<string, ExternalModelStorage> = {};
  for (const [key, meta] of Object.entries(schema.meta)) {
    const m = datamodel.models.find((x) => modelKey(x.name) === key);
    if (!m) throw new Error(`Schema model "${key}" is not in the Prisma datamodel`);
    const columns: Record<string, ExternalModelStorage["columns"][string]> = {};
    for (const field of meta.fieldNames) {
      const f = m.fields.find((x) => x.name === field);
      if (!f) {
        if (field === "id") continue;
        throw new Error(`${m.name}.${field} is not in the Prisma datamodel`);
      }
      columns[field] = { column: f.dbName ?? f.name, sqlType: sqlType(datamodel, f), conversion: conversion(f) };
    }
    models[key] = {
      table: m.dbName ?? m.name,
      columns,
      key: idFromOf(m) ?? ["id"],
      updatedAt: m.fields.filter((f) => f.isUpdatedAt && f.name in columns).map((f) => f.name),
      requiredOmitted: m.fields
        .filter((f) => (f.kind === "scalar" || f.kind === "enum") && !(f.name in columns) && f.isRequired && !f.hasDefaultValue && !f.isUpdatedAt && !f.isId)
        .map((f) => f.name),
    };
  }
  return { kind: "external", models, revSequence: "clientdb_revision_id_seq" };
}

interface CaptureTarget {
  readonly model: string;
  readonly table: string;
  readonly keyColumns: readonly string[];
}

/**
 * SQL for statement-level triggers on every app table: each insert, update and delete records the changed
 * ids in `clientdb_changes` (in the writing transaction), which the engine turns into sync-log entries. Writes
 * the engine makes itself are skipped (`clientdb.writer = 'engine'`). Idempotent: re-apply it after adding models.
 */
export function prismaTriggersSql(datamodel: PrismaDatamodel): string {
  const targets = datamodel.models
    .filter((m) => !isEngineModel(m))
    .map((m) => ({ model: modelKey(m.name), table: m.dbName ?? m.name, keyColumns: (idFromOf(m) ?? ["id"]).map((field) => columnOf(m, field)) }));
  return captureTriggersSql(targets, "schema.prisma (every app table)");
}

/**
 * The capture triggers for the models clients receive (not `serverOnly`) of a schema built by `fromPrisma`, and
 * drops the capture triggers of every other table: re-apply it whenever the schema starts or stops syncing a model.
 */
export function syncedTriggersSql(schema: AnySchema): string {
  const storage = storageOf(schema);
  if (!storage) throw new Error("clientdb-prisma triggers: the schema isn't built by fromPrisma (it has no Prisma tables)");
  const targets = Object.entries(storage.models)
    .filter(([model]) => !schema.meta[model]!.serverOnly)
    .map(([model, stored]) => ({
      model,
      table: stored.table,
      keyColumns: stored.key.map((field) => {
        const column = stored.columns[field]?.column;
        if (!column) throw new Error(`clientdb-prisma triggers: ${model}'s key field "${field}" isn't synced`);
        return column;
      }),
    }));
  const tables = targets.map((target) => `'${target.table.replaceAll("'", "''")}'`).join(", ") || "NULL";
  return [
    captureTriggersSql(targets, "the clientdb schema (synced models only)"),
    "-- Tables that no longer sync keep no capture triggers.",
    "DO $$",
    "DECLARE captured record;",
    "BEGIN",
    "  FOR captured IN",
    "    SELECT DISTINCT t.tgrelid::regclass AS relation, p.proname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid",
    `    WHERE t.tgname IN ('clientdb_capture_insert', 'clientdb_capture_update', 'clientdb_capture_delete') AND c.relname NOT IN (${tables})`,
    "  LOOP",
    "    EXECUTE format('DROP TRIGGER IF EXISTS clientdb_capture_insert ON %s', captured.relation);",
    "    EXECUTE format('DROP TRIGGER IF EXISTS clientdb_capture_update ON %s', captured.relation);",
    "    EXECUTE format('DROP TRIGGER IF EXISTS clientdb_capture_delete ON %s', captured.relation);",
    "    EXECUTE format('DROP FUNCTION IF EXISTS %I()', captured.proname);",
    "  END LOOP;",
    "END $$;",
    "",
  ].join("\n");
}

function captureTriggersSql(targets: readonly CaptureTarget[], source: string): string {
  const out = [
    "-- clientdb: capture writes made outside clientdb (Prisma Client, raw SQL, other services) so clients receive them.",
    `-- Generated by @clientdb/prisma from ${source}. Apply it as a migration; re-apply after adding models.`,
    "",
  ];
  for (const { model, table, keyColumns } of targets) {
    const key = keyColumns.map(quote);
    const id = key.length === 1 ? `${key[0]}::text` : key.map((k) => `${k}::text`).join(" || '|' || ");
    const fn = quote(`clientdb_capture_${table}`);
    out.push(
      `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$`,
      `BEGIN`,
      `  IF current_setting('clientdb.writer', true) = 'engine' THEN RETURN NULL; END IF;`,
      `  IF TG_OP = 'DELETE' THEN`,
      `    INSERT INTO clientdb_changes (model, row_id) SELECT '${model}', ${id} FROM clientdb_old;`,
      `  ELSE`,
      `    INSERT INTO clientdb_changes (model, row_id) SELECT '${model}', ${id} FROM clientdb_new;`,
      `  END IF;`,
      `  RETURN NULL;`,
      `END $$;`,
      `DROP TRIGGER IF EXISTS clientdb_capture_insert ON ${quote(table)};`,
      `CREATE TRIGGER clientdb_capture_insert AFTER INSERT ON ${quote(table)} REFERENCING NEW TABLE AS clientdb_new FOR EACH STATEMENT EXECUTE FUNCTION ${fn}();`,
      `DROP TRIGGER IF EXISTS clientdb_capture_update ON ${quote(table)};`,
      `CREATE TRIGGER clientdb_capture_update AFTER UPDATE ON ${quote(table)} REFERENCING NEW TABLE AS clientdb_new FOR EACH STATEMENT EXECUTE FUNCTION ${fn}();`,
      `DROP TRIGGER IF EXISTS clientdb_capture_delete ON ${quote(table)};`,
      `CREATE TRIGGER clientdb_capture_delete AFTER DELETE ON ${quote(table)} REFERENCING OLD TABLE AS clientdb_old FOR EACH STATEMENT EXECUTE FUNCTION ${fn}();`,
      "",
    );
  }
  return out.join("\n");
}

function columnOf(m: PrismaModel, field: string): string {
  const f = m.fields.find((x) => x.name === field);
  if (!f) throw new Error(`${m.name}.${field} is not in the Prisma datamodel`);
  return f.dbName ?? f.name;
}
