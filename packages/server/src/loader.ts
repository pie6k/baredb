import type { LoadKey, LoadResult, QueryCursor, SyncAction } from "@clientdb/core";
import type { AnySchema, ForwardRelationMeta, ModelMeta } from "@clientdb/schema";
import { isVisible, visibleFields, visibleGroups } from "./permissions/routing";
import type { TableQuery } from "./pg/query";
import type { Queryable, StoredRecord, Tables } from "./pg/tables";

/**
 * A stored row as one viewer receives it (the row must be visible to them): values in schema field order, with
 * the restricted fields they don't read as null; their allow groups; and, for a model with restricted fields,
 * the fields they read with the groups through which they do.
 */
export function viewerRow(
  meta: ModelMeta,
  values: readonly unknown[],
  tags: readonly string[],
  visible: ReadonlySet<string>,
): { row: unknown[]; groups: string[]; fieldGroups: Record<string, string[]> | null } {
  const groups = visibleGroups(tags, visible);
  if (meta.restrictedFields.length === 0) return { row: [...values], groups, fieldGroups: null };
  const fieldGroups = visibleFields(tags, visible);
  const row = values.map((value, index) => {
    const name = meta.fieldNames[index]!;
    return meta.fields[name]!.restricted && !fieldGroups[name] ? null : value;
  });
  return { row, groups, fieldGroups };
}

/** A wire row (`[...fields, revision, groups]`, then `fieldGroups` for a model with restricted fields) for one viewer. */
export function viewerWireRow(meta: ModelMeta, values: readonly unknown[], revision: number, tags: readonly string[], visible: ReadonlySet<string>): unknown[] {
  const { row, groups, fieldGroups } = viewerRow(meta, values, tags, visible);
  row.push(revision, groups);
  if (fieldGroups) row.push(fieldGroups);
  return row;
}

/** A row a load delivers. */
export interface LoadedRow {
  readonly model: string;
  readonly record: StoredRecord;
}

/** Root rows of a cascade: rows of `model` already delivered to the client. */
export interface CascadeRoots {
  readonly model: string;
  readonly ids: readonly string[];
}

/** The child side of an `eager: true` relation: rows of `model` whose `relation.fk` holds a parent id. */
export interface EagerChild {
  readonly model: string;
  readonly relation: ForwardRelationMeta;
}

export interface RowLoaderOptions {
  readonly schema: AnySchema;
  readonly tables: Tables;
  /** Models the server serves (have an access route); others never load. */
  readonly served: (model: string) => boolean;
  /** `eager: true` relations by parent model. */
  readonly eagerChildren: (model: string) => readonly EagerChild[];
  readonly client: Queryable;
  readonly tenantId: string;
  /** The viewer's groups. */
  readonly groups: readonly string[];
  /** At most this many rows come from cascades (roots don't count). */
  readonly cascadeLimit: number;
  /** Models whose visible rows are all delivered already (the eager models of a bootstrap): cascades skip them. */
  readonly delivered?: ReadonlySet<string>;
}

/**
 * Loads rows for one response, under the viewer's read rules, inside the caller's (read-only) transaction:
 * rows by load key, then the eager-relation cascade under every delivered row. Every lazy load path uses
 * it: `/partial`, whole-model loads, bootstraps and server queries.
 *
 * The cascade goes down only: from a parent to its children through `eager: true` relations, and on from
 * those. The rows the children point at through their other relations come along as single rows, without a
 * cascade of their own. It stops at a model already on the path, and after `cascadeLimit` rows; load keys it
 * didn't deliver completely are left out of `covered`, so clients load them when they are read.
 */
export class RowLoader {
  readonly rows: LoadedRow[] = [];
  readonly covered: LoadKey[] = [];
  /** True once the cascade stopped at its row limit. */
  truncated = false;
  private readonly sent = new Set<string>();
  private readonly visible: ReadonlySet<string>;
  private remaining: number;
  /** model → ids of rows children point at, fetched after the cascade. */
  private readonly targets = new Map<string, Set<string>>();

  constructor(private readonly options: RowLoaderOptions) {
    this.visible = new Set(options.groups);
    this.remaining = options.cascadeLimit;
  }

  /** Rows of each load the viewer may read (each a root), then their cascade. Invalid loads are skipped. */
  async load(loads: readonly LoadKey[]): Promise<void> {
    const roots = new Map<string, string[]>();
    for (const load of loads) {
      const meta = this.options.schema.meta[load.model];
      if (!meta || meta.serverOnly || !this.options.served(load.model)) continue;
      if (load.field !== null && !meta.loadKeys.includes(load.field)) continue;
      const filter = load.field === null ? undefined : { field: load.field, values: [load.key] };
      const records = await this.options.tables.selectByGroups(this.options.client, this.options.tenantId, load.model, this.options.groups, filter);
      this.covered.push({ model: load.model, field: load.field, key: load.field === null ? null : load.key });
      let ids = roots.get(load.model);
      if (!ids) roots.set(load.model, (ids = []));
      for (const record of records) if (this.deliver(load.model, record)) ids.push(String(record.row.id));
    }
    await this.cascade([...roots].map(([model, ids]) => ({ model, ids })));
  }

