import type { AnySchema } from "@clientdb/schema";
import { ExternalTables, type ColumnConversion, type ExternalColumn, type ExternalMapping, type ExternalModel, type Queryable } from "@clientdb/server";
import type { PrismaDatamodel, PrismaField } from "./dmmf";
import { idFromOf, modelKey } from "./fromPrisma";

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

function conversion(f: PrismaField): ColumnConversion {
  if (f.isList) return "plain";
  if (f.type === "DateTime") return "timestamp";
  if (f.type === "BigInt") return "bigint";
  if (f.type === "Decimal") return "decimal";
  if (f.type === "Json") return "json";
  return "plain";
}

/** Where each synced model of `schema` lives in the Prisma-managed database. */
export function prismaMapping(datamodel: PrismaDatamodel, schema: AnySchema): ExternalMapping {
  const models: Record<string, ExternalModel> = {};
  for (const [key, meta] of Object.entries(schema.meta)) {
    const m = datamodel.models.find((x) => modelKey(x.name) === key);
    if (!m) throw new Error(`Schema model "${key}" is not in the Prisma datamodel`);
    const columns: Record<string, ExternalColumn> = {};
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
    };
  }
  return { models, revSequence: "clientdb_rev_id_seq" };
}

/** Storage for `new SyncEngine({ tables })`: rows live in Prisma's tables, engine metadata in `clientdb_row`. */
export function prismaTables(datamodel: PrismaDatamodel, schema: AnySchema): ExternalTables {
  return new ExternalTables(schema, prismaMapping(datamodel, schema));
}

/** Minimal surface of a Prisma Client or interactive-transaction client. */
export interface PrismaRawClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

/**
 * Runs engine SQL on a Prisma (transaction) client, e.g. `engine.track(prismaExecutor(tx), changes)` inside
 * `prisma.$transaction(async (tx) => …)`, so the sync log commits atomically with the app's writes.
 */
export function prismaExecutor(client: PrismaRawClient): Queryable {
  return {
    async query(sql, params = []) {
      const rows = await client.$queryRawUnsafe<Record<string, unknown>[]>(sql, ...params);
      return { rows, rowCount: rows.length };
    },
  };
}
