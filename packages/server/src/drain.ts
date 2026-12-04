import { effectiveTokens, readers, rowTokens, type AccessRowSource, type Atom } from "@clientdb/core";
import type { AnySchema } from "@clientdb/schema";
import { randomBytes } from "node:crypto";
import type { PoolClient, QueryResult } from "pg";
import type { Permissions } from "./permissions/ir";
import type { RowObject } from "./permissions/interpret";
import { viewerTokens, type CompiledAccess } from "./permissions/plan";
import { PgAccess } from "./pg/access";
import type { CaptureSpec } from "./pg/setup";
import type { Tables } from "./pg/tables";

/* ------------------------------------------------------------------------------------------------
 * Log format
 * ---------------------------------------------------------------------------------------------- */

/**
 * One log action (`spec/sync-architecture.md` §5.3). A row action carries the routing values the row passed through
 * (`old`, every committed state merged into it in `olds`, `next`), the row as the drain read it (`content`, null when
 * gone), exactly who reads it then (`readers`, `fieldReaders` per restricted field: token alternatives), every token
 * naming it (`tokens`), its parents' effective tokens (`edgeKeys`) and the interest addresses it touches. Each
 * recipient's decision is taken from these alone, never from the database at send time.
 */
export type LogAction =
  | {
      readonly kind: "row";
      readonly model: string;
      readonly id: string;
      readonly old: RowObject | null;
      readonly olds: readonly RowObject[];
      readonly next: RowObject | null;
      readonly content: RowObject | null;
      readonly readers: readonly (readonly string[])[];
      readonly fieldReaders?: Readonly<Record<string, readonly (readonly string[])[]>>;
      readonly tokens: readonly string[];
      readonly edgeKeys: readonly string[];
      readonly addresses: readonly string[];
    }
  | { readonly kind: "tokens"; readonly viewer: string; readonly add: readonly string[]; readonly remove: readonly string[] }
  /** Rows of `models` changed in bulk; `tokens` name who may hold them (null: everyone). `lazyOnly`: see `drain`. */
  | { readonly kind: "invalidate"; readonly models: readonly string[]; readonly tokens: readonly string[] | null; readonly lazyOnly?: boolean }
  | { readonly kind: "plan"; readonly hash: string }
  /** A client transaction's writes are all at or before this position. */
  | { readonly kind: "confirm"; readonly clientId: string; readonly transactionId: string };

/** A log position: `tenantId` `"*"` reaches every tenant. */
export interface LogEntry {
  readonly position: number;
  readonly nonce: string;
  readonly tenantId: string;
  readonly action: LogAction;
}

/** Sync ids are log positions with their nonce (`"42-k3J9xq0a"`), or `"0"` before the first entry. */
export function formatPosition(position: number, nonce: string): string {
  return position === 0 ? "0" : `${position}-${nonce}`;
}

/** The position and nonce of a sync id, or null when the server never issued it. */
export function parsePosition(position: unknown): { position: number; nonce: string } | null {
  if (position === "0") return { position: 0, nonce: "" };
  if (typeof position !== "string") return null;
  const match = /^([1-9][0-9]*)-([A-Za-z0-9_-]*)$/.exec(position);
  return match ? { position: Number(match[1]), nonce: match[2]! } : null;
}

/* ------------------------------------------------------------------------------------------------
 * Drain
 * ---------------------------------------------------------------------------------------------- */

export interface DrainContext {
  readonly schema: AnySchema;
  readonly tables: Tables;
  readonly compiled: CompiledAccess;
  readonly permissions: Permissions<any>;
  readonly specs: ReadonlyMap<string, CaptureSpec>;
  /** Models reachable from each model through foreign keys (children, grandchildren), synced ones only. */
  readonly descendants: ReadonlyMap<string, readonly string[]>;
  /** Models whose changes recompute every viewer of the tenant when they change in bulk. */
  readonly viewerModels: ReadonlySet<string>;
}

interface QueueEntry {
  readonly xid: string;
  readonly tenantId: string;
  readonly model: string | null;
  readonly id: string;
  readonly old: RowObject | null;
  readonly next: RowObject | null;
  readonly bulk: { readonly tokens: readonly string[] | null } | null;
  readonly clientId: string | null;
  readonly transactionId: string | null;
}

interface Change {
  readonly tenantId: string;
  readonly model: string;
  readonly id: string;
  readonly old: RowObject | null;
  readonly oldExtra: RowObject[];
  next: RowObject | null;
  xid: string;
}

