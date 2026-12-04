import type { LoadKey, LoadResult, QueryCursor, SyncAction, WireRow } from "@clientdb/core";
import type { AnySchema, ForwardRelationMeta } from "@clientdb/schema";
import type { RowObject } from "./permissions/interpret";
import type { PredicateCompiler, PredicateContext } from "./permissions/sql";
import { compileQuery, type TableQuery } from "./pg/query";
import type { Queryable, Tables } from "./pg/tables";

/** A row as one viewer reads it: its values with the restricted fields it can't read set to null, and their names. */
export interface ReadRow {
  readonly model: string;
  readonly row: RowObject;
  readonly hidden: readonly string[];
}

/** The child side of an `eager: true` relation: rows of `model` whose `relation.fk` holds a parent id. */
export interface EagerChild {
  readonly model: string;
  readonly relation: ForwardRelationMeta;
}

export interface ReaderOptions {
  readonly schema: AnySchema;
  readonly tables: Tables;
  readonly predicates: PredicateCompiler;
  /** `eager: true` relations by parent model. */
  readonly eagerChildren: (model: string) => readonly EagerChild[];
  readonly client: Queryable;
  readonly tenantId: string;
  readonly viewerId: string | null;
  readonly tokens: ReadonlySet<string>;
  /** The head inside the reader's snapshot: every row it returns carries it as its stamp. */
  readonly stamp: number;
  readonly planHash: string;
  /** At most this many rows come from cascades (roots and required parents don't count). */
  readonly cascadeLimit: number;
  /** Models whose visible rows are all delivered already (a bootstrap's whole models): cascades skip them. */
  readonly delivered?: ReadonlySet<string>;
}

/** The wire values of a row in schema field order (hidden fields already null). */
export function wireValues(schema: AnySchema, model: string, row: RowObject): unknown[] {
  return schema.meta[model]!.fieldNames.map((field) => row[field] ?? null);
}

/** A bootstrap row: `[...values, stamp]`, then the hidden restricted fields' names when there are any. */
export function wireRow(schema: AnySchema, read: ReadRow, stamp: number): WireRow {
  const row: unknown[] = [...wireValues(schema, read.model, read.row), stamp];
  if (read.hidden.length) row.push(read.hidden);
  return row;
}

export function upsertOf(schema: AnySchema, read: ReadRow, stamp: number): Extract<SyncAction, { type: "upsert" }> {
  return { type: "upsert", model: read.model, id: String(read.row.id), stamp, row: wireValues(schema, read.model, read.row), ...(read.hidden.length ? { hidden: read.hidden } : {}) };
}

/**
 * Reads rows for one response under the viewer's tokens, inside the caller's read-only snapshot: rows by load key,
 * id, query or whole model, the eager-relation cascade under them, and every readable row a delivered row points at
 * through a foreign key, transitively (required parents: a client evaluates edges over them). The cascade goes down
 * `eager: true` relations only, stops at a model already on its path and after `cascadeLimit` rows; load keys it
 * didn't deliver completely are left out of `covered`.
 */
export class Reader {
  readonly rows: ReadRow[] = [];
  readonly covered: LoadKey[] = [];
  /** True once the cascade stopped at its row limit. */
  truncated = false;
  private readonly sent = new Set<string>();
  private remaining: number;

  constructor(readonly options: ReaderOptions) {
    this.remaining = options.cascadeLimit;
  }

  private context(params: unknown[]): PredicateContext {
    return { params, tokens: this.options.tokens, viewerId: this.options.viewerId, tenantId: this.options.tenantId };
  }

  /** Readable rows of `model` where `where(alias, params)` holds, in `order`, at most `limit`. */
  async select(model: string, where: ((alias: string, params: unknown[]) => string) | null, options: { orderBy?: string; limit?: number; scope?: string; held?: ReadonlySet<string> | null } = {}): Promise<ReadRow[]> {
    const { predicates, tables, schema } = this.options;
    if (!predicates.syncs(model)) return [];
    const sql = tables.sql(model);
    const params: unknown[] = [];
    const context = this.context(params);
    const meta = schema.meta[model]!;
    const readable = meta.restrictedFields.map((field, index) => `(${predicates.fieldReadable(model, field, "t", context)}) AS "__readable_${index}"`);
    const conditions = [
      predicates.tenant(sql, "t", context),
      options.scope ? predicates.tokenScope(model, "t", options.scope, context, options.held ?? null) : predicates.readable(model, "t", context),
      ...(where ? [where("t", params)] : []),
    ];
    const statement = `SELECT ${sql.selectList("t")}${readable.length ? `, ${readable.join(", ")}` : ""} FROM ${sql.table} t WHERE ${conditions.map((condition) => `(${condition})`).join(" AND ")}${options.orderBy ? ` ORDER BY ${options.orderBy}` : ""}${options.limit === undefined ? "" : ` LIMIT ${Math.max(0, Math.floor(options.limit))}`}`;
    const result = await this.options.client.query(statement, params);
    return result.rows.map((record) => {
      const row = sql.toRow(record);
      const hidden: string[] = [];
      meta.restrictedFields.forEach((field, index) => {
        if (record[`__readable_${index}`] === true) return;
        hidden.push(field);
        row[field] = null;
      });
      return { model, row, hidden };
    });
  }

