import type { AccessPlan, Atom, Cond, Term } from "@clientdb/core";
import { hashString, type AnySchema } from "@clientdb/schema";
import type { CompiledAccess } from "../permissions/plan";
import type { Permissions } from "../permissions/ir";
import { quote } from "./ddl";
import type { ModelSql, Queryable, Tables } from "./tables";

/**
 * Schema `clientdb`: the engine's storage, and the capture trigger every model table carries.
 *
 * - `changes`: the capture queue. Each row is one changed table row (`old` and `new` routing values, null when absent),
 *   a bulk marker (`bulk`: one per statement over `bulkRows` rows, or per `TRUNCATE`), or the confirmation marker of a
 *   client transaction the engine applied. The drain turns committed entries into log actions.
 * - `log`: one action per position; `head` the last position; `transactions` the client transaction ids applied;
 *   `viewer_tokens` every viewer's tokens as last logged; `plan` the access plan served; `version` the storage version.
 * - `schemas`: every manifest a release or a client recorded, by schema id: what each schema id's clients understand.
 */
export const STORAGE_VERSION = 3;
const CAPTURE_VERSION = 3;
/** A bulk marker lists at most this many tokens; more make it model-wide. */
export const BULK_TOKEN_LIMIT = 100;
const ALIAS = "__row__";

