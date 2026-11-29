import type { AnySchema, ModelMeta } from "@clientdb/schema";
import type { PoolClient } from "pg";
import type { DataAccess, RowObject } from "../permissions/interpret";
import { quote, tableName } from "./ddl";

export interface StoredRow {
  readonly row: RowObject;
  readonly rev: number;
  readonly groups: string[];
}

function fromDb(meta: ModelMeta, record: Record<string, unknown>): RowObject {
  const row: RowObject = {};
  for (const field of meta.fieldNames) row[field] = record[field] ?? null;
  return row;
}

/**
 * Data access inside one Postgres transaction, scoped to a tenant. Reads take `FOR SHARE` locks when
 * `lockReads` is set so routing never races a concurrent change to an ancestor (write skew).
 */
export class PgAccess implements DataAccess {
  private readonly cache = new Map<string, RowObject | null>();

  constructor(
    readonly client: PoolClient,
    readonly schema: AnySchema,
    readonly tenantId: string,
    private readonly lockReads: boolean,
  ) {}

  private meta(model: string) {
    return this.schema.meta[model]!;
  }

  async get(model: string, id: string): Promise<RowObject | null> {
    const key = `${model}:${id}`;
    if (this.cache.has(key)) return this.cache.get(key)!;
    const result = await this.client.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND id = $2${this.lockReads ? " FOR SHARE" : ""}`, [this.tenantId, id]);
    const row = result.rows[0] ? fromDb(this.meta(model), result.rows[0]) : null;
    this.cache.set(key, row);
    return row;
  }

  async find(model: string, field: string, value: unknown): Promise<RowObject[]> {
    if (value === null || value === undefined) return [];
    const result = await this.client.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND ${quote(field)} = $2`, [this.tenantId, value]);
    return result.rows.map((r) => {
      const row = fromDb(this.meta(model), r);
      this.cache.set(`${model}:${row.id}`, row);
      return row;
    });
  }

  async getStored(model: string, id: string, forUpdate: boolean): Promise<StoredRow | null> {
    const result = await this.client.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND id = $2${forUpdate ? " FOR UPDATE" : ""}`, [this.tenantId, id]);
    const record = result.rows[0];
    if (!record) return null;
    return { row: fromDb(this.meta(model), record), rev: Number(record._rev), groups: record._groups as string[] };
  }

  async insert(model: string, row: RowObject, rev: number, groups: string[]) {
    const meta = this.meta(model);
    const columns = ["tenant_id", ...meta.fieldNames, "_rev", "_groups"];
    const values = [this.tenantId, ...meta.fieldNames.map((f) => row[f] ?? null), rev, groups];
    await this.client.query(
      `INSERT INTO ${tableName(model)} (${columns.map(quote).join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
      values,
    );
    this.cache.set(`${model}:${row.id}`, { ...row });
  }

  async update(model: string, id: string, data: RowObject, rev: number) {
    const fields = Object.keys(data);
    const sets = [...fields.map((f, i) => `${quote(f)} = $${i + 3}`), `_rev = $${fields.length + 3}`];
    await this.client.query(`UPDATE ${tableName(model)} SET ${sets.join(", ")} WHERE tenant_id = $1 AND id = $2`, [this.tenantId, id, ...fields.map((f) => data[f]), rev]);
    this.cache.delete(`${model}:${id}`);
  }

  async setGroups(model: string, id: string, groups: string[], rev: number) {
    await this.client.query(`UPDATE ${tableName(model)} SET _groups = $3, _rev = $4 WHERE tenant_id = $1 AND id = $2`, [this.tenantId, id, groups, rev]);
  }

  async delete(model: string, id: string) {
    await this.client.query(`DELETE FROM ${tableName(model)} WHERE tenant_id = $1 AND id = $2`, [this.tenantId, id]);
    this.cache.set(`${model}:${id}`, null);
  }

  async nextRevs(count: number): Promise<number[]> {
    if (count === 0) return [];
    const result = await this.client.query(`SELECT nextval('clientdb_rev') AS rev FROM generate_series(1, $1)`, [count]);
    return result.rows.map((r) => Number(r.rev));
  }
}

export { fromDb };
