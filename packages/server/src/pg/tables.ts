import type { AnySchema, FieldKind, ModelMeta } from "@clientdb/schema";
import type { RowObject } from "../permissions/interpret";
import type { FieldReaders, Routing } from "../permissions/routing";
import { quote, schemaDDL, tableName } from "./ddl";
import { compileQuery, type QueryColumns, type TableQuery } from "./query";

/** Anything that runs SQL: a `pg` client, or a Prisma transaction through `prismaExecutor`. */
export interface Queryable {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export interface StoredRecord extends Routing {
  readonly row: RowObject;
  readonly revision: number;
  readonly groups: string[];
}

/** Rows whose `field` holds one of `values`. */
export interface RowFilter {
  readonly field: string;
  readonly values: readonly unknown[];
}

export interface PagedRecord extends StoredRecord {
  readonly tenantId: string;
  readonly id: string;
}

/**
 * Where model rows and their sync metadata (revision, groups) live. `NativeTables` uses engine-owned
 * tables with inline metadata columns; `ExternalTables` maps models onto existing (e.g. Prisma-managed)
 * tables and keeps metadata in a side table, never altering the mapped tables.
 */
export interface MetaItem extends Routing {
  readonly id: string;
  readonly row: RowObject;
  readonly revision: number;
}

export interface Tables {
  readonly kind: "native" | "external";
  /** Creates (native) or verifies (external) what the engine needs. */
  install(q: Queryable, options: { rowLevelSecurity?: boolean }): Promise<void>;
  nextRevisions(q: Queryable, count: number): Promise<number[]>;
  get(q: Queryable, tenantId: string, model: string, id: string, lock: "share" | "update" | null): Promise<StoredRecord | null>;
  /** `get` for many rows in one statement (locks taken in id order), by id; missing rows are absent. */
  getMany(q: Queryable, tenantId: string, model: string, ids: readonly string[], lock: "share" | "update" | null): Promise<Map<string, StoredRecord>>;
  find(q: Queryable, tenantId: string, model: string, field: string, value: unknown): Promise<RowObject[]>;
  /** Inserts the row, leaving generated fields without a value to the database; returns the row as stored. */
  insert(q: Queryable, tenantId: string, model: string, row: RowObject, revision: number, routing: Routing): Promise<RowObject>;
  /** Writes the patch; returns the row as stored (the database may have normalized values or run triggers). */
  update(q: Queryable, tenantId: string, model: string, id: string, patch: RowObject, revision: number): Promise<RowObject>;
  /** Stores routing metadata (and, for external tables, the last synced row snapshot). */
  setMeta(q: Queryable, tenantId: string, model: string, id: string, row: RowObject, revision: number, routing: Routing): Promise<void>;
  /** `setMeta` for many rows in one statement (re-routing, adoption). */
  setMetaMany(q: Queryable, tenantId: string, model: string, items: readonly MetaItem[]): Promise<void>;
  delete(q: Queryable, tenantId: string, model: string, id: string): Promise<void>;
  /** Drops metadata of a row deleted outside the engine (external tables). */
  forget(q: Queryable, tenantId: string, model: string, id: string): Promise<void>;
  /**
   * The rows as last synced (external tables), by id, locked: the "before" state of tracked writes. Rows never
   * synced are absent.
   */
  snapshots(q: Queryable, tenantId: string, model: string, ids: readonly string[]): Promise<Map<string, StoredRecord>>;
  /**
   * Rows routed to any of `groups`, optionally only those whose `field` is one of `filter.values`. With
   * `limit`, at most that many rows, ordered by the filter field (rows of one value come together).
   */
  selectByGroups(q: Queryable, tenantId: string, model: string, groups: readonly string[], filter?: RowFilter, limit?: number): Promise<StoredRecord[]>;
  /** Rows some of whose restricted fields `groups` read (see `FieldReaders`). */
  selectRevealed(q: Queryable, tenantId: string, model: string, groups: readonly string[]): Promise<StoredRecord[]>;
  /** One page of a server query over rows routed to any of `groups` (see `compileQuery`). */
  query(q: Queryable, tenantId: string, model: string, groups: readonly string[], query: TableQuery): Promise<StoredRecord[]>;
  /** Streams rows visible through `groups` in batches (needs an open transaction). */
  scanByGroups(q: Queryable, tenantId: string, model: string, groups: readonly string[], batchSize: number): AsyncGenerator<StoredRecord[]>;
  /**
   * Keyset pagination over all rows (optionally one tenant), for re-routing and resync. `untracked`: only
   * rows without sync metadata (written outside the engine, external tables only).
   */
  page(q: Queryable, model: string, after: { tenantId: string; id: string } | null, limit: number, options: { tenantId?: string; forUpdate?: boolean; untracked?: boolean }): Promise<PagedRecord[]>;
  countByTenant(q: Queryable, model: string, tenantId?: string): Promise<{ tenantId: string; n: number }[]>;
  /** Rows of an archivable model archived before `before` (epoch ms), in keyset pages after `after`. */
  archivedBefore(q: Queryable, model: string, before: number, after: { tenantId: string; id: string } | null, limit: number): Promise<{ tenantId: string; id: string }[]>;
  /** Rows without sync metadata: inserted outside the engine and never tracked (always 0 for native tables). */
  countUntracked(q: Queryable, model: string): Promise<number>;
  ids(q: Queryable, tenantId: string, model: string): Promise<string[]>;
  /** Sets `groups` on children of `parentIds` (pure-inherit re-routing), returning changed rows with old groups. */
  cascadeGroups(q: Queryable, tenantId: string, model: string, fk: string, parentIds: readonly string[], groups: readonly string[]): Promise<(StoredRecord & { oldGroups: string[] })[]>;
  /**
   * Ids of the rows whose `fk` holds one of `parentIds`: in the table and, for external tables, among the synced
   * copies too, so rows inserted or deleted behind clientdb's back are both found (`forceSync`).
   */
  referencingIds(q: Queryable, tenantId: string, model: string, fk: string, parentIds: readonly string[]): Promise<string[]>;
}

/* ------------------------------------------------------------------------------------------------
 * Native: engine-owned tables `m_<model>` with tenant_id, _revision, _groups and _field_readers columns
 * ---------------------------------------------------------------------------------------------- */

function nativeRow(meta: ModelMeta, record: Record<string, unknown>): RowObject {
  const row: RowObject = {};
  for (const field of meta.fieldNames) {
    const value = record[field] ?? null;
    // Generated numbers are bigint identity columns, which pg reads as strings.
    row[field] = typeof value === "string" && meta.fields[field]!.kind === "number" ? Number(value) : value;
  }
  return row;
}

/** The fields an insert sets: all but generated ones left to the database. */
function insertedFields(meta: ModelMeta, row: RowObject): string[] {
  return meta.fieldNames.filter((field) => !(meta.fields[field]!.generated && (row[field] === null || row[field] === undefined)));
}

/** The column type of a native table (see `schemaDDL`), for casting parameters. */
function nativeType(kind: FieldKind): string {
  if (kind === "number" || kind === "timestamp") return "double precision";
  if (kind === "boolean") return "boolean";
  if (kind === "decimal") return "numeric";
  if (kind === "json") return "jsonb";
  return "text";
}

export class NativeTables implements Tables {
  readonly kind = "native" as const;
  constructor(private readonly schema: AnySchema) {}