  /** Everything loaded so far as the answer to `POST …/partial`. */
  result(): LoadResult {
    const actions: SyncAction[] = this.rows.map(({ model, record }) => {
      const { row, groups, fieldGroups } = viewerRow(this.options.schema.meta[model]!, this.wireFields(model, record), record.groups, this.visible);
      return { type: "upsert", model, id: String(record.row.id), revision: record.revision, row, groups, ...(fieldGroups ? { fieldGroups } : {}) };
    });
    return { actions, covered: this.covered };
  }

  /** A delivered row as a bootstrap wire row. */
  wireRow(row: LoadedRow): unknown[] {
    return viewerWireRow(this.options.schema.meta[row.model]!, this.wireFields(row.model, row.record), row.record.revision, row.record.groups, this.visible);
  }

  private wireFields(model: string, record: StoredRecord): unknown[] {
    return this.options.schema.meta[model]!.fieldNames.map((field) => record.row[field] ?? null);
  }

  /** Rows the caller delivers itself (e.g. a query's results): sent once, and roots of `cascade`. */
  addRoots(model: string, records: readonly StoredRecord[]): string[] {
    const ids: string[] = [];
    for (const record of records) if (this.deliver(model, record)) ids.push(String(record.row.id));
    return ids;
  }

  /**
   * One page of a server query (rules already checked): up to `limit` rows the viewer may read, in order, as
   * roots with their cascade. `cursor` is the position of the page's last row while more rows match, else null.
   */
  async query(model: string, query: TableQuery): Promise<{ ids: string[]; cursor: QueryCursor | null }> {
    const records = await this.options.tables.query(this.options.client, this.options.tenantId, model, this.options.groups, { ...query, limit: query.limit + 1 });
    const page = records.slice(0, query.limit);
    const ids = this.addRoots(model, page);
    for (const id of ids) this.covered.push({ model, field: "id", key: id });
    const last = page[page.length - 1];
    const cursor = records.length > query.limit && last ? { value: query.orderBy ? (last.row[query.orderBy[0]] ?? null) : String(last.row.id), id: String(last.row.id) } : null;
    await this.cascade([{ model, ids }]);
    return { ids, cursor };
  }

  /** The cascade under rows already delivered, then the single rows its children point at. */
  async cascade(roots: readonly CascadeRoots[]): Promise<void> {
    for (const root of roots) if (root.ids.length) await this.descend(root.model, root.ids, [root.model]);
    await this.fetchTargets();
  }

  /** Adds a visible row once; true when it is (or already was) delivered. */
  private deliver(model: string, record: StoredRecord): boolean {
    if (!isVisible(record.groups, this.visible)) return false;
    const key = `${model}:${String(record.row.id)}`;
    if (this.sent.has(key)) return true;
    this.sent.add(key);
    this.rows.push({ model, record });
    return true;
  }

  private async descend(parent: string, parentIds: readonly string[], path: readonly string[]): Promise<void> {
    for (const child of this.options.eagerChildren(parent)) {
      if (path.includes(child.model) || this.options.delivered?.has(child.model)) continue;
      if (this.remaining <= 0) {
        this.truncated = true;
        return;
      }
      const fk = child.relation.fk;
      const fetched = await this.options.tables.selectByGroups(this.options.client, this.options.tenantId, child.model, this.options.groups, { field: fk, values: parentIds }, this.remaining + 1);
      const overflow = fetched.length > this.remaining;
      const kept = overflow ? fetched.slice(0, this.remaining) : fetched;
      if (!overflow) {
        for (const id of parentIds) this.covered.push({ model: child.model, field: fk, key: id });
      } else {
        // Rows come ordered by `fk`: every parent before the one the limit cut through is complete.
        this.truncated = true;
        const cut = String(fetched[this.remaining]!.row[fk]);
        for (const id of new Set(kept.map((record) => String(record.row[fk])))) if (id !== cut) this.covered.push({ model: child.model, field: fk, key: id });
      }
      const ids: string[] = [];
      const meta = this.options.schema.meta[child.model]!;
      for (const record of kept) {
        const key = `${child.model}:${String(record.row.id)}`;
        const fresh = !this.sent.has(key);
        if (!this.deliver(child.model, record)) continue;
        if (fresh) this.remaining--;
        ids.push(String(record.row.id));
        for (const relation of Object.values(meta.forward)) {
          const target = record.row[relation.fk];
          if (relation === child.relation || target === null || target === undefined) continue;
          let set = this.targets.get(relation.target);
          if (!set) this.targets.set(relation.target, (set = new Set()));
          set.add(String(target));
        }
      }
      if (ids.length) await this.descend(child.model, ids, [...path, child.model]);
    }
  }

  private async fetchTargets(): Promise<void> {
    for (const [model, idSet] of this.targets) {
      if (this.options.delivered?.has(model) || !this.options.served(model) || this.options.schema.meta[model]!.serverOnly) continue;
      const ids = [...idSet].filter((id) => !this.sent.has(`${model}:${id}`));
      if (ids.length === 0) continue;
      if (this.remaining <= 0) {
        this.truncated = true;
        break;
      }
      const wanted = ids.slice(0, this.remaining);
      if (wanted.length < ids.length) this.truncated = true;
      const records = await this.options.tables.selectByGroups(this.options.client, this.options.tenantId, model, this.options.groups, { field: "id", values: wanted });
      for (const record of records) if (this.deliver(model, record)) this.remaining--;
      for (const id of wanted) this.covered.push({ model, field: "id", key: id });
    }
    this.targets.clear();
  }
}
