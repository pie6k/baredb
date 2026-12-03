import type { AnySchema } from "@clientdb/schema";
import type { DataAccess, RowObject } from "../permissions/interpret";
import { NativeTables, type Queryable, type Tables } from "./tables";

/**
 * Data access inside one transaction, scoped to a tenant. Reads take `FOR SHARE` locks when `lockReads` is set, so a
 * write's rule checks never race a concurrent change to a row they read (write skew).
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
    const row = await this.tables.get(this.client, this.tenantId, model, id, this.lockReads ? "share" : null);
    this.cache.set(key, row);
    return row;
  }

  /** Reads the rows not cached yet in one statement; returns those that exist. */
  async prefetch(model: string, ids: readonly string[]): Promise<RowObject[]> {
    const missing = [...new Set(ids)].filter((id) => !this.cache.has(`${model}:${id}`));
    if (missing.length) {
      const rows = await this.tables.getMany(this.client, this.tenantId, model, missing, this.lockReads ? "share" : null);
      for (const id of missing) this.cache.set(`${model}:${id}`, rows.get(id) ?? null);
    }
    return ids.map((id) => this.cache.get(`${model}:${id}`)).filter((row): row is RowObject => row != null);
  }

  /** A row already read, without a database round trip (undefined: not read). */
  cached(model: string, id: string): RowObject | null | undefined {
    return this.cache.get(`${model}:${id}`);
  }

  async find(model: string, field: string, value: unknown): Promise<RowObject[]> {
    if (value === null || value === undefined) return [];
    const rows = await this.tables.find(this.client, this.tenantId, model, field, value);
    for (const row of rows) this.cache.set(`${model}:${row.id}`, row);
    return rows;
  }

  /** The row for a write: locked `FOR UPDATE` when `forUpdate`. */
  getForWrite(model: string, id: string, forUpdate: boolean): Promise<RowObject | null> {
    return this.tables.get(this.client, this.tenantId, model, id, forUpdate ? "update" : null);
  }

  /** Returns the row as stored, with the values the database generated. */
  async insert(model: string, row: RowObject): Promise<RowObject> {
    const stored = await this.tables.insert(this.client, this.tenantId, model, row);
    this.cache.set(`${model}:${stored.id}`, { ...stored });
    return stored;
  }

  /** Returns the row as stored. */
  async update(model: string, id: string, data: RowObject): Promise<RowObject> {
    const stored = await this.tables.update(this.client, this.tenantId, model, id, data);
    this.cache.set(`${model}:${id}`, { ...stored });
    return stored;
  }

  async delete(model: string, id: string) {
    await this.tables.delete(this.client, this.tenantId, model, id);
    this.cache.set(`${model}:${id}`, null);
  }
}