  private meta(model: string) {
    return this.schema.meta[model]!;
  }
  private record(model: string, record: Record<string, unknown>): StoredRecord {
    return { row: nativeRow(this.meta(model), record), revision: Number(record._revision), groups: record._groups as string[], fieldReaders: record._field_readers as FieldReaders };
  }

  async install(q: Queryable, options: { rowLevelSecurity?: boolean }) {
    for (const statement of schemaDDL(this.schema)) await q.query(statement);
    if (!options.rowLevelSecurity) return;
    const tables = [...Object.keys(this.schema.meta).map((model) => tableName(model)), "clientdb_viewer_groups"];
    const check = `current_setting('clientdb.tenant', true) IN (tenant_id, '*')`;
    for (const table of tables) {
      await q.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      await q.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      await q.query(`DROP POLICY IF EXISTS clientdb_tenant ON ${table}`);
      await q.query(`CREATE POLICY clientdb_tenant ON ${table} USING (${check}) WITH CHECK (${check})`);
    }
  }

  async nextRevisions(q: Queryable, count: number) {
    if (count === 0) return [];
    const result = await q.query(`SELECT nextval('clientdb_revision') AS revision FROM generate_series(1, $1)`, [count]);
    return result.rows.map((r) => Number(r.revision));
  }

  async get(q: Queryable, tenantId: string, model: string, id: string, lock: "share" | "update" | null) {
    const result = await q.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND id = $2${lock === "share" ? " FOR SHARE" : lock === "update" ? " FOR UPDATE" : ""}`, [tenantId, id]);
    return result.rows[0] ? this.record(model, result.rows[0]) : null;
  }

  async getMany(q: Queryable, tenantId: string, model: string, ids: readonly string[], lock: "share" | "update" | null) {
    const out = new Map<string, StoredRecord>();
    if (ids.length === 0) return out;
    const result = await q.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY id${lock === "share" ? " FOR SHARE" : lock === "update" ? " FOR UPDATE" : ""}`, [tenantId, ids]);
    for (const record of result.rows) out.set(record.id as string, this.record(model, record));
    return out;
  }

