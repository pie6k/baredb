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

function sqlType(datamodel: PrismaDatamodel, field: PrismaField): string {
  let base: string;
  if (field.kind === "enum") {
    const prismaEnum = datamodel.enums.find((candidate) => candidate.name === field.type)!;
    base = quote(prismaEnum.dbName ?? prismaEnum.name);
  } else if (field.nativeType) {
    const native = NATIVE[field.nativeType[0]];
    if (!native) throw new Error(`${field.name}: unsupported native type @db.${field.nativeType[0]}`);
    base = native;
  } else base = DEFAULT_SQL[field.type] ?? "text";
  return field.isList ? `${base}[]` : base;
}

function conversion(field: PrismaField): ExternalModelStorage["columns"][string]["conversion"] {
  if (field.isList) return "plain";
  if (field.type === "DateTime") return "timestamp";
  if (field.type === "BigInt") return "bigint";
  if (field.type === "Decimal") return "decimal";
  if (field.type === "Json") return "json";
  return "plain";
}

/** Where each synced model of `schema` lives in the Prisma-managed database. */
export function prismaMapping(datamodel: PrismaDatamodel, schema: AnySchema): ExternalStorage {
  const models: Record<string, ExternalModelStorage> = {};
  for (const [key, meta] of Object.entries(schema.meta)) {
    const prismaModel = datamodel.models.find((candidate) => modelKey(candidate.name) === key);
    if (!prismaModel) throw new Error(`Schema model "${key}" is not in the Prisma datamodel`);
    const columns: Record<string, ExternalModelStorage["columns"][string]> = {};
    for (const name of meta.fieldNames) {
      const field = prismaModel.fields.find((candidate) => candidate.name === name);
      if (!field) {
        if (name === "id") continue;
        throw new Error(`${prismaModel.name}.${name} is not in the Prisma datamodel`);
      }
      columns[name] = { column: field.dbName ?? field.name, sqlType: sqlType(datamodel, field), conversion: conversion(field) };
    }
    models[key] = {
      table: prismaModel.dbName ?? prismaModel.name,
      columns,
      key: idFromOf(prismaModel) ?? ["id"],
      updatedAt: prismaModel.fields.filter((field) => field.isUpdatedAt && field.name in columns).map((field) => field.name),
      requiredOmitted: prismaModel.fields
        .filter((field) => (field.kind === "scalar" || field.kind === "enum") && !(field.name in columns) && field.isRequired && !field.hasDefaultValue && !field.isUpdatedAt && !field.isId)
        .map((field) => field.name),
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
    .filter((prismaModel) => !isEngineModel(prismaModel))
    .map((prismaModel) => ({
      model: modelKey(prismaModel.name),
      table: prismaModel.dbName ?? prismaModel.name,
      keyColumns: (idFromOf(prismaModel) ?? ["id"]).map((field) => columnOf(prismaModel, field)),
    }));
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
    const id = key.map((column) => `${column}::text`).join(" || '|' || ");
    const capture = quote(`clientdb_capture_${table}`);
    out.push(
      `CREATE OR REPLACE FUNCTION ${capture}() RETURNS trigger LANGUAGE plpgsql AS $$`,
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
      `CREATE TRIGGER clientdb_capture_insert AFTER INSERT ON ${quote(table)} REFERENCING NEW TABLE AS clientdb_new FOR EACH STATEMENT EXECUTE FUNCTION ${capture}();`,
      `DROP TRIGGER IF EXISTS clientdb_capture_update ON ${quote(table)};`,
      `CREATE TRIGGER clientdb_capture_update AFTER UPDATE ON ${quote(table)} REFERENCING NEW TABLE AS clientdb_new FOR EACH STATEMENT EXECUTE FUNCTION ${capture}();`,
      `DROP TRIGGER IF EXISTS clientdb_capture_delete ON ${quote(table)};`,
      `CREATE TRIGGER clientdb_capture_delete AFTER DELETE ON ${quote(table)} REFERENCING OLD TABLE AS clientdb_old FOR EACH STATEMENT EXECUTE FUNCTION ${capture}();`,
      "",
    );
  }
  return out.join("\n");
}

function columnOf(prismaModel: PrismaModel, name: string): string {
  const field = prismaModel.fields.find((candidate) => candidate.name === name);
  if (!field) throw new Error(`${prismaModel.name}.${name} is not in the Prisma datamodel`);
  return field.dbName ?? field.name;
}
