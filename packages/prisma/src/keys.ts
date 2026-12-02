import type { PrismaModel } from "./dmmf";

export const modelKey = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);

export const isEngineModel = (m: PrismaModel) => (m.dbName ?? m.name).startsWith("clientdb_");

/** Fields the virtual `id` joins when the primary key is not a single `id` column. */
export function idFromOf(m: PrismaModel): string[] | null {
  const key = m.primaryKey?.fields ?? m.fields.filter((f) => f.isId).map((f) => f.name);
  if (key.length === 0) throw new Error(`Model ${m.name} has no primary key`);
  if (key.length === 1 && key[0] === "id") {
    const id = m.fields.find((f) => f.name === "id")!;
    if (id.type !== "String") throw new Error(`${m.name}.id: only String ids sync (clients generate ids offline)`);
    return null;
  }
  return [...key];
}
