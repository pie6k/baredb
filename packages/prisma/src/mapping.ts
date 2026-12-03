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
 * SQL for statement-level triggers on every app table: each insert, update, delete and truncate records the changed
 * ids in `clientdb_changes` (in the writing transaction), which the engine turns into sync-log entries. Statements
 * the engine runs itself are skipped (`clientdb.writer = 'engine'`), but not what they cause in turn (foreign-key
 * cascades, the app's triggers). Idempotent: re-apply it after adding models.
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
 * The capture triggers for every model of a schema built by `fromPrisma`, `serverOnly` ones included (rules read
 * them, so their writes re-route rows and memberships), and drops the capture triggers of every other table:
 * re-apply it whenever the schema gains or loses a model.
 */
export function schemaTriggersSql(schema: AnySchema): string {
  const storage = storageOf(schema);
  if (!storage) throw new Error("clientdb-prisma triggers: the schema isn't built by fromPrisma (it has no Prisma tables)");
  const targets = Object.entries(storage.models).map(([model, stored]) => ({
    model,
    table: stored.table,
    keyColumns: stored.key.map((field) => {
      const column = stored.columns[field]?.column;
      if (!column) throw new Error(`clientdb-prisma triggers: ${model}'s key field "${field}" isn't in the schema (omitted?)`);
      return column;
    }),
  }));
  const tables = targets.map((target) => `'${target.table.replaceAll("'", "''")}'`).join(", ") || "NULL";
  return [
    captureTriggersSql(targets, "the clientdb schema (its models only)"),
    "-- Tables no model maps to keep no capture triggers.",
    "DO $$",
    "DECLARE captured record;",
    "BEGIN",
    "  FOR captured IN",
    "    SELECT DISTINCT t.tgrelid::regclass AS relation, p.proname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid",
    `    WHERE t.tgname IN ('clientdb_capture_insert', 'clientdb_capture_update', 'clientdb_capture_delete', 'clientdb_capture_truncate', 'clientdb_capture_cascade') AND c.relname NOT IN (${tables})`,
    "  LOOP",
    "    EXECUTE format('DROP TRIGGER IF EXISTS clientdb_capture_insert ON %s', captured.relation);",
    "    EXECUTE format('DROP TRIGGER IF EXISTS clientdb_capture_update ON %s', captured.relation);",
    "    EXECUTE format('DROP TRIGGER IF EXISTS clientdb_capture_delete ON %s', captured.relation);",
    "    EXECUTE format('DROP TRIGGER IF EXISTS clientdb_capture_truncate ON %s', captured.relation);",
    "    EXECUTE format('DROP TRIGGER IF EXISTS clientdb_capture_cascade ON %s', captured.relation);",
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
    const cascade = quote(`clientdb_cascade_${table}`);
    const rowId = (record: "OLD" | "NEW") => key.map((column) => `${record}.${column}::text`).join(" || '|' || ");
    out.push(
      `CREATE OR REPLACE FUNCTION ${capture}() RETURNS trigger LANGUAGE plpgsql AS $$`,
      `BEGIN`,
      `  IF current_setting('clientdb.writer', true) = 'engine' THEN RETURN NULL; END IF;`,
      `  IF TG_OP = 'INSERT' THEN`,
      `    INSERT INTO clientdb_changes (model, row_id) SELECT '${model}', ${id} FROM clientdb_new;`,
      `  ELSIF TG_OP = 'UPDATE' THEN`,
      // Old ids too: an update that changes the key deletes the old row.
      `    INSERT INTO clientdb_changes (model, row_id) SELECT '${model}', ${id} FROM clientdb_new UNION SELECT '${model}', ${id} FROM clientdb_old;`,
      `  ELSIF TG_OP = 'DELETE' THEN`,
      `    INSERT INTO clientdb_changes (model, row_id) SELECT '${model}', ${id} FROM clientdb_old;`,
      `  ELSE`,
      // TRUNCATE has no transition table: every row clientdb tracked is gone.
      `    INSERT INTO clientdb_changes (model, row_id) SELECT model, id FROM clientdb_row WHERE model = '${model}';`,
      `  END IF;`,
      // Wakes the engine's sequencer on commit (repeated notifications in one transaction collapse into one).
      `  PERFORM pg_notify('clientdb_sequence', '');`,
      `  RETURN NULL;`,
      `END $$;`,
      `DROP TRIGGER IF EXISTS clientdb_capture_insert ON ${quote(table)};`,
      `CREATE TRIGGER clientdb_capture_insert AFTER INSERT ON ${quote(table)} REFERENCING NEW TABLE AS clientdb_new FOR EACH STATEMENT EXECUTE FUNCTION ${capture}();`,
      `DROP TRIGGER IF EXISTS clientdb_capture_update ON ${quote(table)};`,
      `CREATE TRIGGER clientdb_capture_update AFTER UPDATE ON ${quote(table)} REFERENCING OLD TABLE AS clientdb_old NEW TABLE AS clientdb_new FOR EACH STATEMENT EXECUTE FUNCTION ${capture}();`,
      `DROP TRIGGER IF EXISTS clientdb_capture_delete ON ${quote(table)};`,
      `CREATE TRIGGER clientdb_capture_delete AFTER DELETE ON ${quote(table)} REFERENCING OLD TABLE AS clientdb_old FOR EACH STATEMENT EXECUTE FUNCTION ${capture}();`,
      `DROP TRIGGER IF EXISTS clientdb_capture_truncate ON ${quote(table)};`,
      `CREATE TRIGGER clientdb_capture_truncate AFTER TRUNCATE ON ${quote(table)} FOR EACH STATEMENT EXECUTE FUNCTION ${capture}();`,
      // The engine logs the rows its own statements write, but not those a foreign-key cascade or a trigger of
      // the app changes in turn. Those run nested (pg_trigger_depth() > 0 where the row changes), while
      // the statement-level triggers above fire after the engine's statement and can't tell them apart.
      `CREATE OR REPLACE FUNCTION ${cascade}() RETURNS trigger LANGUAGE plpgsql AS $$`,
      `BEGIN`,
      `  IF TG_OP <> 'INSERT' THEN INSERT INTO clientdb_changes (model, row_id) VALUES ('${model}', ${rowId("OLD")}); END IF;`,
      `  IF TG_OP <> 'DELETE' THEN INSERT INTO clientdb_changes (model, row_id) VALUES ('${model}', ${rowId("NEW")}); END IF;`,
      `  RETURN NULL;`,
      `END $$;`,
      `DROP TRIGGER IF EXISTS clientdb_capture_cascade ON ${quote(table)};`,
      `CREATE TRIGGER clientdb_capture_cascade AFTER INSERT OR UPDATE OR DELETE ON ${quote(table)} FOR EACH ROW WHEN (current_setting('clientdb.writer', true) = 'engine' AND pg_trigger_depth() > 0) EXECUTE FUNCTION ${cascade}();`,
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
