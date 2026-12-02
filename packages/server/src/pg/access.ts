import type { AnySchema, ModelMeta } from "@clientdb/schema";
import type { DataAccess, RowObject } from "../permissions/interpret";
import { NativeTables, type Queryable, type StoredRecord, type Tables } from "./tables";

export type StoredRow = StoredRecord;

function fromDb(meta: ModelMeta, record: Record<string, unknown>): RowObject {
  const row: RowObject = {};
  for (const field of meta.fieldNames) row[field] = record[field] ?? null;
  return row;
}

/**
 * Data access inside one transaction, scoped to a tenant. Reads take `FOR SHARE` locks when `lockReads`
 * is set so routing never races a concurrent change to an ancestor (write skew).
 */
export class PgAccess implements DataAccess {
  private readonly cache = new Map<string, RowObject | null>();
  readonly tables: Tables;

  constructor(
    readonly client: Queryable,
    readonly schema: AnySchema,
    readonly tenantId: string,
    private readonly lockReads: boolean,
    tables?: Tables,
  ) {
    this.tables = tables ?? new NativeTables(schema);
  }

  async get(model: string, id: string): Promise<RowObject | null> {
    const key = `${model}:${id}`;
    if (this.cache.has(key)) return this.cache.get(key)!;
    const stored = await this.tables.get(this.client, this.tenantId, model, id, this.lockReads ? "share" : null);
    const row = stored?.row ?? null;
    this.cache.set(key, row);
    return row;
  }

  async find(model: string, field: string, value: unknown): Promise<RowObject[]> {
    if (value === null || value === undefined) return [];
    const rows = await this.tables.find(this.client, this.tenantId, model, field, value);
    for (const row of rows) this.cache.set(`${model}:${row.id}`, row);
    return rows;
  }

  getStored(model: string, id: string, forUpdate: boolean): Promise<StoredRow | null> {
    return this.tables.get(this.client, this.tenantId, model, id, forUpdate ? "update" : null);
  }

  /** Returns the row as stored, with the values the database generated. */
  async insert(model: string, row: RowObject, revision: number, groups: string[]): Promise<RowObject> {
    const stored = await this.tables.insert(this.client, this.tenantId, model, row, revision, groups);
    this.cache.set(`${model}:${stored.id}`, { ...stored });
    return stored;
  }

  async update(model: string, id: string, data: RowObject, revision: number, after: RowObject) {
    await this.tables.update(this.client, this.tenantId, model, id, data, revision, after);
    this.cache.delete(`${model}:${id}`);
  }

  async setGroups(model: string, id: string, groups: string[], revision: number, row: RowObject) {
    await this.tables.setMeta(this.client, this.tenantId, model, id, row, revision, groups);
  }

  async delete(model: string, id: string) {
    await this.tables.delete(this.client, this.tenantId, model, id);
    this.cache.set(`${model}:${id}`, null);
  }

  nextRevisions(count: number): Promise<number[]> {
    return this.tables.nextRevisions(this.client, count);
  }
}

export { fromDb };
