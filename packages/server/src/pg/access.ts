import type { AnySchema } from "@clientdb/schema";
import type { DataAccess, RowObject } from "../permissions/interpret";
import type { Routing } from "../permissions/routing";
import { NativeTables, type Queryable, type StoredRecord, type Tables } from "./tables";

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

  async prefetch(model: string, ids: readonly string[]): Promise<RowObject[]> {
    const missing = [...new Set(ids)].filter((id) => !this.cache.has(`${model}:${id}`));
    if (missing.length) {
      const stored = await this.tables.getMany(this.client, this.tenantId, model, missing, this.lockReads ? "share" : null);
      for (const id of missing) this.cache.set(`${model}:${id}`, stored.get(id)?.row ?? null);
    }
    return ids.map((id) => this.cache.get(`${model}:${id}`)).filter((row): row is RowObject => row != null);
  }

  async find(model: string, field: string, value: unknown): Promise<RowObject[]> {
    if (value === null || value === undefined) return [];
    const rows = await this.tables.find(this.client, this.tenantId, model, field, value);
    for (const row of rows) this.cache.set(`${model}:${row.id}`, row);
    return rows;
  }

  getStored(model: string, id: string, forUpdate: boolean): Promise<StoredRecord | null> {
    return this.tables.get(this.client, this.tenantId, model, id, forUpdate ? "update" : null);
  }

  getStoredMany(model: string, ids: readonly string[], forUpdate: boolean): Promise<Map<string, StoredRecord>> {
    return this.tables.getMany(this.client, this.tenantId, model, ids, forUpdate ? "update" : null);
  }

  /** Returns the row as stored, with the values the database generated. */
  async insert(model: string, row: RowObject, revision: number, routing: Routing): Promise<RowObject> {
    const stored = await this.tables.insert(this.client, this.tenantId, model, row, revision, routing);
    this.cache.set(`${model}:${stored.id}`, { ...stored });
    return stored;
  }

  /** Returns the row as stored. */
  async update(model: string, id: string, data: RowObject, revision: number): Promise<RowObject> {
    const stored = await this.tables.update(this.client, this.tenantId, model, id, data, revision);
    this.cache.set(`${model}:${id}`, { ...stored });
    return stored;
  }

  async setRouting(model: string, id: string, routing: Routing, revision: number, row: RowObject) {
    await this.tables.setMeta(this.client, this.tenantId, model, id, row, revision, routing);
  }

  async delete(model: string, id: string) {
    await this.tables.delete(this.client, this.tenantId, model, id);
    this.cache.set(`${model}:${id}`, null);
  }

  nextRevisions(count: number): Promise<number[]> {
    return this.tables.nextRevisions(this.client, count);
  }
}
