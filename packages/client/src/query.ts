import type { RowState, Table } from "@clientdb/core";
import type { ReactiveAtom, ReactiveComputed, Reactivity } from "./reactivity";
import type { Collection, CollectionStatus, Filter, SortKey } from "./types";

/** What live queries need from the client view. */
export interface QueryHost {
  readonly reactivity: Reactivity;
  entityFor(row: RowState): object;
  query(spec: QuerySpec): Query<object>;
  activate(query: Query<object>): void;
  deactivate(query: Query<object>): void;
  coverageStatus(model: string, field: string | null, key: unknown): CollectionStatus;
  loadCoverage(model: string, field: string | null, key: unknown): Promise<void>;
  requestCoverage(model: string, field: string | null, key: unknown): void;
}

export type RangeOp = "gt" | "gte" | "lt" | "lte";

/** A declarative query: plain data, interned by its key. */
export interface QuerySpec {
  readonly model: string;
  /** Source bucket: an equality on an indexed field (a relation's inverse, or the first indexed `where`). */
  readonly bucket: { readonly field: number; readonly key: unknown } | null;
  readonly eq: readonly (readonly [number, unknown])[];
  readonly in: readonly (readonly [number, readonly unknown[]])[];
  readonly range: readonly (readonly [number, RangeOp, unknown])[];
  readonly sort: readonly { readonly field: number; readonly desc: boolean }[];
  readonly limit: number | null;
  readonly archived: "exclude" | "include" | "only";
}

export function specKey(spec: QuerySpec): string {
  return JSON.stringify(spec);
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  return (a as number) < (b as number) ? -1 : 1;
}