  async find(q: Queryable, tenantId: string, model: string, field: string, value: unknown) {
    const result = await q.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND ${quote(field)} = $2`, [tenantId, value]);
    return result.rows.map((r) => nativeRow(this.meta(model), r));
  }

  async insert(q: Queryable, tenantId: string, model: string, row: RowObject, revision: number, routing: Routing) {
    const meta = this.meta(model);
    const fields = insertedFields(meta, row);
    const columns = ["tenant_id", ...fields, "_revision", "_groups", "_field_readers"];
    const values = [tenantId, ...fields.map((f) => row[f] ?? null), revision, routing.groups, JSON.stringify(routing.fieldReaders)];
    const result = await q.query(`INSERT INTO ${tableName(model)} (${columns.map(quote).join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`, values);
    return nativeRow(meta, result.rows[0]);
  }

  async update(q: Queryable, tenantId: string, model: string, id: string, patch: RowObject, revision: number) {
    const fields = Object.keys(patch);
    const sets = [...fields.map((f, i) => `${quote(f)} = $${i + 3}`), `_revision = $${fields.length + 3}`];
    const result = await q.query(`UPDATE ${tableName(model)} SET ${sets.join(", ")} WHERE tenant_id = $1 AND id = $2 RETURNING *`, [tenantId, id, ...fields.map((f) => patch[f]), revision]);
    return nativeRow(this.meta(model), result.rows[0]);
  }

  async setMeta(q: Queryable, tenantId: string, model: string, id: string, _row: RowObject, revision: number, routing: Routing) {
    await q.query(`UPDATE ${tableName(model)} SET _groups = $3, _field_readers = $4, _revision = $5 WHERE tenant_id = $1 AND id = $2`, [
      tenantId,
      id,
      routing.groups,
      JSON.stringify(routing.fieldReaders),
      revision,
    ]);
  }

  async setMetaMany(q: Queryable, tenantId: string, model: string, items: readonly MetaItem[]) {
    if (items.length === 0) return;
    if (items.length === 1) {
      const [item] = items as [MetaItem];
      return this.setMeta(q, tenantId, model, item.id, item.row, item.revision, item);
    }
    // `id = ANY` gives the planner the row count: joined to the recordset alone, a table without statistics yet is
    // scanned whole for every write.
    await q.query(
      `UPDATE ${tableName(model)} AS t SET _groups = v.groups, _field_readers = v.field_readers, _revision = v.revision
       FROM jsonb_to_recordset($2::jsonb) AS v(id text, revision bigint, groups text[], field_readers jsonb)
       WHERE t.tenant_id = $1 AND t.id = ANY($3::text[]) AND t.id = v.id`,
      [tenantId, JSON.stringify(items.map((item) => ({ id: item.id, revision: item.revision, groups: item.groups, field_readers: item.fieldReaders }))), items.map((item) => item.id)],
    );
  }

  async delete(q: Queryable, tenantId: string, model: string, id: string) {
    await q.query(`DELETE FROM ${tableName(model)} WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
  }

  async forget() {}

  async snapshots() {
    return new Map<string, StoredRecord>();
  }

  async selectByGroups(q: Queryable, tenantId: string, model: string, groups: readonly string[], filter?: RowFilter, limit?: number) {
    const params: unknown[] = [tenantId, groups];
    const where = filter ? ` AND ${quote(filter.field)} = ANY($${params.push(filter.values)})` : "";
    const page = limit === undefined ? "" : ` ORDER BY ${quote(filter?.field ?? "id")} LIMIT ${Math.max(0, Math.floor(limit))}`;
    const result = await q.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND _groups && $2${where}${page}`, params);
    return result.rows.map((r) => this.record(model, r));
  }

  async selectRevealed(q: Queryable, tenantId: string, model: string, groups: readonly string[]) {
    const result = await q.query(`SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND _field_readers ?| $2`, [tenantId, groups]);
    return result.rows.map((r) => this.record(model, r));
  }

  async query(q: Queryable, tenantId: string, model: string, groups: readonly string[], query: TableQuery) {
    const meta = this.meta(model);
    const columns: QueryColumns = {
      meta,
      column: (field) => `t.${quote(field)}`,
      type: (field) => nativeType(meta.fields[field]!.kind),
      value: (_field, value) => value,
    };
    const params: unknown[] = [tenantId, groups];
    const { where, orderBy } = compileQuery(columns, query, params);
    const sql = `SELECT * FROM ${tableName(model)} t WHERE t.tenant_id = $1 AND t._groups && $2${where.map((condition) => ` AND ${condition}`).join("")} ORDER BY ${orderBy} LIMIT $${params.push(query.limit)}`;
    return (await q.query(sql, params)).rows.map((r) => this.record(model, r));
  }

  async *scanByGroups(q: Queryable, tenantId: string, model: string, groups: readonly string[], batchSize: number) {
    await q.query(`DECLARE clientdb_scan NO SCROLL CURSOR FOR SELECT * FROM ${tableName(model)} WHERE tenant_id = $1 AND _groups && $2`, [tenantId, groups]);
    try {
      for (;;) {
        const batch = await q.query(`FETCH ${batchSize} FROM clientdb_scan`);
        if (batch.rows.length === 0) break;
        yield batch.rows.map((r) => this.record(model, r));
      }
    } finally {
      await q.query(`CLOSE clientdb_scan`);
    }
  }

  async page(q: Queryable, model: string, after: { tenantId: string; id: string } | null, limit: number, options: { tenantId?: string; forUpdate?: boolean; untracked?: boolean }) {
    if (options.untracked) return [];
    const params: unknown[] = [after?.tenantId ?? "", after?.id ?? "", limit];
    const tenantFilter = options.tenantId ? ` AND tenant_id = $${params.push(options.tenantId)}` : "";
    const result = await q.query(`SELECT * FROM ${tableName(model)} WHERE (tenant_id, id) > ($1, $2)${tenantFilter} ORDER BY tenant_id, id LIMIT $3${options.forUpdate ? " FOR UPDATE" : ""}`, params);
    return result.rows.map((r) => ({ ...this.record(model, r), tenantId: r.tenant_id as string, id: r.id as string }));
  }

  async countByTenant(q: Queryable, model: string, tenantId?: string) {
    const result = await q.query(`SELECT tenant_id, count(*)::int AS n FROM ${tableName(model)}${tenantId ? " WHERE tenant_id = $1" : ""} GROUP BY tenant_id`, tenantId ? [tenantId] : []);
    return result.rows.map((r) => ({ tenantId: r.tenant_id as string, n: Number(r.n) }));
  }

  async countUntracked() {
    return 0;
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

  async cascadeGroups(q: Queryable, tenantId: string, model: string, fk: string, parentIds: readonly string[], groups: readonly string[]) {
    const table = tableName(model);
    const result = await q.query(
      `WITH old AS (SELECT id, _groups FROM ${table} WHERE tenant_id = $1 AND ${quote(fk)} = ANY($2) FOR UPDATE)
       UPDATE ${table} AS c SET _groups = $3, _revision = nextval('clientdb_revision') FROM old
       WHERE c.tenant_id = $1 AND c.id = old.id AND old._groups IS DISTINCT FROM $3::text[]
       RETURNING c.*, old._groups AS old_groups`,
      [tenantId, parentIds, groups],
    );
    return result.rows.map((r) => ({ ...this.record(model, r), oldGroups: r.old_groups as string[] }));
  }

  async referencingIds(q: Queryable, tenantId: string, model: string, fk: string, parentIds: readonly string[]) {
    if (parentIds.length === 0) return [];
    const result = await q.query(`SELECT id FROM ${tableName(model)} WHERE tenant_id = $1 AND ${quote(fk)} = ANY($2::text[]) ORDER BY id`, [tenantId, parentIds]);
    return result.rows.map((r) => r.id as string);
  }
}

/* ------------------------------------------------------------------------------------------------
 * External: existing tables (e.g. Prisma-managed) + `clientdb_row` side table for metadata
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
  /** Sequence for revisions (Prisma: the autoincrement sequence of `clientdb_revision`). */
  readonly revSequence: string;
}

const META = "clientdb_row";
const INFRA = ["clientdb_outbox", "clientdb_log", "clientdb_head", "clientdb_viewer_groups", "clientdb_group_touch", "clientdb_transactions", "clientdb_changes", META];

export class ExternalTables implements Tables {
  readonly kind = "external" as const;
  constructor(
    private readonly schema: AnySchema,
    readonly mapping: ExternalMapping,
  ) {}

  private model(model: string) {
    const mapped = this.mapping.models[model];
    if (!mapped) throw new Error(`Model "${model}" has no external table mapping`);
    return mapped;
  }

  private col(model: string, field: string, alias = "t") {
    return `${alias}.${quote(this.model(model).columns[field]!.column)}`;
  }

  private cast(model: string, field: string) {
    return `::${this.model(model).columns[field]!.sqlType}`;
  }

  /** `id` as text: the key column, or key columns joined with `|`. */
  private idExpr(model: string, alias = "t") {
    const mapped = this.model(model);
    return mapped.key.length === 1 ? `${this.col(model, mapped.key[0]!, alias)}::text` : mapped.key.map((k) => `${this.col(model, k, alias)}::text`).join(` || '|' || `);
  }

  /** Index-friendly equality on the key columns for an id parameter. */
  private keyWhere(model: string, id: string, params: unknown[], alias = "t") {
    const mapped = this.model(model);
    const parts = mapped.key.length === 1 ? [id] : id.split("|");
    return mapped.key.map((k, i) => `${this.col(model, k, alias)} = $${params.push(parts[i])}${this.cast(model, k)}`).join(" AND ");
  }

  /** Join of the side table `r` to the data table `t` on the key, index-usable from either side. */
  private metaJoin(model: string) {
    const mapped = this.model(model);
    const toData =
      mapped.key.length === 1
        ? `${this.col(model, mapped.key[0]!)} = r.id${this.cast(model, mapped.key[0]!)}`
        : mapped.key.map((k, i) => `${this.col(model, k)} = split_part(r.id, '|', ${i + 1})${this.cast(model, k)}`).join(" AND ");
    return `r.id = ${this.idExpr(model)} AND ${toData}`;
  }

  /**
   * The side table's row of each `t` row, looked up by key. A plain LEFT JOIN under `ORDER BY key LIMIT` is planned
   * as a merge join that reads the side table's whole index from its start on every page.
   */
  private metaLookup(model: string) {
    return `LEFT JOIN LATERAL (SELECT * FROM ${META} r WHERE r.tenant_id = $1 AND r.model = $2 AND ${this.metaJoin(model)} LIMIT 1) r ON TRUE`;
  }

  private selectList(model: string) {
    const mapped = this.model(model);
    // pg reads `timestamp without time zone` in the process time zone; Prisma stores UTC wall time there.
    const fields = Object.keys(mapped.columns).map((f) => {
      const column = this.col(model, f);
      return `${/^timestamp(\(\d+\))?$/.test(mapped.columns[f]!.sqlType) ? `(${column} AT TIME ZONE 'UTC')` : column} AS ${quote(f)}`;
    });
    if (!("id" in mapped.columns)) fields.push(`${this.idExpr(model)} AS "id"`);
    return fields.join(", ");
  }

  private toRow(model: string, record: Record<string, unknown>): RowObject {
    const meta = this.schema.meta[model]!;
    const mapped = this.model(model);
    const row: RowObject = {};
    for (const field of meta.fieldNames) {
      const value = record[field];
      const conversion = mapped.columns[field]?.conversion ?? "plain";
      if (value === null || value === undefined) row[field] = null;
      else if (conversion === "timestamp") row[field] = value instanceof Date ? value.getTime() : new Date(value as string).getTime();
      else if (conversion === "bigint") row[field] = Number(value);
      else if (conversion === "decimal") row[field] = String(value);
      else row[field] = value;
    }
    return row;
  }

  private param(model: string, field: string, value: unknown) {
    const conversion = this.model(model).columns[field]!.conversion;
    if (value === null || value === undefined) return null;
    if (conversion === "timestamp") return new Date(value as number).toISOString();
    if (conversion === "json") return JSON.stringify(value);
    if (conversion === "bigint") return String(value);
    return value;
  }

  private record(model: string, record: Record<string, unknown>): StoredRecord {
    return {
      row: this.toRow(model, record),
      revision: Number(record._revision ?? 0),
      groups: (record._groups as string[] | null) ?? [],
      fieldReaders: (record._field_readers as FieldReaders | null) ?? {},
    };
  }

  async install(q: Queryable) {
    for (const table of INFRA) {
      const exists = await q.query(`SELECT to_regclass($1) AS t`, [`public.${quote(table)}`]);
      if (!exists.rows[0].t) throw new Error(`Table ${table} is missing: add the clientdb models to schema.prisma (\`npx clientdb-prisma models\`) and run prisma migrate`);
    }
    for (const [table, column] of [
      ["clientdb_log", "created_at"],
      ["clientdb_log", "nonce"],
      ["clientdb_head", "transactions_horizon"],
      ["clientdb_transactions", "head"],
      [META, "field_readers"],
    ]) {
      const exists = await q.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`, [table, column]);
      if (exists.rows.length === 0) throw new Error(`${table} has no ${column} column: replace the clientdb models in schema.prisma with the current \`npx clientdb-prisma models\` and run prisma migrate`);
    }
    await q.query(`INSERT INTO clientdb_head (id, head) VALUES (1, 0) ON CONFLICT DO NOTHING`);
  }