  /** Readable rows of `model` whose `field` holds one of `values`. */
  selectWhere(model: string, field: string, values: readonly unknown[], options: { orderBy?: string; limit?: number } = {}): Promise<ReadRow[]> {
    if (values.length === 0) return Promise.resolve([]);
    const sql = this.options.tables.sql(model);
    if (field === "id") return this.select(model, (alias, params) => `${sql.id(alias)} = ANY($${params.push(values.map(String))}::text[])`, options);
    return this.select(model, (alias, params) => `${sql.column(field, alias)} = ANY($${params.push(values.map((value) => sql.value(field, value)))}::${sql.type(field)}[])`, options);
  }

  /** Adds a read row once; true when it is (or already was) delivered. */
  deliver(read: ReadRow): boolean {
    const key = `${read.model}:${String(read.row.id)}`;
    if (this.sent.has(key)) return true;
    this.sent.add(key);
    this.rows.push(read);
    return true;
  }

  has(model: string, id: string): boolean {
    return this.sent.has(`${model}:${id}`);
  }

  /** Takes back the rows delivered from `from` on (an item answered `same`): later items deliver them again. */
  forget(from: number) {
    for (const read of this.rows.splice(from)) this.sent.delete(`${read.model}:${String(read.row.id)}`);
  }

  /** Rows of each load the viewer may read (each a root), then their cascade. Invalid loads are skipped. */
  async load(loads: readonly LoadKey[]): Promise<void> {
    const roots = new Map<string, string[]>();
    for (const load of loads) {
      if (!this.options.predicates.syncs(load.model)) continue;
      const meta = this.options.schema.meta[load.model]!;
      if (load.field !== null && !meta.loadKeys.includes(load.field)) continue;
      const rows = load.field === null ? await this.select(load.model, null) : await this.selectWhere(load.model, load.field, [load.key]);
      this.covered.push({ model: load.model, field: load.field, key: load.field === null ? null : load.key });
      let ids = roots.get(load.model);
      if (!ids) roots.set(load.model, (ids = []));
      for (const read of rows) if (this.deliver(read)) ids.push(String(read.row.id));
    }
    await this.cascade([...roots].map(([model, ids]) => ({ model, ids })));
  }

  /** Rows by id; returns the requested ids it doesn't deliver (missing and unreadable alike). */
  async ids(model: string, ids: readonly string[]): Promise<string[]> {
    const rows = await this.selectWhere(model, "id", ids);
    for (const read of rows) this.deliver(read);
    const found = new Set(rows.map((read) => String(read.row.id)));
    return ids.filter((id) => !found.has(id));
  }

  /**
   * One page of a server query (rules already checked): up to `limit` rows the viewer may read, in order, as roots
   * with their cascade. `cursor` is the position of the page's last row while more rows match, else null.
   */
  async query(model: string, query: TableQuery): Promise<{ ids: string[]; cursor: QueryCursor | null }> {
    const sql = this.options.tables.sql(model);
    let orderBy = "";
    const rows = await this.select(
      model,
      (alias, params) => {
        const compiled = compileQuery(sql.queryColumns(alias), { ...query, limit: query.limit + 1 }, params);
        orderBy = compiled.orderBy;
        return compiled.where.length ? compiled.where.join(" AND ") : "TRUE";
      },
      { get orderBy() { return orderBy; }, limit: query.limit + 1 },
    );
    const page = rows.slice(0, query.limit);
    const ids: string[] = [];
    for (const read of page) if (this.deliver(read)) ids.push(String(read.row.id));
    for (const id of ids) this.covered.push({ model, field: "id", key: id });
    const last = page[page.length - 1];
    const cursor = rows.length > query.limit && last ? { value: query.orderBy ? (last.row[query.orderBy[0]] ?? null) : String(last.row.id), id: String(last.row.id) } : null;
    await this.cascade([{ model, ids }]);
    return { ids, cursor };
  }