export function storageDDL(): string[] {
  return [
    `CREATE SCHEMA IF NOT EXISTS clientdb`,
    `CREATE TABLE IF NOT EXISTS clientdb.version (id int PRIMARY KEY, storage int NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS clientdb.changes (id bigserial PRIMARY KEY, xid xid8 NOT NULL DEFAULT pg_current_xact_id(), tenant_id text NOT NULL, model text, row_id text, old jsonb, new jsonb, bulk jsonb, client_id text, client_transaction_id text)`,
    `CREATE TABLE IF NOT EXISTS clientdb.log (position bigint PRIMARY KEY, nonce text NOT NULL, tenant_id text NOT NULL, action jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE INDEX IF NOT EXISTS log_tenant ON clientdb.log (tenant_id, position)`,
    `CREATE TABLE IF NOT EXISTS clientdb.head (id int PRIMARY KEY, head bigint NOT NULL, transactions_horizon bigint NOT NULL DEFAULT 0, drained bigint NOT NULL DEFAULT 0)`,
    `ALTER TABLE clientdb.head ADD COLUMN IF NOT EXISTS drained bigint NOT NULL DEFAULT 0`,
    `INSERT INTO clientdb.head (id, head) VALUES (1, 0) ON CONFLICT DO NOTHING`,
    `CREATE TABLE IF NOT EXISTS clientdb.transactions (tenant_id text NOT NULL, client_id text NOT NULL, client_transaction_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), head bigint, PRIMARY KEY (tenant_id, client_id, client_transaction_id))`,
    `CREATE TABLE IF NOT EXISTS clientdb.viewer_tokens (tenant_id text NOT NULL, viewer_id text NOT NULL, tokens text[] NOT NULL, PRIMARY KEY (tenant_id, viewer_id))`,
    `CREATE TABLE IF NOT EXISTS clientdb.plan (id int PRIMARY KEY, hash text NOT NULL, plan jsonb NOT NULL, version text NOT NULL, snapshot jsonb)`,
    `CREATE TABLE IF NOT EXISTS clientdb.migrations (version int PRIMARY KEY, name text, applied_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS clientdb.schemas (id text PRIMARY KEY, models jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
    `INSERT INTO clientdb.version (id, storage) VALUES (1, ${STORAGE_VERSION}) ON CONFLICT (id) DO UPDATE SET storage = EXCLUDED.storage`,
  ];
}

/**
 * A table's capture function, from its trigger arguments (see `triggerArguments`): model, the row id over `__row__`, its
 * routing values as jsonb, its tokens as text[] (empty: bulk markers are model-wide), the bulk threshold, the tenant,
 * and its synced columns as a jsonb array.
 * The SQL is static, so Postgres plans each statement once per session. A statement over the threshold writes one bulk
 * marker per tenant; others one entry per changed row, old and new routing values joined on the key (a key change is a
 * delete plus an insert; rows an UPDATE left as they were, or changed only in columns the schema doesn't sync, write nothing). The sequencer is notified only when the
 * queue was empty: a busy drain keeps draining. Empty means every id the queue handed out was drained, read from the
 * sequence without visibility checks (counting committed entries meant checking every concurrent writer's entries); a
 * writer whose entries roll back may leave a wake-up to the follow-up checks or the timer.
 */
function captureFunction(name: string, fingerprint: string, args: readonly string[]): string {
  const [model, key, routing, tokens, bulkRows, tenant, synced] = args as [string, string, string, string, string, string, string];
  const as = (sql: string, alias: string) => sql.replaceAll(ALIAS, alias);
  const modelLiteral = literal(model);
  const bulk = (source: string) =>
    tokens === ""
      ? `INSERT INTO clientdb.changes (tenant_id, model, row_id, bulk) SELECT DISTINCT ${tenant}, ${modelLiteral}, '*', '{"tokens": null}'::jsonb FROM ${source} ${ALIAS};`
      : `INSERT INTO clientdb.changes (tenant_id, model, row_id, bulk) SELECT tenant, ${modelLiteral}, '*', jsonb_build_object('tokens', CASE WHEN count(DISTINCT token) > ${BULK_TOKEN_LIMIT} THEN NULL ELSE coalesce(jsonb_agg(DISTINCT token) FILTER (WHERE token IS NOT NULL), '[]'::jsonb) END) FROM (SELECT ${tenant} AS tenant, unnest(${tokens}) AS token FROM ${source} ${ALIAS}) tokens GROUP BY tenant;`;
  const rows = (column: "old" | "new", source: string) => `INSERT INTO clientdb.changes (tenant_id, model, row_id, ${column}) SELECT ${tenant}, ${modelLiteral}, ${key}, ${routing} FROM ${source} ${ALIAS};`;
  // A key change, or a change to a column the schema syncs: writes to other columns (upload progress, last-seen times)
  // cost the engine nothing.
  const joined = `clientdb_old o FULL OUTER JOIN clientdb_new n ON (${as(tenant, "o")}, ${as(key, "o")}) = (${as(tenant, "n")}, ${as(key, "n")})`;
  const changedRow = `${as(key, "o")} IS NULL OR ${as(key, "n")} IS NULL OR ${as(synced, "o")} IS DISTINCT FROM ${as(synced, "n")}`;
  const updated =
    `INSERT INTO clientdb.changes (tenant_id, model, row_id, old, new) SELECT coalesce(${as(tenant, "n")}, ${as(tenant, "o")}), ${modelLiteral}, coalesce(${as(key, "n")}, ${as(key, "o")}), ` +
    `CASE WHEN ${as(key, "o")} IS NULL THEN NULL ELSE ${as(routing, "o")} END, CASE WHEN ${as(key, "n")} IS NULL THEN NULL ELSE ${as(routing, "n")} END ` +
    `FROM ${joined} ` +
    `WHERE ${changedRow}`;
  return `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $capture$
-- clientdb capture ${fingerprint}
DECLARE
  was_empty boolean := (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM clientdb.changes_id_seq) <= (SELECT drained FROM clientdb.head WHERE id = 1);
  affected bigint;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    INSERT INTO clientdb.changes (tenant_id, model, row_id, bulk) VALUES ('*', ${modelLiteral}, '*', '{"tokens": null}'::jsonb);
  ELSIF TG_OP = 'INSERT' THEN
    SELECT count(*) INTO affected FROM clientdb_new;
    IF affected = 0 THEN RETURN NULL; END IF;
    IF affected > ${Number(bulkRows)} THEN ${bulk("clientdb_new")} ELSE ${rows("new", "clientdb_new")} END IF;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT count(*) INTO affected FROM clientdb_old;
    IF affected = 0 THEN RETURN NULL; END IF;
    IF affected > ${Number(bulkRows)} THEN ${bulk("clientdb_old")} ELSE ${rows("old", "clientdb_old")} END IF;
  ELSE
    SELECT count(*) INTO affected FROM clientdb_new;
    IF affected = 0 THEN RETURN NULL; END IF;
    IF affected > ${Number(bulkRows)} THEN
      SELECT count(*) INTO affected FROM ${joined} WHERE ${changedRow};
      IF affected = 0 THEN RETURN NULL; END IF;
      ${bulk("(SELECT * FROM clientdb_old UNION ALL SELECT * FROM clientdb_new)")}
    ELSE
      ${updated};
      GET DIAGNOSTICS affected = ROW_COUNT;
      IF affected = 0 THEN RETURN NULL; END IF;
    END IF;
  END IF;
  IF was_empty THEN
    PERFORM pg_notify('clientdb_changes', '');
  END IF;
  RETURN NULL;
END
$capture$`;
}

/** The capture function of a table, and the fingerprint of what it records (the trigger's argument). */
function captureFor(table: string, args: readonly string[]): { name: string; fingerprint: string } {
  return { name: `clientdb.capture_${hashString(table)}`, fingerprint: `${CAPTURE_VERSION}:${hashString(args.join("\u0000"))}` };
}

/* ------------------------------------------------------------------------------------------------
 * What the capture trigger records per model
 * ---------------------------------------------------------------------------------------------- */

export interface CaptureSpec {
  readonly model: string;
  /** Fields whose old and new values the queue records. */
  readonly routing: readonly string[];
  /** Fields the access plan reads on this model: a change to none of them leaves the row's readers as they were. */
  readonly signature: readonly string[];
  /** Whether bulk markers name the rows' tokens (false: model-wide, the model has edge terms or no plan). */
  readonly tokens: boolean;
  /** Every field the schema syncs: an UPDATE that changes none of them (nor the key) records nothing. */
  readonly synced: readonly string[];
}

function condFields(condition: Cond, into: Set<string>) {
  if ("items" in condition) condition.items.forEach((item) => condFields(item, into));
  else into.add(condition.field);
}

function atomFields(atom: Atom, into: Set<string>) {
  switch (atom.type) {
    case "token":
    case "fkToken":
      into.add(atom.column);
      break;
    case "deny":
      if (atom.token.type === "token" || atom.token.type === "fkToken") into.add(atom.token.column);
      break;
    case "local":
      condFields(atom.condition, into);
      break;
    case "edge":
    case "parent":
      into.add(atom.column);
      break;
  }
}

function allTerms(plan: AccessPlan, model: string): Term[] {
  const access = plan.models[model];
  return access ? [...access.read, ...Object.values(access.fields).flat()] : [];
}

/** What the trigger of each model records: the plan's columns, foreign keys, load keys and what viewer-side kinds read. */
export function captureSpecs(schema: AnySchema, compiled: CompiledAccess, permissions: Permissions<any>): Map<string, CaptureSpec> {
  const plan = compiled.plan;
  const signature = new Map<string, Set<string>>(Object.keys(schema.meta).map((model) => [model, new Set(["id"])]));
  for (const model of Object.keys(plan.models)) {
    for (const term of allTerms(plan, model)) {
      for (const atom of term.atoms) {
        atomFields(atom, signature.get(model)!);
        // A child's condition on its parent reads the parent's columns.
        if (atom.type === "parent") condFields(atom.condition, signature.get(atom.model)!);
      }
    }
  }
  const whole = new Set<string>([permissions.viewerModel]);
  for (const group of Object.values(permissions.groups)) for (const model of Object.keys(group.affects ?? {})) whole.add(model);
  const out = new Map<string, CaptureSpec>();
  for (const meta of Object.values(schema.meta)) {
    const routing = new Set(signature.get(meta.name)!);
    for (const relation of Object.values(meta.forward)) routing.add(relation.fk);
    for (const field of meta.loadKeys) routing.add(field);
    for (const source of compiled.membershipSources) if (source.model === meta.name) for (const field of source.fields) routing.add(field);
    for (const kind of compiled.kinds.values()) {
      if (kind.anchor.t !== "composed" || kind.anchor.source !== meta.name) continue;
      routing.add(kind.anchor.fk);
      routing.add(kind.anchor.via);
    }
    const fields = whole.has(meta.name) || [...compiled.kinds.values()].some((kind) => (kind.anchor.t === "members" || kind.anchor.t === "composed") && kind.anchor.source === meta.name && kind.anchor.filter)
      ? meta.fieldNames
      : meta.fieldNames.filter((field) => routing.has(field));
    const terms = allTerms(plan, meta.name);
    out.set(meta.name, {
      model: meta.name,
      routing: fields,
      signature: meta.fieldNames.filter((field) => signature.get(meta.name)!.has(field)),
      tokens: terms.length > 0 && !terms.some((term) => term.atoms.some((atom) => atom.type === "edge")),
      synced: meta.fieldNames,
    });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Triggers
 * ---------------------------------------------------------------------------------------------- */

const EVENTS = ["insert", "update", "delete", "truncate"] as const;

/** The trigger arguments of a model's table (see `captureFunction`). */
export function triggerArguments(sql: ModelSql, spec: CaptureSpec, plan: AccessPlan, bulkRows: number): string[] {
  const column = (field: string) => sql.column(field, ALIAS);
  const routing = spec.routing
    .map((field) => sql.storedColumn(field))
    .filter((stored): stored is string => stored !== null)
    .map((stored) => `${literal(stored)}, ${ALIAS}.${quote(stored)}`);
  const synced = spec.synced
    .map((field) => sql.storedColumn(field))
    .filter((stored): stored is string => stored !== null)
    .map((stored) => `${ALIAS}.${quote(stored)}`);
  const tokens: string[] = [];
  if (spec.tokens) {
    for (const term of allTerms(plan, spec.model)) {
      for (const atom of term.atoms) {
        switch (atom.type) {
          case "token":
          case "fkToken":
            tokens.push(`${literal(`${atom.kind}|`)} || (${column(atom.column)})::text`);
            break;
          case "id":
            tokens.push(`${literal(`${atom.kind}|`)} || ${sql.id(ALIAS)}`);
            break;
          case "global":
            tokens.push(literal(`${atom.kind}|*`));
            break;
          case "claim":
            tokens.push(literal(`claim:${atom.name}|*`));
            break;
          case "public":
            tokens.push(literal("public|*"));
            break;
          case "authenticated":
            tokens.push(literal("authenticated|*"));
            break;
        }
      }
    }
  }
  return [
    spec.model,
    sql.id(ALIAS),
    `jsonb_build_object(${routing.join(", ")})`,
    spec.tokens ? `ARRAY[${[...new Set(tokens)].join(", ")}]::text[]` : "",
    String(bulkRows),
    sql.tenanted ? `${ALIAS}.tenant_id` : "'default'",
    `jsonb_build_array(${synced.join(", ")})`,
  ];
}

function literal(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

function triggerStatements(table: string, args: readonly string[]): string[] {
  const { name, fingerprint } = captureFor(table, args);
  const call = `${name}(${literal(fingerprint)})`;
  return [
    captureFunction(name, fingerprint, args),
    `CREATE TRIGGER clientdb_capture_insert AFTER INSERT ON ${table} REFERENCING NEW TABLE AS clientdb_new FOR EACH STATEMENT EXECUTE FUNCTION ${call}`,
    `CREATE TRIGGER clientdb_capture_update AFTER UPDATE ON ${table} REFERENCING OLD TABLE AS clientdb_old NEW TABLE AS clientdb_new FOR EACH STATEMENT EXECUTE FUNCTION ${call}`,
    `CREATE TRIGGER clientdb_capture_delete AFTER DELETE ON ${table} REFERENCING OLD TABLE AS clientdb_old FOR EACH STATEMENT EXECUTE FUNCTION ${call}`,
    `CREATE TRIGGER clientdb_capture_truncate AFTER TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION ${call}`,
  ];
}

/** Capture functions installed: `clientdb.capture_<hash>` → the fingerprint in their source. */
async function installedFunctions(q: Queryable): Promise<Map<string, string>> {
  const result = await q.query(`SELECT 'clientdb.' || p.proname AS name, p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'clientdb' AND p.proname LIKE 'capture\\_%'`);
  return new Map(result.rows.map((row) => [String(row.name), /-- clientdb capture (\S+)/.exec(String(row.prosrc))?.[1] ?? ""]));
}

interface InstalledTrigger {
  readonly table: string;
  readonly name: string;
  readonly args: string[];
}

async function installedTriggers(q: Queryable): Promise<InstalledTrigger[]> {
  const result = await q.query(
    `SELECT tgrelid::regclass::text AS table, tgname AS name, tgargs AS args FROM pg_trigger WHERE tgname LIKE 'clientdb\\_capture\\_%' AND NOT tgisinternal`,
  );
  return result.rows.map((row) => {
    const bytes = row.args as Buffer;
    const args = bytes.length ? bytes.toString("utf8").split("\u0000").slice(0, -1) : [];
    return { table: String(row.table), name: String(row.name), args };
  });
}

/** `"t"` and `t` name the same table in `regclass` output. */
function sameTable(installed: string, table: string): boolean {
  const unquote = (name: string) => name.replace(/"/g, "");
  return unquote(installed) === unquote(table);
}

export interface SetupInput {
  readonly schema: AnySchema;
  readonly tables: Tables;
  readonly compiled: CompiledAccess;
  readonly permissions: Permissions<any>;
  readonly bulkRows: number;
  readonly rowLevelSecurity?: boolean;
}

/** The statements that bring the database to this engine's storage and triggers: everything when `installed` is null. */
export async function setupStatements(input: SetupInput, q: Queryable | null): Promise<string[]> {
  const statements = [...storageDDL(), ...input.tables.modelDDL()];
  if (input.rowLevelSecurity && input.tables.kind === "native") statements.push(...rowLevelSecurityDDL(input.schema));
  if (q) statements.splice(0, statements.length, ...(await unsatisfied(statements, q)));
  const specs = captureSpecs(input.schema, input.compiled, input.permissions);
  const installed = q ? await installedTriggers(q) : [];
  const functions = q ? await installedFunctions(q) : new Map<string, string>();
  const wanted = new Map<string, string[]>();
  for (const model of Object.keys(input.schema.meta)) {
    const sql = input.tables.sql(model);
    wanted.set(sql.table, triggerArguments(sql, specs.get(model)!, input.compiled.plan, input.bulkRows));
  }
  for (const [table, args] of wanted) {
    const { name, fingerprint } = captureFor(table, args);
    const current = installed.filter((trigger) => sameTable(trigger.table, table));
    const matches = functions.get(name) === fingerprint && current.length === EVENTS.length && current.every((trigger) => trigger.args.length === 1 && trigger.args[0] === fingerprint);
    if (matches) continue;
    for (const event of EVENTS) statements.push(`DROP TRIGGER IF EXISTS clientdb_capture_${event} ON ${table}`);
    statements.push(...triggerStatements(table, args));
  }
  // Tables that no longer hold a model.
  for (const trigger of installed) {
    if ([...wanted.keys()].some((table) => sameTable(trigger.table, table))) continue;
    statements.push(`DROP TRIGGER IF EXISTS ${quote(trigger.name)} ON ${trigger.table}`);
  }
  const names = new Set([...wanted].map(([table, args]) => captureFor(table, args).name));
  for (const name of functions.keys()) if (!names.has(name)) statements.push(`DROP FUNCTION IF EXISTS ${name}() CASCADE`);
  return statements;
}

/**
 * The idempotent statements whose objects don't exist yet. Even `IF NOT EXISTS` DDL takes a lock on its table (an
 * index a share lock, `ALTER TABLE` an exclusive one) that waits behind writers, so statements already satisfied are
 * left out: setup with nothing to change locks no table.
 */
async function unsatisfied(statements: readonly string[], q: Queryable): Promise<string[]> {
  const relation = /^CREATE (?:UNIQUE )?(TABLE|INDEX) IF NOT EXISTS (\S+)(?: ON (\S+))?/;
  const column = /^ALTER TABLE (\S+) ADD COLUMN IF NOT EXISTS (\S+)/;
  const security = /^(?:ALTER TABLE (\S+) (?:ENABLE|FORCE) ROW LEVEL SECURITY|DROP POLICY IF EXISTS clientdb_tenant ON (\S+)|CREATE POLICY clientdb_tenant ON (\S+))/;
  const schemaOf = (table: string) => (table.includes(".") ? table.slice(0, table.indexOf(".")) : null);
  const exists = async (name: string) => (await q.query(`SELECT to_regclass($1) IS NOT NULL AS found`, [name])).rows[0].found === true;
  const secured = async (table: string) =>
    (await q.query(`SELECT c.relrowsecurity AND c.relforcerowsecurity AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'clientdb_tenant') AS found FROM pg_class c WHERE c.oid = to_regclass($1)`, [table])).rows[0]?.found === true;
  const out: string[] = [];
  for (const statement of statements) {
    if (statement === "CREATE SCHEMA IF NOT EXISTS clientdb") {
      if ((await q.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'clientdb'`)).rowCount) continue;
    } else if (relation.test(statement)) {
      const [, kind, name, table] = relation.exec(statement)!;
      const schema = kind === "INDEX" && table ? schemaOf(table) : null;
      if (await exists(schema && !name!.includes(".") ? `${schema}.${name}` : name!)) continue;
    } else if (column.test(statement)) {
      const [, table, name] = column.exec(statement)!;
      const found = await q.query(`SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = $2 AND NOT attisdropped`, [table, name!.replace(/"/g, "")]);
      if (found.rowCount) continue;
    } else if (security.test(statement)) {
      const [, altered, dropped, created] = security.exec(statement)!;
      if (await secured((altered ?? dropped ?? created)!)) continue;
    }
    out.push(statement);
  }
  return out;
}

/** Tables whose capture triggers the statements replace, in a fixed order. */
export function triggerTables(statements: readonly string[]): string[] {
  const tables = new Set<string>();
  for (const statement of statements) {
    const match = /^(?:DROP TRIGGER IF EXISTS \S+|CREATE TRIGGER \S+ AFTER \w+) ON (\S+)/.exec(statement);
    if (match) tables.add(match[1]!);
  }
  return [...tables].sort();
}

/** Problems `setup: "verify"` reports: what `setupStatements` would change, beyond the idempotent DDL. */
export async function setupProblems(input: SetupInput, q: Queryable): Promise<string[]> {
  const problems: string[] = [];
  const version = await q.query(`SELECT to_regclass('clientdb.version') AS t`);
  if (!version.rows[0].t) return ["schema clientdb is missing"];
  const stored = (await q.query(`SELECT storage FROM clientdb.version WHERE id = 1`)).rows[0]?.storage;
  if (Number(stored) !== STORAGE_VERSION) problems.push(`schema clientdb is at version ${stored ?? "none"}, not ${STORAGE_VERSION}`);
  const statements = await setupStatements(input, q);
  const triggers = statements.filter((statement) => statement.startsWith("CREATE TRIGGER") || statement.startsWith("DROP TRIGGER"));
  const tables = new Set(triggers.map((statement) => / ON (.+?)( REFERENCING| FOR EACH|$)/.exec(statement)?.[1] ?? statement));
  for (const table of tables) problems.push(`capture triggers of ${table} are missing or outdated`);
  return problems;
}

function rowLevelSecurityDDL(schema: AnySchema): string[] {
  const tables = [...Object.keys(schema.meta).map((model) => quote(`m_${model}`)), "clientdb.viewer_tokens"];
  const check = `current_setting('clientdb.tenant', true) IN (tenant_id, '*')`;
  return tables.flatMap((table) => [
    `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
    `DROP POLICY IF EXISTS clientdb_tenant ON ${table}`,
    `CREATE POLICY clientdb_tenant ON ${table} USING (${check}) WITH CHECK (${check})`,
  ]);
}