  async nextRevisions(q: Queryable, count: number) {
    if (count === 0) return [];
    const result = await q.query(`SELECT nextval('${this.mapping.revSequence}')::text AS revision FROM generate_series(1, $1::int)`, [count]);
    return result.rows.map((r) => Number(r.revision));
  }

  async get(q: Queryable, tenantId: string, model: string, id: string, lock: "share" | "update" | null) {
    const params: unknown[] = [tenantId, model, id];
    const where = this.keyWhere(model, id, params);
    const result = await q.query(
      `SELECT ${this.selectList(model)}, ${this.metaList()} FROM ${quote(this.model(model).table)} t
       LEFT JOIN ${META} r ON r.tenant_id = $1 AND r.model = $2 AND r.id = $3
       WHERE ${where}${lock === "share" ? " FOR SHARE OF t" : lock === "update" ? " FOR UPDATE OF t" : ""}`,
      params,
    );
    return result.rows[0] ? this.record(model, result.rows[0]) : null;
  }

  async getMany(q: Queryable, tenantId: string, model: string, ids: readonly string[], lock: "share" | "update" | null) {
    const out = new Map<string, StoredRecord>();
    if (ids.length === 0) return out;
    const mapped = this.model(model);
    if (mapped.key.length !== 1) {
      for (const id of [...ids].sort()) {
        const stored = await this.get(q, tenantId, model, id, lock);
        if (stored) out.set(id, stored);
      }
      return out;
    }
    const key = mapped.key[0]!;
    const result = await q.query(
      `SELECT ${this.selectList(model)}, ${this.metaList()} FROM ${quote(mapped.table)} t
       LEFT JOIN ${META} r ON r.tenant_id = $1 AND r.model = $2 AND r.id = ${this.idExpr(model)}
       WHERE ${this.col(model, key)} = ANY($3${this.cast(model, key)}[]) ORDER BY ${this.col(model, key)}${lock === "share" ? " FOR SHARE OF t" : lock === "update" ? " FOR UPDATE OF t" : ""}`,
      [tenantId, model, ids],
    );
    for (const record of result.rows) out.set(String(record.id), this.record(model, record));
    return out;
  }