  /** Readable rows of `models` whose effective tokens include `token` (what gaining it grants). */
  /** What `token` grants among `models` beyond what `heldBefore` did (see `PredicateCompiler.tokenScope`). */
  async tokenScope(token: string, models: readonly string[], heldBefore: readonly string[] | null): Promise<void> {
    const held = heldBefore ? new Set(heldBefore) : null;
    for (const model of models) for (const read of await this.select(model, null, { scope: token, held })) this.deliver(read);
  }

  /** Readable rows of `models` below the row through foreign keys, transitively (the row itself included). */
  async subtree(model: string, id: string, models: readonly string[]): Promise<void> {
    await this.ids(model, [id]);
    let level = new Map<string, string[]>([[model, [id]]]);
    const seen = new Set([`${model}:${id}`]);
    while (level.size) {
      const next = new Map<string, string[]>();
      for (const child of models) {
        for (const relation of Object.values(this.options.schema.meta[child]?.forward ?? {})) {
          const parentIds = level.get(relation.target);
          if (!parentIds?.length) continue;
          for (const read of await this.selectWhere(child, relation.fk, parentIds)) {
            const key = `${child}:${String(read.row.id)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            this.deliver(read);
            const ids = next.get(child);
            if (ids) ids.push(String(read.row.id));
            else next.set(child, [String(read.row.id)]);
          }
        }
      }
      level = next;
    }
  }

  /** The eager-relation cascade under rows already delivered. */
  async cascade(roots: readonly { readonly model: string; readonly ids: readonly string[] }[]): Promise<void> {
    for (const root of roots) if (root.ids.length) await this.descend(root.model, root.ids, [root.model]);
  }

  private async descend(parent: string, parentIds: readonly string[], path: readonly string[]): Promise<void> {
    for (const child of this.options.eagerChildren(parent)) {
      if (path.includes(child.model) || this.options.delivered?.has(child.model)) continue;
      if (this.remaining <= 0) {
        this.truncated = true;
        return;
      }
      const fk = child.relation.fk;
      const sql = this.options.tables.sql(child.model);
      const fetched = await this.selectWhere(child.model, fk, parentIds, { orderBy: `${sql.column(fk, "t")}, ${sql.id("t")}`, limit: this.remaining + 1 });
      const overflow = fetched.length > this.remaining;
      const kept = overflow ? fetched.slice(0, this.remaining) : fetched;
      if (!overflow) {
        for (const id of parentIds) this.covered.push({ model: child.model, field: fk, key: id });
      } else {
        // Rows come ordered by `fk`: every parent before the one the limit cut through is complete.
        this.truncated = true;
        const cut = String(fetched[this.remaining]!.row[fk]);
        for (const id of new Set(kept.map((read) => String(read.row[fk])))) if (id !== cut) this.covered.push({ model: child.model, field: fk, key: id });
      }
      const ids: string[] = [];
      for (const read of kept) {
        const fresh = !this.has(child.model, String(read.row.id));
        this.deliver(read);
        if (fresh) this.remaining--;
        ids.push(String(read.row.id));
      }
      if (ids.length) await this.descend(child.model, ids, [...path, child.model]);
    }
  }

  /** Every readable row a delivered row points at through a foreign key, transitively (outside the cascade limit). */
  async parents(): Promise<void> {
    let from = 0;
    while (from < this.rows.length) {
      const wanted = new Map<string, Set<string>>();
      for (const read of this.rows.slice(from)) {
        for (const relation of Object.values(this.options.schema.meta[read.model]!.forward)) {
          const target = read.row[relation.fk];
          if (target === null || target === undefined || !this.options.predicates.syncs(relation.target)) continue;
          if (this.has(relation.target, String(target)) || this.options.delivered?.has(relation.target)) continue;
          let ids = wanted.get(relation.target);
          if (!ids) wanted.set(relation.target, (ids = new Set()));
          ids.add(String(target));
        }
      }
      from = this.rows.length;
      for (const [model, ids] of wanted) for (const read of await this.selectWhere(model, "id", [...ids])) this.deliver(read);
    }
  }

  /** Everything read so far, with its required parents, as one answer. */
  async result(): Promise<LoadResult> {
    await this.parents();
    return {
      actions: this.rows.map((read) => upsertOf(this.options.schema, read, this.options.stamp)),
      covered: this.covered,
      stamp: this.options.stamp,
      tokens: [...this.options.tokens].sort(),
      planHash: this.options.planHash,
    };
  }

  /** Delivered rows from `from` on, as upserts (a revalidation item's answer). */
  actionsFrom(from: number): SyncAction[] {
    return this.rows.slice(from).map((read) => upsertOf(this.options.schema, read, this.options.stamp));
  }
}
