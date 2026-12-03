import { type AnySchema, type ExternalModelStorage, type ExternalStorage } from "@clientdb/schema";
import type { PrismaDatamodel, PrismaField } from "./dmmf";
import { idFromOf, modelKey } from "./keys";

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
  return { kind: "external", models };
}