  async find(q: Queryable, _tenantId: string, model: string, field: string, value: unknown) {
    if (field === "id" && !("id" in this.model(model).columns)) {
      const row = await this.get(q, _tenantId, model, String(value), null);
      return row ? [row.row] : [];
    }
    const result = await q.query(`SELECT ${this.selectList(model)} FROM ${quote(this.model(model).table)} t WHERE ${this.col(model, field)} = $1${this.cast(model, field)}`, [this.param(model, field, value)]);
    return result.rows.map((r) => this.toRow(model, r));
  }

  /** The side table's columns as `StoredRecord` reads them. */
  private metaList() {
    return "r.revision::text AS _revision, r.groups AS _groups, r.field_readers AS _field_readers";
  }

  private async putMeta(q: Queryable, tenantId: string, model: string, id: string, row: RowObject, revision: number, routing: Routing) {
    await q.query(
      `INSERT INTO ${META} (tenant_id, model, id, revision, groups, field_readers, data) VALUES ($1, $2, $3, $4::bigint, $5::text[], $6::jsonb, $7::jsonb)
       ON CONFLICT (tenant_id, model, id) DO UPDATE SET revision = EXCLUDED.revision, groups = EXCLUDED.groups, field_readers = EXCLUDED.field_readers, data = EXCLUDED.data`,
      [tenantId, model, id, String(revision), routing.groups, JSON.stringify(routing.fieldReaders), JSON.stringify(row)],
    );
  }