/** Every row and parent a drain read, per tenant, as the source of `readers` and `effectiveTokens`. */
class DrainSource implements AccessRowSource {
  constructor(
    private readonly access: PgAccess,
    private readonly before?: ReadonlyMap<string, RowObject>,
  ) {}
  rows(): Iterable<RowObject> {
    return [];
  }
  get(model: string, id: string) {
    const current = this.access.cached(model, id) ?? undefined;
    const old = this.before?.get(`${model}\u0000${id}`);
    return old ? { ...current, ...old } : current;
  }
}

/** Columns of a model the plan follows to a parent (edges and parent conditions). */
function edgeColumns(context: DrainContext, model: string): { column: string; model: string }[] {
  const access = context.compiled.plan.models[model];
  if (!access) return [];
  const out = new Map<string, { column: string; model: string }>();
  for (const term of [...access.read, ...Object.values(access.fields).flat()]) {
    for (const atom of term.atoms as readonly Atom[]) if (atom.type === "edge" || atom.type === "parent") out.set(atom.column, { column: atom.column, model: atom.model });
  }
  return [...out.values()];
}

/**
 * Reads, into the access cache, the parents `readers` and `effectiveTokens` walk from these rows: every foreign-key
 * parent of the rows themselves (edge keys), then the ancestors through edges, transitively.
 */
