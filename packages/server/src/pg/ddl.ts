import type { AnySchema, FieldConfig } from "@clientdb/schema";

export function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

export function tableName(model: string): string {
  return quote(`m_${model}`);
}

function columnType(config: FieldConfig): string {
  switch (config.kind) {
    case "number":
    case "timestamp":
      return "double precision";
    case "boolean":
      return "boolean";
    case "json":
      return "jsonb";
    default:
      return "text";
  }
}

/** Creates model tables plus the engine's infrastructure tables (idempotent). */
export function schemaDDL(schema: AnySchema): string[] {
  const statements: string[] = [
    `CREATE SEQUENCE IF NOT EXISTS clientdb_revision`,
    `CREATE TABLE IF NOT EXISTS clientdb_outbox (id bigserial PRIMARY KEY, tenant_id text NOT NULL, xid xid8 NOT NULL DEFAULT pg_current_xact_id(), client_id text, client_transaction_id text, actions jsonb NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS clientdb_log (sync_id bigint PRIMARY KEY, tenant_id text NOT NULL, client_id text, client_transaction_id text, actions jsonb NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS clientdb_log_tenant ON clientdb_log (tenant_id, sync_id)`,
    `CREATE TABLE IF NOT EXISTS clientdb_head (id int PRIMARY KEY, head bigint NOT NULL)`,
    `INSERT INTO clientdb_head (id, head) VALUES (1, 0) ON CONFLICT DO NOTHING`,
    `CREATE TABLE IF NOT EXISTS clientdb_group_touch (tenant_id text NOT NULL, group_key text NOT NULL, last_sync_id bigint NOT NULL, PRIMARY KEY (tenant_id, group_key))`,
    `CREATE TABLE IF NOT EXISTS clientdb_transactions (tenant_id text NOT NULL, client_id text NOT NULL, client_transaction_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, client_id, client_transaction_id))`,
    `CREATE TABLE IF NOT EXISTS clientdb_viewer_groups (tenant_id text NOT NULL, viewer_id text NOT NULL, groups text[] NOT NULL, PRIMARY KEY (tenant_id, viewer_id))`,
  ];
  for (const meta of Object.values(schema.meta)) {
    const table = tableName(meta.name);
    const columns = meta.fieldNames.map((f) => `${quote(f)} ${columnType(meta.fields[f]!)}${meta.fields[f]!.nullable || f === "id" ? "" : " NOT NULL"}`);
    statements.push(
      `CREATE TABLE IF NOT EXISTS ${table} (tenant_id text NOT NULL, ${columns.join(", ")}, _revision bigint NOT NULL, _groups text[] NOT NULL DEFAULT '{}', PRIMARY KEY (tenant_id, id))`,
      `CREATE INDEX IF NOT EXISTS ${quote(`m_${meta.name}_groups`)} ON ${table} USING gin (_groups)`,
    );
    for (const index of meta.indexes) {
      statements.push(`CREATE INDEX IF NOT EXISTS ${quote(`m_${meta.name}_${index.join("_")}`)} ON ${table} (tenant_id, ${index.map(quote).join(", ")})`);
    }
    // Lookups by any FK target used in rules (e.g. member.role for validation, member.orgId) stay cheap.
    for (const field of meta.fieldNames) {
      const config = meta.fields[field]!;
      if (config.kind === "uuid" && !meta.indexes.some((i) => i[0] === field)) {
        statements.push(`CREATE INDEX IF NOT EXISTS ${quote(`m_${meta.name}_${field}`)} ON ${table} (tenant_id, ${quote(field)})`);
      }
    }
  }
  return statements;
}