  async insert(q: Queryable, tenantId: string, model: string, row: RowObject, revision: number, routing: Routing) {
    const mapped = this.model(model);
    const now = Date.now();
    const fields = insertedFields(this.schema.meta[model]!, row).filter((f) => f in mapped.columns);
    const params: unknown[] = [];
    const values = fields.map((field) => `$${params.push(this.param(model, field, mapped.updatedAt.includes(field) ? (row[field] ?? now) : row[field]))}${this.cast(model, field)}`);
    const result = await q.query(
      `INSERT INTO ${quote(mapped.table)} AS t (${fields.map((f) => quote(mapped.columns[f]!.column)).join(", ")}) VALUES (${values.join(", ")}) RETURNING ${this.selectList(model)}`,
      params,
    );
    const stored = this.toRow(model, result.rows[0]);
    await this.putMeta(q, tenantId, model, String(stored.id), stored, revision, routing);
    return stored;
  }

  async update(q: Queryable, tenantId: string, model: string, id: string, patch: RowObject, revision: number) {
    const mapped = this.model(model);
    const params: unknown[] = [];
    const now = Date.now();
    const fields = [...new Set([...Object.keys(patch), ...mapped.updatedAt])];
    const sets = fields.map((f) => `${quote(mapped.columns[f]!.column)} = $${params.push(this.param(model, f, mapped.updatedAt.includes(f) && !(f in patch) ? now : patch[f]))}${this.cast(model, f)}`);
    const where = this.keyWhere(model, id, params);
    const result = await q.query(`UPDATE ${quote(mapped.table)} t SET ${sets.join(", ")} WHERE ${where} RETURNING ${this.selectList(model)}`, params);
    const stored = this.toRow(model, result.rows[0]);
    await q.query(`UPDATE ${META} SET revision = $4::bigint, data = $5::jsonb WHERE tenant_id = $1 AND model = $2 AND id = $3`, [tenantId, model, id, String(revision), JSON.stringify(stored)]);
    return stored;
  }

  async setMeta(q: Queryable, tenantId: string, model: string, id: string, row: RowObject, revision: number, routing: Routing) {
    await this.putMeta(q, tenantId, model, id, row, revision, routing);
  }

  async setMetaMany(q: Queryable, tenantId: string, model: string, items: readonly MetaItem[]) {
    if (items.length === 0) return;
    await q.query(
      `INSERT INTO ${META} (tenant_id, model, id, revision, groups, field_readers, data)
       SELECT $1, $2, v.id, v.revision, v.groups, v.field_readers, v.data FROM jsonb_to_recordset($3::jsonb) AS v(id text, revision bigint, groups text[], field_readers jsonb, data jsonb)
       ON CONFLICT (tenant_id, model, id) DO UPDATE SET revision = EXCLUDED.revision, groups = EXCLUDED.groups, field_readers = EXCLUDED.field_readers, data = EXCLUDED.data`,
      [tenantId, model, JSON.stringify(items.map((item) => ({ id: item.id, revision: item.revision, groups: item.groups, field_readers: item.fieldReaders, data: item.row })))],
    );
  }

  async delete(q: Queryable, tenantId: string, model: string, id: string) {
    const params: unknown[] = [];
    await q.query(`DELETE FROM ${quote(this.model(model).table)} t WHERE ${this.keyWhere(model, id, params)}`, params);
    await this.forget(q, tenantId, model, id);
  }

  async forget(q: Queryable, tenantId: string, model: string, id: string) {
    await q.query(`DELETE FROM ${META} WHERE tenant_id = $1 AND model = $2 AND id = $3`, [tenantId, model, id]);
  }

  async snapshots(q: Queryable, tenantId: string, model: string, ids: readonly string[]) {
    const out = new Map<string, StoredRecord>();
    if (ids.length === 0) return out;
    const result = await q.query(
      `SELECT id, data, revision::text AS revision, groups, field_readers FROM ${META} WHERE tenant_id = $1 AND model = $2 AND id = ANY($3::text[]) ORDER BY id FOR UPDATE`,
      [tenantId, model, ids],
    );
    for (const stored of result.rows) {
      out.set(stored.id as string, {
        row: (typeof stored.data === "string" ? JSON.parse(stored.data) : stored.data) as RowObject,
        revision: Number(stored.revision),
        groups: stored.groups as string[],
        fieldReaders: stored.field_readers as FieldReaders,
      });
    }
    return out;
  }

  private visibleQuery(model: string, filter?: RowFilter, params: unknown[] = []) {
    const extra = filter ? ` AND ${this.col(model, filter.field)} = ANY($${params.push(filter.values.map((value) => this.param(model, filter.field, value)))}${this.cast(model, filter.field)}[])` : "";
    return `SELECT ${this.selectList(model)}, ${this.metaList()} FROM ${META} r JOIN ${quote(this.model(model).table)} t ON ${this.metaJoin(model)}
            WHERE r.tenant_id = $1 AND r.model = $2 AND r.groups && $3::text[]${extra}`;
  }

