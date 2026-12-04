import type { AnySchema, FieldKind, ModelMeta } from "@clientdb/schema";
import type { RowObject } from "../permissions/interpret";
import { quote, schemaDDL, tableName } from "./ddl";
import type { QueryColumns } from "./query";

/** Anything that runs SQL: a `pg` pool or client. */
export interface Queryable {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export interface PagedRow {
  readonly tenantId: string;
  readonly id: string;
  readonly row: RowObject;
}

/**
 * How SQL reads one model's table: the read path's predicates (`permissions/sql.ts`), the reader, and the capture
 * triggers build on it. `alias` names the table in the statement.
 */
export interface ModelSql {
  readonly meta: ModelMeta;
  /** The table, schema-qualified when needed (for triggers and `FROM`). */
  readonly table: string;
  /** Whether the table has a `tenant_id` column (engine-owned tables). */
  readonly tenanted: boolean;
  /** The field's stored value in SQL (what comparisons and indexes use). */
  column(field: string, alias: string): string;
  /** SQL type parameters for the field are cast to. */
  type(field: string): string;
  /** A client value as the parameter for the field. */
  value(field: string, value: unknown): unknown;
  /** The row id as text. */
  id(alias: string): string;
  /** `id = <text expression>`, index-friendly where the key allows. */
  idEquals(alias: string, text: string): string;
  /** The SELECT list producing every field under its own name. */
  selectList(alias: string): string;
  /** A selected record as a row object. */
  toRow(record: Record<string, unknown>): RowObject;
  /** A row as `to_jsonb` of the table row captured it (column names, JSON values), as field values; missing columns absent. */
  fromJson(json: Record<string, unknown>): RowObject;
  /** Columns behind a field (for `jsonb_build_object` in the capture trigger); null for the computed `id` of a composite key. */
  storedColumn(field: string): string | null;
  /** The adapter `compileQuery` uses. */
  queryColumns(alias: string): QueryColumns;
}

/**
 * Where model rows live. `NativeTables` uses engine-owned tables `m_<model>` (with `tenant_id`); `ExternalTables`
 * maps models onto existing (e.g. Prisma-managed) tables of the default tenant, never altering them. Sync metadata
 * lives in schema `clientdb` (see `pg/setup.ts`), never next to the rows.
 */
export interface Tables {
  readonly kind: "native" | "external";
  sql(model: string): ModelSql;
  /** Statements creating the model tables (native); none for external tables, which belong to the app. */
  modelDDL(): string[];
  get(q: Queryable, tenantId: string, model: string, id: string, lock: "share" | "update" | null): Promise<RowObject | null>;
  /** `get` for many rows in one statement (locks taken in id order), by id; missing rows are absent. */
  getMany(q: Queryable, tenantId: string, model: string, ids: readonly string[], lock: "share" | "update" | null): Promise<Map<string, RowObject>>;
  find(q: Queryable, tenantId: string, model: string, field: string, value: unknown): Promise<RowObject[]>;
  /** Inserts the row, leaving generated fields without a value to the database; returns the row as stored. */
  insert(q: Queryable, tenantId: string, model: string, row: RowObject): Promise<RowObject>;
  /** Writes the patch; returns the row as stored (the database may have normalized values or run triggers). */
  update(q: Queryable, tenantId: string, model: string, id: string, patch: RowObject): Promise<RowObject>;
  delete(q: Queryable, tenantId: string, model: string, id: string): Promise<void>;
  /** Keyset pagination over all rows (optionally one tenant). */
  page(q: Queryable, model: string, after: { tenantId: string; id: string } | null, limit: number, options: { tenantId?: string }): Promise<PagedRow[]>;
  /** Rows of an archivable model archived before `before` (epoch ms), in keyset pages after `after`. */
  archivedBefore(q: Queryable, model: string, before: number, after: { tenantId: string; id: string } | null, limit: number): Promise<{ tenantId: string; id: string }[]>;
  ids(q: Queryable, tenantId: string, model: string): Promise<string[]>;
}

/* ------------------------------------------------------------------------------------------------
 * Native: engine-owned tables `m_<model>` with a tenant_id column
 * ---------------------------------------------------------------------------------------------- */

function nativeValue(meta: ModelMeta, field: string, value: unknown): unknown {
  // Generated numbers are bigint identity columns, which pg reads as strings.
  return typeof value === "string" && meta.fields[field]!.kind === "number" ? Number(value) : value;
}

/** The column type of a native table (see `schemaDDL`), for casting parameters. */
function nativeType(kind: FieldKind): string {
  if (kind === "number" || kind === "timestamp") return "double precision";
  if (kind === "boolean") return "boolean";
  if (kind === "decimal") return "numeric";
  if (kind === "json") return "jsonb";
  return "text";
}

/** The fields an insert sets: all but generated ones left to the database. */
function insertedFields(meta: ModelMeta, row: RowObject): string[] {
  return meta.fieldNames.filter((field) => !(meta.fields[field]!.generated && (row[field] === null || row[field] === undefined)));
}

class NativeModelSql implements ModelSql {
  readonly table: string;
  readonly tenanted = true;
  constructor(readonly meta: ModelMeta) {
    this.table = tableName(meta.name);
  }
  column(field: string, alias: string) {
    return `${alias}.${quote(field)}`;
  }
  type(field: string) {
    return nativeType(this.meta.fields[field]!.kind);
  }
  value(field: string, value: unknown) {
    return this.meta.fields[field]!.kind === "json" && value !== null && value !== undefined ? JSON.stringify(value) : value;
  }
  id(alias: string) {
    return `${alias}."id"`;
  }
  idEquals(alias: string, text: string) {
    return `${alias}."id" = ${text}`;
  }
  selectList(alias: string) {
    return this.meta.fieldNames.map((field) => `${alias}.${quote(field)}`).join(", ");
  }
  toRow(record: Record<string, unknown>): RowObject {
    const row: RowObject = {};
    for (const field of this.meta.fieldNames) row[field] = nativeValue(this.meta, field, record[field] ?? null);
    return row;
  }
  fromJson(json: Record<string, unknown>): RowObject {
    const row: RowObject = {};
    for (const field of this.meta.fieldNames) {
      if (!(field in json)) continue;
      const value = json[field] ?? null;
      row[field] = value !== null && this.meta.fields[field]!.kind === "decimal" ? String(value) : nativeValue(this.meta, field, value);
    }
    return row;
  }
  storedColumn(field: string) {
    return field;
  }
  queryColumns(alias: string): QueryColumns {
    return { meta: this.meta, column: (field) => this.column(field, alias), type: (field) => this.type(field), value: (field, value) => this.value(field, value) };
  }
}

export class NativeTables implements Tables {
  readonly kind = "native" as const;
  private readonly models = new Map<string, NativeModelSql>();