function shallowEqual<T>(a: readonly T[], b: readonly T[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * A live query. While observed it keeps its sorted result up to date from row changes in O(log n)
 * per change and notifies only when its visible window (respecting `limit`) changes. Unobserved, it
 * computes on demand.
 */
export class Query<E> implements Collection<E> {
  private members: RowState[] = [];
  private readonly set = new Set<RowState>();
  private active = false;
  private windowCache: readonly RowState[] | null = null;
  private entities: { window: readonly RowState[]; list: readonly E[] } | null = null;
  readonly atom: ReactiveAtom;
  private readonly ins: readonly (readonly [number, ReadonlySet<unknown>])[];

  constructor(
    private readonly host: QueryHost,
    readonly table: Table,
    readonly spec: QuerySpec,
    readonly key: string,
  ) {
    this.ins = spec.in.map(([f, values]) => [f, new Set(values)] as const);
    this.atom = host.reactivity.atom(`query(${spec.model})`, {
      onObserved: () => this.activate(),
      onUnobserved: () => this.deactivate(),
    });
  }

  get isActive() {
    return this.active;
  }

  /* ------------------------------------------------------------------------------------------ */

  passes(row: RowState): boolean {
    if (!row.visible) return false;
    const data = row.data;
    const { spec } = this;
    if (spec.bucket && !Object.is(data[spec.bucket.field], spec.bucket.key)) return false;
    for (const [field, value] of spec.eq) if (!Object.is(data[field], value)) return false;
    for (const [field, values] of this.ins) if (!values.has(data[field])) return false;
    for (const [field, op, value] of spec.range) {
      const v = data[field];
      if (v === null || v === undefined) return false;
      const c = compareValues(v, value);
      if (op === "gt" ? c <= 0 : op === "gte" ? c < 0 : op === "lt" ? c >= 0 : c > 0) return false;
    }
    if (spec.archived === "exclude" ? row.archived : spec.archived === "only" ? !row.archived : false) return false;
    return true;
  }

  private compareData(a: readonly unknown[], aId: string, b: readonly unknown[], bId: string): number {
    for (const { field, desc } of this.spec.sort) {
      const c = compareValues(a[field], b[field]);
      if (c !== 0) return desc ? -c : c;
    }
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  }

  /** Insertion point of `data` (the row's sort key at some moment) in the sorted members. */
  private search(data: readonly unknown[], id: string): number {
    let lo = 0;
    let hi = this.members.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const m = this.members[mid]!;
      if (this.compareData(m.data, m.id, data, id) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private compute(): RowState[] {
    const { table, spec } = this;
    const source: Iterable<RowState> = spec.bucket ? table.bucket(spec.bucket.field, spec.bucket.key) : table.rows.values();
    const out: RowState[] = [];
    for (const row of source) if (this.passes(row)) out.push(row);
    // Without orderBy the order is unspecified: unobserved queries skip sorting (observed ones keep id order).
    if (spec.sort.length || this.active) out.sort((a, b) => this.compareData(a.data, a.id, b.data, b.id));
    return out;
  }

  private inWindow(index: number) {
    return this.spec.limit === null || index < this.spec.limit;
  }

  private changed() {
    this.windowCache = null;
    this.atom.changed();
  }

  /** Applies one row change (the row now holds its new state; `prevData` is what this query last saw). */
  onRow(row: RowState, prevData: readonly unknown[]) {
    const was = this.set.has(row);
    const now = this.passes(row);
    if (!was && !now) return;
    if (was && !now) {
      const index = this.locate(row, prevData);
      this.members.splice(index, 1);
      this.set.delete(row);
      if (this.inWindow(index)) this.changed();
      return;
    }
    if (!was && now) {
      const index = this.search(row.data, row.id);
      this.members.splice(index, 0, row);
      this.set.add(row);
      if (this.inWindow(index)) this.changed();
      return;
    }
    if (!this.spec.sort.some(({ field }) => !Object.is(prevData[field], row.data[field]))) return;
    const from = this.locate(row, prevData);
    this.members.splice(from, 1);
    const to = this.search(row.data, row.id);
    this.members.splice(to, 0, row);
    if (from !== to && (this.inWindow(from) || this.inWindow(to))) this.changed();
  }

  private locate(row: RowState, data: readonly unknown[]): number {
    let i = this.search(data, row.id);
    while (i < this.members.length && this.members[i] !== row) i++;
    return i < this.members.length ? i : this.members.indexOf(row);
  }

  /** Recomputes from scratch (bulk changes). */
  reset() {
    const next = this.compute();
    const before = this.window();
    this.members = next;
    this.set.clear();
    for (const row of next) this.set.add(row);
    this.windowCache = null;
    if (!shallowEqual(before, this.window())) this.atom.changed();
  }

  private activate() {
    if (this.active) return;
    this.active = true;
    this.members = this.compute();
    for (const row of this.members) this.set.add(row);
    this.windowCache = null;
    this.host.activate(this as Query<object>);
  }

  private deactivate() {
    if (!this.active) return;
    this.active = false;
    this.members = [];
    this.set.clear();
    this.windowCache = null;
    this.entities = null;
    this.host.deactivate(this as Query<object>);
  }

  private window(): readonly RowState[] {
    if (!this.windowCache) this.windowCache = this.spec.limit === null ? this.members.slice() : this.members.slice(0, this.spec.limit);
    return this.windowCache;
  }

  /** The current result (rows), tracked. */
  rows(): readonly RowState[] {
    this.atom.report();
    if (this.active) return this.window();
    const out = this.compute();
    if (this.spec.limit !== null && out.length > this.spec.limit) out.length = this.spec.limit;
    return out;
  }

  /* ------------------------------------------------------------------------------------------ */

  /** Reading a collection that isn't fully on the device fetches the rest (batched per tick, once). */
  private ensureLoaded() {
    const [field, key] = this.coverage();
    this.host.requestCoverage(this.spec.model, field, key);
  }

  get all(): readonly E[] {
    this.ensureLoaded();
    const rows = this.rows();
    if (this.active && this.entities?.window === rows) return this.entities.list;
    const list = rows.map((row) => this.host.entityFor(row) as E);
    if (this.active) this.entities = { window: rows, list };
    return list;
  }

  get first(): E | null {
    this.ensureLoaded();
    const rows = this.rows();
    return rows.length ? (this.host.entityFor(rows[0]!) as E) : null;
  }

  get last(): E | null {
    this.ensureLoaded();
    const rows = this.rows();
    return rows.length ? (this.host.entityFor(rows[rows.length - 1]!) as E) : null;
  }

  get count(): number {
    this.ensureLoaded();
    return this.rows().length;
  }

  get isEmpty(): boolean {
    this.ensureLoaded();
    return this.rows().length === 0;
  }

  private coverage(): [string | null, unknown] {
    const bucket = this.spec.bucket;
    return bucket ? [this.table.meta.fieldNames[bucket.field]!, bucket.key] : [null, undefined];
  }

  get status(): CollectionStatus {
    const [field, key] = this.coverage();
    return this.host.coverageStatus(this.spec.model, field, key);
  }

  get isLoading(): boolean {
    return this.status === "loading";
  }

  preload(): Promise<void> {
    const [field, key] = this.coverage();
    return this.host.loadCoverage(this.spec.model, field, key);
  }

  get(id: string): E | undefined {
    this.ensureLoaded();
    const row = this.rows().find((r) => r.id === id);
    return row ? (this.host.entityFor(row) as E) : undefined;
  }

  where(filter: Filter<E>): Collection<E> {
    if (typeof filter === "function") return new FilteredQuery<E>(this.host, this, [filter as (e: E) => boolean], null, null);
    const meta = this.table.meta;
    let { bucket } = this.spec;
    const eq = [...this.spec.eq];
    const ins = [...this.spec.in];
    const range = [...this.spec.range];
    for (const [name, value] of Object.entries(filter)) {
      const field = meta.fieldIndex[name];
      if (field === undefined) throw new Error(`Unknown field "${name}" on ${meta.name}`);
      if (Array.isArray(value)) ins.push([field, value]);
      else if (value !== null && typeof value === "object") {
        for (const op of ["gt", "gte", "lt", "lte"] as const) if (op in value) range.push([field, op, (value as Record<string, unknown>)[op]]);
      } else if (this.table.indexes.has(field) && (!bucket || (meta.loadKeys.includes(name) && !meta.loadKeys.includes(meta.fieldNames[bucket.field]!)))) {
        // A load key makes the better source: on a lazy model, the read then loads by it instead of loading the whole model.
        if (bucket) eq.push([bucket.field, bucket.key]);
        bucket = { field, key: value };
      } else eq.push([field, value]);
    }
    return this.host.query({ ...this.spec, bucket, eq, in: ins, range }) as unknown as Collection<E>;
  }

  orderBy(key: SortKey<E> | ((entity: E) => string | number | null), direction: "asc" | "desc" = "asc"): Collection<E> {
    if (typeof key === "function") return new FilteredQuery<E>(this.host, this, [], { fn: key, desc: direction === "desc" }, null);
    const field = this.table.meta.fieldIndex[key as string];
    if (field === undefined) throw new Error(`Unknown field "${String(key)}" on ${this.table.meta.name}`);
    return this.host.query({ ...this.spec, sort: [...this.spec.sort.filter((s) => s.field !== field), { field, desc: direction === "desc" }] }) as unknown as Collection<E>;
  }

  limit(count: number): Collection<E> {
    return this.host.query({ ...this.spec, limit: count }) as unknown as Collection<E>;
  }

  includeArchived(): Collection<E> {
    return this.host.query({ ...this.spec, archived: "include" }) as unknown as Collection<E>;
  }

  [Symbol.iterator](): Iterator<E> {
    return this.all[Symbol.iterator]();
  }
}

/**
 * Function predicates and sort keys: not incremental (re-run when the base query's result or any
 * field the function reads changes). Kept for convenience; prefer field filters for large models.
 */
class FilteredQuery<E> implements Collection<E> {
  private computed: ReactiveComputed<readonly E[]> | undefined;

  constructor(
    private readonly host: QueryHost,
    private readonly base: Query<E>,
    private readonly filters: readonly ((entity: E) => boolean)[],
    private readonly sort: { fn: (entity: E) => string | number | null; desc: boolean } | null,
    private readonly max: number | null,
  ) {}

  get all(): readonly E[] {
    this.computed ??= this.host.reactivity.computed(() => {
      let list = this.base.all.filter((e) => this.filters.every((f) => f(e)));
      if (this.sort) {
        const { fn, desc } = this.sort;
        const keyed = list.map((e) => [fn(e), e] as const);
        keyed.sort((a, b) => (desc ? -1 : 1) * compareValues(a[0], b[0]));
        list = keyed.map(([, e]) => e);
      }
      return this.max === null ? list : list.slice(0, this.max);
    }, shallowEqual);
    return this.computed.get();
  }

  get first(): E | null {
    return this.all[0] ?? null;
  }
  get last(): E | null {
    return this.all[this.all.length - 1] ?? null;
  }
  get count(): number {
    return this.all.length;
  }
  get isEmpty(): boolean {
    return this.all.length === 0;
  }
  get status(): CollectionStatus {
    return this.base.status;
  }
  get isLoading(): boolean {
    return this.base.isLoading;
  }
  preload(): Promise<void> {
    return this.base.preload();
  }
  get(id: string): E | undefined {
    return this.all.find((e) => (e as { id: string }).id === id);
  }
  where(filter: Filter<E>): Collection<E> {
    if (typeof filter === "function") return new FilteredQuery(this.host, this.base, [...this.filters, filter as (e: E) => boolean], this.sort, this.max);
    return new FilteredQuery(this.host, this.base.where(filter) as Query<E>, this.filters, this.sort, this.max);
  }
  orderBy(key: SortKey<E> | ((entity: E) => string | number | null), direction: "asc" | "desc" = "asc"): Collection<E> {
    const fn = typeof key === "function" ? key : (e: E) => (e as Record<string, unknown>)[key as string] as string | number | null;
    return new FilteredQuery(this.host, this.base, this.filters, { fn, desc: direction === "desc" }, this.max);
  }
  limit(count: number): Collection<E> {
    return new FilteredQuery(this.host, this.base, this.filters, this.sort, count);
  }
  includeArchived(): Collection<E> {
    return new FilteredQuery(this.host, this.base.includeArchived() as Query<E>, this.filters, this.sort, this.max);
  }
  [Symbol.iterator](): Iterator<E> {
    return this.all[Symbol.iterator]();
  }
}