  async selectByGroups(q: Queryable, tenantId: string, model: string, groups: readonly string[], filter?: RowFilter, limit?: number) {
    const params: unknown[] = [tenantId, model, groups];
    if (filter && filter.field === "id" && !("id" in this.model(model).columns)) {
      const out: StoredRecord[] = [];
      for (const value of filter.values) {
        if (limit !== undefined && out.length >= limit) break;
        const row = await this.get(q, tenantId, model, String(value), null);
        if (row && row.groups.some((g) => groups.includes(g))) out.push(row);
      }
      return out;
    }
    const order = limit === undefined ? "" : ` ORDER BY ${filter ? this.col(model, filter.field) : "r.id"} LIMIT ${Math.max(0, Math.floor(limit))}`;
    const sql = `${this.visibleQuery(model, filter, params)}${order}`;
    return (await q.query(sql, params)).rows.map((r) => this.record(model, r));
  }

  async selectRevealed(q: Queryable, tenantId: string, model: string, groups: readonly string[]) {
    const result = await q.query(
      `SELECT ${this.selectList(model)}, ${this.metaList()} FROM ${META} r JOIN ${quote(this.model(model).table)} t ON ${this.metaJoin(model)}
       WHERE r.tenant_id = $1 AND r.model = $2 AND r.field_readers ?| $3::text[]`,
      [tenantId, model, groups],
    );
    return result.rows.map((r) => this.record(model, r));
  }

  async query(q: Queryable, tenantId: string, model: string, groups: readonly string[], query: TableQuery) {
    const mapped = this.model(model);
    const virtualId = (field: string) => field === "id" && !("id" in mapped.columns);
    const columns: QueryColumns = {
      meta: this.schema.meta[model]!,
      column: (field) => (virtualId(field) ? `(${this.idExpr(model)})` : this.col(model, field)),
      type: (field) => (virtualId(field) ? "text" : mapped.columns[field]!.sqlType),
      value: (field, value) => (virtualId(field) ? value : this.param(model, field, value)),
    };
    const params: unknown[] = [tenantId, model, groups];
    const { where, orderBy } = compileQuery(columns, query, params);
    const sql = `${this.visibleQuery(model, undefined, params)}${where.map((condition) => ` AND ${condition}`).join("")} ORDER BY ${orderBy} LIMIT $${params.push(query.limit)}`;
    return (await q.query(sql, params)).rows.map((r) => this.record(model, r));
  }

  async *scanByGroups(q: Queryable, tenantId: string, model: string, groups: readonly string[], batchSize: number) {
    const params: unknown[] = [tenantId, model, groups];
    await q.query(`DECLARE clientdb_scan NO SCROLL CURSOR FOR ${this.visibleQuery(model, undefined, params)}`, params);
    try {
      for (;;) {
        const batch = await q.query(`FETCH ${batchSize} FROM clientdb_scan`);
        if (batch.rows.length === 0) break;
        yield batch.rows.map((r) => this.record(model, r));
      }
    } finally {
      await q.query(`CLOSE clientdb_scan`);
    }
  }

  /** External tables hold one tenant's data; the engine's tenant id only scopes its own tables. */
  readonly tenantId = "default";

  async page(q: Queryable, model: string, after: { tenantId: string; id: string } | null, limit: number, options: { tenantId?: string; forUpdate?: boolean; untracked?: boolean }) {
    const mapped = this.model(model);
    const tenantId = options.tenantId ?? this.tenantId;
    const params: unknown[] = [tenantId, model, limit];
    let where = "TRUE";
    if (after) {
      const parts = mapped.key.length === 1 ? [after.id] : after.id.split("|");
      where = `(${mapped.key.map((k) => this.col(model, k)).join(", ")}) > (${mapped.key.map((k, i) => `$${params.push(parts[i])}${this.cast(model, k)}`).join(", ")})`;
    }
    const result = await q.query(
      `SELECT ${this.selectList(model)}, ${this.metaList()} FROM ${quote(mapped.table)} t
       ${this.metaLookup(model)}
       WHERE ${where}${options.untracked ? " AND r.id IS NULL" : ""} ORDER BY ${mapped.key.map((k) => this.col(model, k)).join(", ")} LIMIT $3${options.forUpdate ? " FOR UPDATE OF t" : ""}`,
      params,
    );
    return result.rows.map((r) => ({ ...this.record(model, r), tenantId, id: String(r.id) }));
  }

