import type { PrismaModel } from "./dmmf";

export const modelKey = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);

export const isEngineModel = (prismaModel: PrismaModel) => (prismaModel.dbName ?? prismaModel.name).startsWith("clientdb_");

/** Fields the virtual `id` joins when the primary key is not a single `id` column. */
export function idFromOf(prismaModel: PrismaModel): string[] | null {
  const key = prismaModel.primaryKey?.fields ?? prismaModel.fields.filter((field) => field.isId).map((field) => field.name);
  if (key.length === 0) throw new Error(`Model ${prismaModel.name} has no primary key`);
  if (key.length === 1 && key[0] === "id") {
    const id = prismaModel.fields.find((field) => field.name === "id")!;
    if (id.type !== "String") throw new Error(`${prismaModel.name}.id: only String ids sync (clients generate ids offline)`);
    return null;
  }
  return [...key];
}