  constructor(private readonly schema: AnySchema) {
    for (const meta of Object.values(schema.meta)) this.models.set(meta.name, new NativeModelSql(meta));
  }

  sql(model: string): ModelSql {
    const sql = this.models.get(model);
    if (!sql) throw new Error(`Unknown model "${model}"`);
    return sql;
  }

  modelDDL() {
    return schemaDDL(this.schema);
  }

  private meta(model: string) {
    return this.schema.meta[model]!;
  }

  private toRow(model: string, record: Record<string, unknown>) {
    return this.models.get(model)!.toRow(record);
  }

  async get(q: Queryable, tenantId: string, model: string, id: string, lock: "share" | "update" | null) {
    const result = await q.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND id = $2${lockClause(lock)}`, [tenantId, id]);
    return result.rows[0] ? this.toRow(model, result.rows[0]) : null;
  }

  async getMany(q: Queryable, tenantId: string, model: string, ids: readonly string[], lock: "share" | "update" | null) {
    const out = new Map<string, RowObject>();
    if (ids.length === 0) return out;
    const result = await q.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY id${lockClause(lock)}`, [tenantId, ids]);
    for (const record of result.rows) out.set(record.id as string, this.toRow(model, record));
    return out;
  }

  async find(q: Queryable, tenantId: string, model: string, field: string, value: unknown) {
    const result = await q.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND ${quote(field)} = $2`, [tenantId, value]);
    return result.rows.map((r) => this.toRow(model, r));
  }

  async insert(q: Queryable, tenantId: string, model: string, row: RowObject) {
    const meta = this.meta(model);
    const sql = this.models.get(model)!;
    const fields = insertedFields(meta, row);
    const columns = ["tenant_id", ...fields];
    const values = [tenantId, ...fields.map((f) => sql.value(f, row[f] ?? null))];
    const result = await q.query(`INSERT INTO ${tableName(model)} (${columns.map(quote).join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`, values);
    return this.toRow(model, result.rows[0]);
  }

  async update(q: Queryable, tenantId: string, model: string, id: string, patch: RowObject) {
    const sql = this.models.get(model)!;
    const fields = Object.keys(patch);
    const sets = fields.map((f, i) => `${quote(f)} = $${i + 3}`);
    const result = await q.query(`UPDATE ${tableName(model)} SET ${sets.join(", ")} WHERE tenant_id = $1 AND id = $2 RETURNING *`, [tenantId, id, ...fields.map((f) => sql.value(f, patch[f]))]);
    return this.toRow(model, result.rows[0]);
  }

  async delete(q: Queryable, tenantId: string, model: string, id: string) {
    await q.query(`DELETE FROM ${tableName(model)} WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
  }

  async page(q: Queryable, model: string, after: { tenantId: string; id: string } | null, limit: number, options: { tenantId?: string }) {
    const params: unknown[] = [after?.tenantId ?? "", after?.id ?? "", limit];
    const tenantFilter = options.tenantId ? ` AND tenant_id = $${params.push(options.tenantId)}` : "";
    const result = await q.query(`SELECT * FROM ${tableName(model)} WHERE (tenant_id, id) > ($1, $2)${tenantFilter} ORDER BY tenant_id, id LIMIT $3`, params);
    return result.rows.map((r) => ({ tenantId: r.tenant_id as string, id: r.id as string, row: this.toRow(model, r) }));
  }

  async archivedBefore(q: Queryable, model: string, before: number, after: { tenantId: string; id: string } | null, limit: number) {
    const result = await q.query(
      `SELECT tenant_id, id FROM ${tableName(model)} WHERE "archivedAt" < $1 AND (tenant_id, id) > ($2, $3) ORDER BY tenant_id, id LIMIT $4`,
      [before, after?.tenantId ?? "", after?.id ?? "", limit],
    );
    return result.rows.map((r) => ({ tenantId: r.tenant_id as string, id: r.id as string }));
  }

  async ids(q: Queryable, tenantId: string, model: string) {
    return (await q.query(`SELECT id FROM ${tableName(model)} WHERE tenant_id = $1`, [tenantId])).rows.map((r) => r.id as string);
  }
}

function lockClause(lock: "share" | "update" | null, of = "") {
  return lock === "share" ? ` FOR SHARE${of}` : lock === "update" ? ` FOR UPDATE${of}` : "";
}

/* ------------------------------------------------------------------------------------------------
 * External: existing tables (e.g. Prisma-managed), default tenant only
 * ---------------------------------------------------------------------------------------------- */

/** How a stored column is converted between Postgres and clientdb values. */
export type ColumnConversion = "plain" | "timestamp" | "bigint" | "json" | "decimal";

export interface ExternalColumn {
  readonly column: string;
  /** SQL type used to cast parameters, e.g. `uuid`, `timestamptz`, `"TeamRole"`, `text[]`. */
  readonly sqlType: string;
  readonly conversion: ColumnConversion;
}

export interface ExternalModel {
  readonly table: string;
  /** Mapped fields (the virtual `id` of composite/renamed keys is not a column). */
  readonly columns: Readonly<Record<string, ExternalColumn>>;
  /** Fields forming the primary key; a single `["id"]` when the key is the `id` column itself. */
  readonly key: readonly string[];
  /** Fields set to now() on every write (Prisma `@updatedAt`). */
  readonly updatedAt: readonly string[];
}

export interface ExternalMapping {
  readonly models: Readonly<Record<string, ExternalModel>>;
}

const isWallTime = (sqlType: string) => /^timestamp(\(\d+\))?$/.test(sqlType);

class ExternalModelSql implements ModelSql {
  readonly table: string;
  readonly tenanted = false;
  constructor(
    readonly meta: ModelMeta,
    readonly mapped: ExternalModel,
  ) {
    this.table = quote(mapped.table);
  }
  private columnOf(field: string) {
    const column = this.mapped.columns[field];
    if (!column) throw new Error(`${this.meta.name}.${field} has no column`);
    return column;
  }
  column(field: string, alias: string) {
    if (field === "id" && !("id" in this.mapped.columns)) return `(${this.id(alias)})`;
    return `${alias}.${quote(this.columnOf(field).column)}`;
  }
  type(field: string) {
    if (field === "id" && !("id" in this.mapped.columns)) return "text";
    return this.columnOf(field).sqlType;
  }
  value(field: string, value: unknown) {
    if (field === "id" && !("id" in this.mapped.columns)) return value;
    const conversion = this.columnOf(field).conversion;
    if (value === null || value === undefined) return null;
    if (conversion === "timestamp") return new Date(value as number).toISOString();
    if (conversion === "json") return JSON.stringify(value);
    if (conversion === "bigint") return String(value);
    return value;
  }
  id(alias: string) {
    const key = this.mapped.key;
    return key.length === 1 ? `${alias}.${quote(this.columnOf(key[0]!).column)}::text` : key.map((k) => `${alias}.${quote(this.columnOf(k).column)}::text`).join(` || '|' || `);
  }
  idEquals(alias: string, text: string) {
    const key = this.mapped.key;
    if (key.length === 1) return `${alias}.${quote(this.columnOf(key[0]!).column)} = (${text})::${this.columnOf(key[0]!).sqlType}`;
    return `(${this.id(alias)}) = ${text}`;
  }
  /** Equality on the key columns for an id parameter, index-friendly. */
  keyWhere(id: string, params: unknown[], alias = "t") {
    const key = this.mapped.key;
    const parts = key.length === 1 ? [id] : id.split("|");
    return key.map((k, i) => `${alias}.${quote(this.columnOf(k).column)} = $${params.push(parts[i])}::${this.columnOf(k).sqlType}`).join(" AND ");
  }
  selectList(alias: string) {
    // pg reads `timestamp without time zone` in the process time zone; Prisma stores UTC wall time there. Decimals are
    // read as text, exactly as stored ("49.00"), whichever driver runs the query (Prisma's adapters read numbers).
    const fields = Object.keys(this.mapped.columns).map((field) => {
      const mapped = this.mapped.columns[field]!;
      const column = `${alias}.${quote(mapped.column)}`;
      const read = isWallTime(mapped.sqlType) ? `(${column} AT TIME ZONE 'UTC')` : mapped.conversion === "decimal" ? `${column}::text` : column;
      return `${read} AS ${quote(field)}`;
    });
    if (!("id" in this.mapped.columns)) fields.push(`${this.id(alias)} AS "id"`);
    return fields.join(", ");
  }
  private convert(field: string, value: unknown, fromJson: boolean): unknown {
    const column = this.mapped.columns[field];
    const conversion = column?.conversion ?? "plain";
    if (value === null || value === undefined) return null;
    if (conversion === "timestamp") {
      if (value instanceof Date) return value.getTime();
      const text = String(value);
      // `to_jsonb` writes wall-time timestamps without a zone; they hold UTC.
      return new Date(fromJson && column && isWallTime(column.sqlType) && !/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? `${text}Z` : text).getTime();
    }
    if (conversion === "bigint") return Number(value);
    if (conversion === "decimal") return String(value);
    return value;
  }
  toRow(record: Record<string, unknown>): RowObject {
    const row: RowObject = {};
    for (const field of this.meta.fieldNames) row[field] = this.convert(field, record[field], false);
    return row;
  }
  fromJson(json: Record<string, unknown>): RowObject {
    const row: RowObject = {};
    for (const field of this.meta.fieldNames) {
      if (field === "id" && !("id" in this.mapped.columns)) {
        if (this.mapped.key.every((k) => this.columnOf(k).column in json)) row.id = this.mapped.key.map((k) => String(this.convert(k, json[this.columnOf(k).column], true))).join("|");
        continue;
      }
      const column = this.mapped.columns[field];
      if (!column || !(column.column in json)) continue;
      row[field] = this.convert(field, json[column.column], true);
    }
    if (row.id !== undefined && row.id !== null) row.id = String(row.id);
    return row;
  }
  storedColumn(field: string) {
    if (field === "id" && !("id" in this.mapped.columns)) return null;
    return this.mapped.columns[field]?.column ?? null;
  }
  queryColumns(alias: string): QueryColumns {
    return { meta: this.meta, column: (field) => this.column(field, alias), type: (field) => this.type(field), value: (field, value) => this.value(field, value) };
  }
}

export class ExternalTables implements Tables {
  readonly kind = "external" as const;
  private readonly models = new Map<string, ExternalModelSql>();
  /** External tables hold one tenant's data; the engine's tenant id only scopes its own tables. */
  readonly tenantId = "default";

  constructor(
    private readonly schema: AnySchema,
    readonly mapping: ExternalMapping,
  ) {
    for (const [model, mapped] of Object.entries(mapping.models)) if (schema.meta[model]) this.models.set(model, new ExternalModelSql(schema.meta[model]!, mapped));
  }

  sql(model: string): ExternalModelSql {
    const sql = this.models.get(model);
    if (!sql) throw new Error(`Model "${model}" has no external table mapping`);
    return sql;
  }

  modelDDL() {
    return [];
  }

  async get(q: Queryable, _tenantId: string, model: string, id: string, lock: "share" | "update" | null) {
    const sql = this.sql(model);
    const params: unknown[] = [];
    const result = await q.query(`SELECT ${sql.selectList("t")} FROM ${sql.table} t WHERE ${sql.keyWhere(id, params)}${lockClause(lock, " OF t")}`, params);
    return result.rows[0] ? sql.toRow(result.rows[0]) : null;
  }

  async getMany(q: Queryable, tenantId: string, model: string, ids: readonly string[], lock: "share" | "update" | null) {
    const out = new Map<string, RowObject>();
    if (ids.length === 0) return out;
    const sql = this.sql(model);
    if (sql.mapped.key.length !== 1) {
      for (const id of [...ids].sort()) {
        const row = await this.get(q, tenantId, model, id, lock);
        if (row) out.set(id, row);
      }
      return out;
    }
    const key = sql.mapped.key[0]!;
    const result = await q.query(
      `SELECT ${sql.selectList("t")} FROM ${sql.table} t WHERE ${sql.column(key, "t")} = ANY($1::${sql.type(key)}[]) ORDER BY ${sql.column(key, "t")}${lockClause(lock, " OF t")}`,
      [ids],
    );
    for (const record of result.rows) out.set(String(record.id), sql.toRow(record));
    return out;
  }

  async find(q: Queryable, tenantId: string, model: string, field: string, value: unknown) {
    const sql = this.sql(model);
    if (field === "id" && !("id" in sql.mapped.columns)) {
      const row = await this.get(q, tenantId, model, String(value), null);
      return row ? [row] : [];
    }
    const result = await q.query(`SELECT ${sql.selectList("t")} FROM ${sql.table} t WHERE ${sql.column(field, "t")} = $1::${sql.type(field)}`, [sql.value(field, value)]);
    return result.rows.map((r) => sql.toRow(r));
  }

  async insert(q: Queryable, _tenantId: string, model: string, row: RowObject) {
    const sql = this.sql(model);
    const mapped = sql.mapped;
    const now = Date.now();
    const fields = insertedFields(this.schema.meta[model]!, row).filter((f) => f in mapped.columns);
    const params: unknown[] = [];
    const values = fields.map((field) => `$${params.push(sql.value(field, mapped.updatedAt.includes(field) ? (row[field] ?? now) : row[field]))}::${sql.type(field)}`);
    const result = await q.query(`INSERT INTO ${sql.table} AS t (${fields.map((f) => quote(mapped.columns[f]!.column)).join(", ")}) VALUES (${values.join(", ")}) RETURNING ${sql.selectList("t")}`, params);
    return sql.toRow(result.rows[0]);
  }

  async update(q: Queryable, _tenantId: string, model: string, id: string, patch: RowObject) {
    const sql = this.sql(model);
    const mapped = sql.mapped;
    const params: unknown[] = [];
    const now = Date.now();
    const fields = [...new Set([...Object.keys(patch), ...mapped.updatedAt])];
    const sets = fields.map((f) => `${quote(mapped.columns[f]!.column)} = $${params.push(sql.value(f, mapped.updatedAt.includes(f) && !(f in patch) ? now : patch[f]))}::${sql.type(f)}`);
    const where = sql.keyWhere(id, params);
    const result = await q.query(`UPDATE ${sql.table} t SET ${sets.join(", ")} WHERE ${where} RETURNING ${sql.selectList("t")}`, params);
    return sql.toRow(result.rows[0]);
  }

  async delete(q: Queryable, _tenantId: string, model: string, id: string) {
    const sql = this.sql(model);
    const params: unknown[] = [];
    await q.query(`DELETE FROM ${sql.table} t WHERE ${sql.keyWhere(id, params)}`, params);
  }

  private keyAfter(sql: ExternalModelSql, after: { id: string } | null, params: unknown[]) {
    if (!after) return "TRUE";
    const key = sql.mapped.key;
    const parts = key.length === 1 ? [after.id] : after.id.split("|");
    return `(${key.map((k) => sql.column(k, "t")).join(", ")}) > (${key.map((k, i) => `$${params.push(parts[i])}::${sql.type(k)}`).join(", ")})`;
  }

  async page(q: Queryable, model: string, after: { tenantId: string; id: string } | null, limit: number) {
    const sql = this.sql(model);
    const params: unknown[] = [limit];
    const where = this.keyAfter(sql, after, params);
    const result = await q.query(`SELECT ${sql.selectList("t")} FROM ${sql.table} t WHERE ${where} ORDER BY ${sql.mapped.key.map((k) => sql.column(k, "t")).join(", ")} LIMIT $1`, params);
    return result.rows.map((r) => ({ tenantId: this.tenantId, id: String(r.id), row: sql.toRow(r) }));
  }

  async archivedBefore(q: Queryable, model: string, before: number, after: { tenantId: string; id: string } | null, limit: number) {
    const sql = this.sql(model);
    const params: unknown[] = [sql.value("archivedAt", before), limit];
    const where = `${sql.column("archivedAt", "t")} < $1::${sql.type("archivedAt")} AND ${this.keyAfter(sql, after, params)}`;
    const result = await q.query(`SELECT ${sql.id("t")} AS id FROM ${sql.table} t WHERE ${where} ORDER BY ${sql.mapped.key.map((k) => sql.column(k, "t")).join(", ")} LIMIT $2`, params);
    return result.rows.map((r) => ({ tenantId: this.tenantId, id: String(r.id) }));
  }

  async ids(q: Queryable, _tenantId: string, model: string) {
    const sql = this.sql(model);
    return (await q.query(`SELECT ${sql.id("t")} AS id FROM ${sql.table} t`)).rows.map((r) => String(r.id));
  }
}