async function prefetchAncestors(context: DrainContext, access: PgAccess, rows: readonly { model: string; row: RowObject }[]) {
  let level = rows.map((entry) => ({ ...entry, all: true }));
  const seen = new Set<string>();
  while (level.length) {
    const wanted = new Map<string, Set<string>>();
    for (const { model, row, all } of level) {
      const columns = all
        ? Object.values(context.schema.meta[model]!.forward).map((relation) => ({ column: relation.fk, model: relation.target }))
        : edgeColumns(context, model);
      for (const { column, model: target } of columns) {
        const value = row[column];
        if (value == null || !context.compiled.plan.models[target]) continue;
        const key = `${target}:${String(value)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        let ids = wanted.get(target);
        if (!ids) wanted.set(target, (ids = new Set()));
        ids.add(String(value));
      }
    }
    const next: { model: string; row: RowObject; all: boolean }[] = [];
    for (const [model, ids] of wanted) for (const row of await access.prefetch(model, [...ids])) next.push({ model, row, all: false });
    level = next;
  }
}

/**
 * The routing parents of these changes had before committed changes not logged yet: this batch's (from `queue`) and
 * those still queued, as each row's oldest old routing (a deleted row too), keyed `model\0id`. Edge keys read parents
 * as of this state too, so a child's action reaches whoever read it through its parent before a change of the parent
 * logged after it (`World.asBefore` of the simulator).
 */
async function statesBefore(
  context: DrainContext,
  client: PoolClient,
  tenantId: string,
  list: readonly Change[],
  queue: readonly QueueEntry[],
  queuedAfter: readonly { tenant_id: string; model: string; row_id: string; old: Record<string, unknown> }[],
  more: boolean,
) {
  const wanted = new Set<string>();
  for (const change of list) {
    const meta = context.schema.meta[change.model];
    if (!meta || !context.compiled.plan.models[change.model]) continue;
    for (const routing of [change.old, ...change.oldExtra, change.next]) {
      if (!routing) continue;
      for (const relation of Object.values(meta.forward)) {
        const value = routing[relation.fk];
        if (value != null && context.compiled.plan.models[relation.target]) wanted.add(`${relation.target}\u0000${String(value)}`);
      }
    }
  }
  const out = new Map<string, RowObject>();
  if (!wanted.size) return out;
  for (const entry of queue) {
    if (entry.tenantId !== tenantId || entry.model === null || entry.bulk || !entry.old) continue;
    const k = `${entry.model}\u0000${entry.id}`;
    if (wanted.has(k) && !out.has(k)) out.set(k, entry.old);
  }
  for (const row of queuedAfter) {
    const k = `${row.model}\u0000${row.row_id}`;
    if (row.tenant_id !== tenantId || !wanted.has(k) || out.has(k)) continue;
    const sql = context.tables.sql(row.model);
    if (sql) out.set(k, sql.fromJson(row.old));
  }
  if (!more) return out;
  const rest = [...wanted].filter((k) => !out.has(k)).map((k) => k.split("\u0000"));
  if (!rest.length) return out;
  const queued = await client.query(
    `SELECT DISTINCT ON (model, row_id) model, row_id, old FROM clientdb.changes
      WHERE id > (SELECT drained FROM clientdb.head WHERE id = 1) AND tenant_id = $1 AND old IS NOT NULL AND (model, row_id) IN (SELECT * FROM unnest($2::text[], $3::text[]))
      ORDER BY model, row_id, id`,
    [tenantId, rest.map(([model]) => model), rest.map(([, id]) => id)],
  );
  for (const row of queued.rows) {
    const sql = context.tables.sql(row.model);
    if (sql) out.set(`${row.model}\u0000${row.row_id}`, sql.fromJson(row.old));
  }
  return out;
}

function signature(spec: CaptureSpec, routing: RowObject | null): string {
  if (!routing) return "\u2205";
  return spec.signature.map((field) => JSON.stringify(routing[field] ?? null)).join("\u0000");
}

/**
 * Tells other processes the log grew. Not in the drain's transaction: a transaction that notifies holds Postgres's
 * notification lock until its commit is flushed, so drains that notified serialized on each other's fsync. This one
 * writes nothing durable and commits without waiting for the flush.
 */
export async function notifyFollowers(client: Pick<PoolClient, "query">) {
  await client.query(`BEGIN; SET LOCAL synchronous_commit TO OFF; SELECT pg_notify('clientdb_log', ''); COMMIT`);
}

/**
 * Drains up to `batchSize` committed queue entries, in queue order, against one snapshot of the database, and appends
 * their log actions (`World.drain` of the simulator). Consecutive changes of a row merge when they come from one
 * transaction or leave its readers as they were (quiet); merged committed states stay recipients (`olds`). Drains are
 * serialized by the `clientdb.head` row lock: a drain whose snapshot predates another's commit fails to serialize and
 * is retried. Returns how many entries it took and the entries it appended.
 */
export async function drain(context: DrainContext, client: PoolClient, batchSize: number): Promise<{ taken: number; entries: LogEntry[] }> {
  // The head row lock and the batch taken off the queue in one statement, then the old routing of entries queued after
  // it (up to `batchSize` of them; `statesBefore` reads more when that is all of them), in one round trip.
  const limit = Math.max(1, Math.floor(batchSize));
  const [locked, queuedAfter] = (await client.query(
    `WITH h AS (SELECT head FROM clientdb.head WHERE id = 1 FOR UPDATE),
      taken AS (DELETE FROM clientdb.changes WHERE id IN (SELECT id FROM clientdb.changes ORDER BY id LIMIT ${limit}) RETURNING id, xid::text AS xid, tenant_id, model, row_id, old, new, bulk, client_id, client_transaction_id)
    SELECT h.head, taken.* FROM h LEFT JOIN taken ON TRUE ORDER BY taken.id;
    SELECT tenant_id, model, row_id, old FROM clientdb.changes WHERE id > (SELECT drained FROM clientdb.head WHERE id = 1) AND old IS NOT NULL AND bulk IS NULL ORDER BY id LIMIT ${limit}`,
  )) as unknown as [QueryResult, QueryResult];
  const head = Number(locked.rows[0].head);
  const taken = { rows: locked.rows.filter((row) => row.id !== null) };
  if (taken.rows.length === 0) return { taken: 0, entries: [] };

  const queue: QueueEntry[] = [];
  for (const row of taken.rows) {
    const model = row.model as string | null;
    if (model !== null && !Object.hasOwn(context.schema.meta, model)) continue;
    const sql = model === null ? null : context.tables.sql(model);
    queue.push({
      xid: row.xid,
      tenantId: row.tenant_id,
      model,
      id: row.row_id ?? "",
      old: row.old && sql ? sql.fromJson(row.old) : null,
      next: row.new && sql ? sql.fromJson(row.new) : null,
      bulk: row.bulk ?? null,
      clientId: row.client_id,
      transactionId: row.client_transaction_id,
    });
  }

  const changes: (Change | QueueEntry)[] = [];
  const open = new Map<string, Change>();
  for (const entry of queue) {
    if (entry.model === null || entry.bulk) {
      changes.push(entry);
      continue;
    }
    const spec = context.specs.get(entry.model)!;
    const key = `${entry.tenantId}\u0000${entry.model}\u0000${entry.id}`;
    const previous = open.get(key);
    const sameTransaction = previous !== undefined && previous.xid === entry.xid;
    const quiet = previous !== undefined && signature(spec, entry.old) === signature(spec, entry.next) && signature(spec, previous.next) === signature(spec, entry.next);
    if (previous && (sameTransaction || quiet)) {
      // States inside one transaction were never committed: only states other transactions saw widen recipients.
      if (!sameTransaction && entry.old) previous.oldExtra.push(entry.old);
      previous.next = entry.next;
      previous.xid = entry.xid;
      continue;
    }
    const change: Change = { tenantId: entry.tenantId, model: entry.model, id: entry.id, old: entry.old, oldExtra: [], next: entry.next, xid: entry.xid };
    open.set(key, change);
    changes.push(change);
  }

  // Current rows and the parents their readers and edge keys walk, per tenant.
  const accesses = new Map<string, PgAccess>();
  const accessFor = (tenantId: string) => {
    let access = accesses.get(tenantId);
    if (!access) accesses.set(tenantId, (access = new PgAccess(client, context.schema, tenantId, false, context.tables)));
    return access;
  };
  const befores = new Map<string, Map<string, RowObject>>();
  const byTenant = new Map<string, Change[]>();
  for (const change of changes) {
    if (!("oldExtra" in change)) continue;
    const list = byTenant.get(change.tenantId) ?? [];
    list.push(change);
    byTenant.set(change.tenantId, list);
  }
  for (const [tenantId, list] of byTenant) {
    const access = accessFor(tenantId);
    const byModel = new Map<string, string[]>();
    for (const change of list) {
      const ids = byModel.get(change.model);
      if (ids) ids.push(change.id);
      else byModel.set(change.model, [change.id]);
    }
    for (const [model, ids] of byModel) await access.prefetch(model, ids);
    const walked: { model: string; row: RowObject }[] = [];
    for (const change of list) {
      if (!context.compiled.plan.models[change.model]) continue;
      const current = access.cached(change.model, change.id);
      if (current) walked.push({ model: change.model, row: current });
      for (const routing of [change.old, ...change.oldExtra, change.next]) if (routing) walked.push({ model: change.model, row: routing });
    }
    const before = await statesBefore(context, client, tenantId, list, queue, queuedAfter.rows, queuedAfter.rows.length === limit);
    if (before.size) befores.set(tenantId, before);
    for (const [k, row] of before) walked.push({ model: k.slice(0, k.indexOf("\u0000")), row });
    await prefetchAncestors(context, access, walked);
  }

  const plan = context.compiled.plan;
  const out: { tenantId: string; action: LogAction }[] = [];
  const recompute = new Map<string, Set<string>>();
  const recomputeAll = new Set<string>();
  const addViewer = (tenantId: string, viewer: unknown) => {
    if (viewer === null || viewer === undefined) return;
    let set = recompute.get(tenantId);
    if (!set) recompute.set(tenantId, (set = new Set()));
    set.add(String(viewer));
  };
  const composedHolders: { tenantId: string; tokens: string[] }[] = [];

  for (const change of changes) {
    if (!("oldExtra" in change)) {
      if (change.model === null) {
        if (change.clientId && change.transactionId) out.push({ tenantId: change.tenantId, action: { kind: "confirm", clientId: change.clientId, transactionId: change.transactionId } });
        continue;
      }
      const models = [change.model, ...(context.descendants.get(change.model) ?? [])].filter((model) => plan.models[model]);
      if (models.length) out.push({ tenantId: change.tenantId, action: { kind: "invalidate", models, tokens: change.bulk!.tokens } });
      if (context.viewerModels.has(change.model)) recomputeAll.add(change.tenantId);
      continue;
    }
    const spec = context.specs.get(change.model)!;
    const access = accessFor(change.tenantId);
    const source = new DrainSource(access);
    const sourceBefore = befores.has(change.tenantId) ? new DrainSource(access, befores.get(change.tenantId)) : null;
    const olds = [change.old, ...change.oldExtra].filter((routing): routing is RowObject => routing !== null);
    affectedViewers(context, change, olds, addViewer, (tenantId) => recomputeAll.add(tenantId), composedHolders);
    if (!plan.models[change.model]) continue;
    const meta = context.schema.meta[change.model]!;
    const current = access.cached(change.model, change.id) ?? null;
    // The row as of this action: latest content, this action's routing values (a client must see every routing state
    // a row passed through, or it misses a parent leaving and coming back).
    const content = current && change.next ? { ...current, ...change.next } : current;
    const tokens = new Set<string>([...olds.flatMap((old) => rowTokens(plan, change.model, old)), ...rowTokens(plan, change.model, change.next)]);
    const edgeKeys = new Set<string>();
    const addresses = new Set<string>([`${change.model}:${change.id}`, `${change.model}:*`]);
    for (const routing of [...olds, change.next]) {
      if (!routing) continue;
      for (const field of meta.loadKeys) {
        const value = routing[field];
        if (value == null || field === "id") continue;
        addresses.add(`${change.model}.${field}=${String(value)}`);
      }
      for (const relation of Object.values(meta.forward)) {
        const value = routing[relation.fk];
        if (value == null) continue;
        addresses.add(`${relation.target}:${String(value)}`);
        if (!plan.models[relation.target]) continue;
        for (const from of sourceBefore ? [source, sourceBefore] : [source]) {
          const parent = from.get(relation.target, String(value));
          if (parent) for (const named of effectiveTokens(plan, from, relation.target, parent)) edgeKeys.add(named);
        }
      }
    }
    const modelAccess = plan.models[change.model]!;
    const rowReaders = content ? readers(plan, modelAccess.read, source, content) : [];
    const restricted = Object.entries(modelAccess.fields);
    const fieldReaders = content && restricted.length ? Object.fromEntries(restricted.map(([field, terms]) => [field, readers(plan, terms, source, content)])) : undefined;
    out.push({
      tenantId: change.tenantId,
      action: {
        kind: "row",
        model: change.model,
        id: change.id,
        old: change.old,
        olds,
        next: change.next,
        content,
        readers: rowReaders,
        ...(fieldReaders ? { fieldReaders } : {}),
        tokens: [...tokens],
        edgeKeys: [...edgeKeys],
        addresses: [...addresses],
      },
    });
    // An access change of a row with edge children: lazy clients revalidate covered keys of the models below it,
    // whose rows may have become readable or unreadable through this row without changing themselves.
    const below = (context.descendants.get(change.model) ?? []).filter((model) => plan.models[model]);
    // Not for a row that had no committed state (no children could point at it) or is gone (its children change through
    // their own actions).
    if (below.length && olds.length && change.next !== null && signature(spec, change.old) !== signature(spec, change.next)) {
      out.push({ tenantId: change.tenantId, action: { kind: "invalidate", models: below, tokens: [...tokens, ...edgeKeys], lazyOnly: true } });
    }
  }

  // Viewer tokens, recomputed from this snapshot and logged as deltas in viewer order (a single drain runs at a time).
  for (const { tenantId, tokens } of composedHolders) {
    const holders = await client.query(`SELECT viewer_id FROM clientdb.viewer_tokens WHERE tenant_id = $1 AND tokens && $2::text[]`, [tenantId, tokens]);
    for (const row of holders.rows) addViewer(tenantId, row.viewer_id);
  }
  if (recomputeAll.size) {
    const all = recomputeAll.has("*");
    const stored = await client.query(`SELECT tenant_id, viewer_id FROM clientdb.viewer_tokens${all ? "" : " WHERE tenant_id = ANY($1::text[])"}`, all ? [] : [[...recomputeAll]]);
    for (const row of stored.rows) addViewer(row.tenant_id, row.viewer_id);
  }
  for (const tenantId of [...recompute.keys()].sort()) {
    if (tenantId === "*") continue;
    const access = new PgAccess(client, context.schema, tenantId, false, context.tables);
    const deltas = await recomputeViewers(context, client, access, tenantId, [...recompute.get(tenantId)!].sort());
    for (const [viewer, delta] of deltas) out.push({ tenantId, action: { kind: "tokens", viewer, add: delta.add, remove: delta.remove } });
  }

  const nonce = randomBytes(6).toString("base64url");
  const entries = out.map((entry, index) => ({ position: head + index + 1, nonce, tenantId: entry.tenantId, action: entry.action }));
  // The entries and the head (also without entries: a concurrent drain's snapshot must not see the taken changes as
  // still queued; `drained` bounds the capture trigger's emptiness check to entries no drain deleted yet), in one
  // statement. Followers are notified after the commit (`notifyFollowers`).
  await client.query(
    `WITH logged AS (INSERT INTO clientdb.log (position, nonce, tenant_id, action) SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::jsonb[]) RETURNING 1)
    UPDATE clientdb.head SET head = head + $5, drained = GREATEST(drained, $6) WHERE id = 1`,
    [
      entries.map((entry) => entry.position),
      entries.map((entry) => entry.nonce),
      entries.map((entry) => entry.tenantId),
      entries.map((entry) => JSON.stringify(entry.action)),
      entries.length,
      Math.max(...taken.rows.map((row) => Number(row.id))),
    ],
  );
  return { taken: taken.rows.length, entries };
}

/** Viewers whose tokens a change may change: explicit groups' `affects`, membership rows, the viewer's own row, composed kinds. */
function affectedViewers(
  context: DrainContext,
  change: Change,
  olds: readonly RowObject[],
  add: (tenantId: string, viewer: unknown) => void,
  addAll: (tenantId: string) => void,
  composedHolders: { tenantId: string; tokens: string[] }[],
) {
  const states = [...olds, change.next].filter((routing): routing is RowObject => routing !== null);
  for (const group of Object.values(context.permissions.groups)) {
    const affects = group.affects?.[change.model];
    if (!affects) continue;
    for (const row of states) {
      const result = affects(row);
      if (result === null) continue;
      if (result === "*") addAll(change.tenantId);
      else for (const id of typeof result === "string" ? [result] : result) add(change.tenantId, id);
    }
  }
  const changed = (fields: Iterable<string>) => {
    if (!change.old || !change.next) return true;
    for (const field of fields) if (states.some((state) => JSON.stringify(state[field] ?? null) !== JSON.stringify(change.next![field] ?? null))) return true;
    return false;
  };
  for (const source of context.compiled.membershipSources) {
    if (source.model !== change.model || !changed(source.fields)) continue;
    for (const row of states) add(change.tenantId, row[source.viewerField]);
  }
  if (change.model === context.permissions.viewerModel && changed(context.compiled.viewerFields)) add(change.tenantId, change.id);
  for (const kind of context.compiled.kinds.values()) {
    if (kind.anchor.t !== "composed" || kind.anchor.source !== change.model) continue;
    const anchor = kind.anchor;
    const tokens = new Set<string>();
    for (const row of states) {
      const via = anchor.via === "id" ? row.id : row[anchor.via];
      if (via != null) tokens.add(`${anchor.inner}|${String(via)}`);
    }
    if (tokens.size) composedHolders.push({ tenantId: change.tenantId, tokens: [...tokens] });
  }
}

/**
 * Recomputes viewers' tokens under their stored rows' locks (taken together, in viewer order) and stores them;
 * returns the deltas in viewer order, leaving out viewers whose tokens didn't change and those no session has been
 * served for (then there is nothing to tell, only the tokens to keep).
 */
export async function recomputeViewers(
  context: Pick<DrainContext, "compiled" | "permissions">,
  client: PoolClient,
  access: PgAccess,
  tenantId: string,
  viewers: readonly string[],
): Promise<[string, { add: string[]; remove: string[] }][]> {
  const locked = await client.query(`SELECT viewer_id, tokens FROM clientdb.viewer_tokens WHERE tenant_id = $1 AND viewer_id = ANY($2::text[]) ORDER BY viewer_id FOR UPDATE`, [tenantId, viewers]);
  const storedBy = new Map<string, string[]>(locked.rows.map((row) => [String(row.viewer_id), row.tokens as string[]]));
  const deltas: [string, { add: string[]; remove: string[] }][] = [];
  const writes: { viewer: string; tokens: string[] }[] = [];
  for (const viewer of viewers) {
    const fresh = await viewerTokens(context.compiled, context.permissions, access, { id: viewer });
    const held = storedBy.get(viewer);
    if (!held) {
      writes.push({ viewer, tokens: fresh });
      continue;
    }
    const stored = new Set(held);
    const next = new Set(fresh);
    const add = fresh.filter((token) => !stored.has(token));
    const remove = held.filter((token) => !next.has(token)).sort();
    if (!add.length && !remove.length) continue;
    writes.push({ viewer, tokens: fresh });
    deltas.push([viewer, { add, remove }]);
  }
  if (writes.length) {
    await client.query(
      `INSERT INTO clientdb.viewer_tokens (tenant_id, viewer_id, tokens) SELECT $1, w.viewer, ARRAY(SELECT jsonb_array_elements_text(w.tokens)) FROM jsonb_to_recordset($2::jsonb) AS w(viewer text, tokens jsonb) ON CONFLICT (tenant_id, viewer_id) DO UPDATE SET tokens = EXCLUDED.tokens`,
      [tenantId, JSON.stringify(writes)],
    );
  }
  return deltas;
}