  /** Keyset pages of rows with their last synced copy (`snapshot`, null when never synced), for `reconcile()`. */
  async pageWithSnapshots(q: Queryable, model: string, after: { tenantId: string; id: string } | null, limit: number): Promise<(PagedRecord & { snapshot: RowObject | null })[]> {
    const mapped = this.model(model);
    const params: unknown[] = [this.tenantId, model, limit];
    let where = "TRUE";
    if (after) {
      const parts = mapped.key.length === 1 ? [after.id] : after.id.split("|");
      where = `(${mapped.key.map((k) => this.col(model, k)).join(", ")}) > (${mapped.key.map((k, i) => `$${params.push(parts[i])}${this.cast(model, k)}`).join(", ")})`;
    }
    const result = await q.query(
      `SELECT ${this.selectList(model)}, ${this.metaList()}, r.data AS _data FROM ${quote(mapped.table)} t
       ${this.metaLookup(model)}
       WHERE ${where} ORDER BY ${mapped.key.map((k) => this.col(model, k)).join(", ")} LIMIT $3`,
      params,
    );
    return result.rows.map((r) => ({
      ...this.record(model, r),
      tenantId: this.tenantId,
      id: String(r.id),
      snapshot: r._data == null ? null : ((typeof r._data === "string" ? JSON.parse(r._data) : r._data) as RowObject),
    }));
  }

  /** Ids with sync metadata whose row no longer exists (deleted outside the engine). */
  async deletedIds(q: Queryable, tenantId: string, model: string): Promise<string[]> {
    const result = await q.query(
      `SELECT r.id FROM ${META} r WHERE r.tenant_id = $1 AND r.model = $2 AND NOT EXISTS (SELECT 1 FROM ${quote(this.model(model).table)} t WHERE ${this.metaJoin(model)})`,
      [tenantId, model],
    );
    return result.rows.map((r) => String(r.id));
  }

  async countByTenant(q: Queryable, model: string) {
    const result = await q.query(`SELECT count(*)::int AS n FROM ${quote(this.model(model).table)}`);
    return [{ tenantId: this.tenantId, n: Number(result.rows[0].n) }];
  }

  async countUntracked(q: Queryable, model: string) {
    const result = await q.query(
      `SELECT count(*)::int AS n FROM ${quote(this.model(model).table)} t
       WHERE NOT EXISTS (SELECT 1 FROM ${META} r WHERE r.tenant_id = $1 AND r.model = $2 AND ${this.metaJoin(model)})`,
      [this.tenantId, model],
    );
    return Number(result.rows[0].n);
  }

  async archivedBefore(q: Queryable, model: string, before: number, after: { tenantId: string; id: string } | null, limit: number) {
    const mapped = this.model(model);
    const keyColumns = mapped.key.map((k) => this.col(model, k)).join(", ");
    const params: unknown[] = [this.param(model, "archivedAt", before), limit];
    let where = `${this.col(model, "archivedAt")} < $1${this.cast(model, "archivedAt")}`;
    if (after) {
      const parts = mapped.key.length === 1 ? [after.id] : after.id.split("|");
      where += ` AND (${keyColumns}) > (${mapped.key.map((k, i) => `$${params.push(parts[i])}${this.cast(model, k)}`).join(", ")})`;
    }
    const result = await q.query(`SELECT ${this.idExpr(model)} AS id FROM ${quote(mapped.table)} t WHERE ${where} ORDER BY ${keyColumns} LIMIT $2`, params);
    return result.rows.map((r) => ({ tenantId: this.tenantId, id: String(r.id) }));
  }

  async ids(q: Queryable, _tenantId: string, model: string) {
    return (await q.query(`SELECT ${this.idExpr(model)} AS id FROM ${quote(this.model(model).table)} t`)).rows.map((r) => String(r.id));
  }

  async cascadeGroups(q: Queryable, tenantId: string, model: string, fk: string, parentIds: readonly string[], groups: readonly string[]) {
    const mapped = this.model(model);
    const fkCast = mapped.columns[fk]!.sqlType;
    const result = await q.query(
      `WITH old AS (
         SELECT r.id, r.groups FROM ${META} r JOIN ${quote(mapped.table)} t ON ${this.metaJoin(model)}
         WHERE r.tenant_id = $1 AND r.model = $2 AND ${this.col(model, fk)} = ANY($3::${fkCast}[]) FOR UPDATE OF r
       )
       UPDATE ${META} AS r SET groups = $4::text[], revision = nextval('${this.mapping.revSequence}') FROM old
       WHERE r.tenant_id = $1 AND r.model = $2 AND r.id = old.id AND old.groups IS DISTINCT FROM $4::text[]
       RETURNING r.id, r.revision::text AS revision, old.groups AS old_groups`,
      [tenantId, model, parentIds, groups],
    );
    const out: (StoredRecord & { oldGroups: string[] })[] = [];
    for (const r of result.rows) {
      const current = await this.get(q, tenantId, model, r.id, null);
      if (current) out.push({ row: current.row, revision: Number(r.revision), groups: [...groups], fieldReaders: current.fieldReaders, oldGroups: r.old_groups as string[] });
    }
    return out;
  }

  async referencingIds(q: Queryable, tenantId: string, model: string, fk: string, parentIds: readonly string[]) {
    if (parentIds.length === 0) return [];
    const result = await q.query(
      `SELECT ${this.idExpr(model)} AS id FROM ${quote(this.model(model).table)} t WHERE ${this.col(model, fk)} = ANY($1${this.cast(model, fk)}[])
       UNION SELECT r.id FROM ${META} r WHERE r.tenant_id = $2 AND r.model = $3 AND r.data->>$4 = ANY($5::text[])
       ORDER BY id`,
      [parentIds.map((id) => this.param(model, fk, id)), tenantId, model, fk, parentIds],
    );
    return result.rows.map((r) => String(r.id));
  }
}
