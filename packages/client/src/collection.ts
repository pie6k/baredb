import type { ReactiveAtom, ReactiveComputed } from "./reactivity";
import type { ModelStore, Rec } from "./store";
import type { Collection, CollectionStatus, Filter, SortKey } from "./types";

export interface CollectionHost {
  readonly reactivity: import("./reactivity").Reactivity;
  entityFor(rec: Rec): object;
  isEffectivelyArchived(rec: Rec, report: boolean): boolean;
  coverageStatus(store: ModelStore, field: number | null, key: unknown): CollectionStatus;
  loadCoverage(store: ModelStore, field: number | null, key: unknown): Promise<void>;
}

type FilterSpec =
  | { readonly kind: "eq"; readonly field: number; readonly value: unknown }
  | { readonly kind: "in"; readonly field: number; readonly values: ReadonlySet<unknown> }
  | { readonly kind: "fn"; readonly fn: (entity: never) => boolean };

type SortSpec =
  | { readonly kind: "field"; readonly field: number; readonly desc: boolean }
  | { readonly kind: "fn"; readonly fn: (entity: never) => string | number | null; readonly desc: boolean };

export interface CollectionSpec {
  readonly source: { readonly kind: "all" } | { readonly kind: "bucket"; readonly field: number; readonly key: unknown };
  readonly filters: readonly FilterSpec[];
  readonly sort: SortSpec | null;
  readonly limit: number | null;
  readonly archived: "exclude" | "include" | "only";
}

/**
 * Incrementally maintained result of an observed collection: sorted membership updated from row change
 * events in O(log n), notifying only when the visible window (respecting `limit`) changes.
 */
class IncrementalState {
  private members: Rec[] = [];
  private readonly set = new Set<Rec>();
  private unsubscribe: (() => void) | null = null;
  private windowCache: readonly Rec[] | null = null;

  constructor(
    private readonly store: ModelStore,
    private readonly spec: CollectionSpec,
    private readonly filters: readonly FilterSpec[],
    private readonly bucket: { field: number; key: unknown } | null,
    private readonly ownArchive: boolean,
    private readonly notify: () => void,
  ) {}

  get active() {
    return this.unsubscribe !== null;
  }

  private passes(rec: Rec): boolean {
    if (!rec.visible) return false;
    const data = rec.data;
    if (this.bucket && !Object.is(data[this.bucket.field], this.bucket.key)) return false;
    for (const filter of this.filters) {
      if (filter.kind === "eq") {
        if (!Object.is(data[filter.field], filter.value)) return false;
      } else if (filter.kind === "in" && !filter.values.has(data[filter.field])) return false;
    }
    if (this.ownArchive) {
      const archived = data[this.store.archivedAtIndex] != null;
      if (this.spec.archived === "exclude" ? archived : !archived) return false;
    }
    return true;
  }

  private compare = (a: Rec, b: Rec): number => {
    const sort = this.spec.sort as Extract<SortSpec, { kind: "field" }> | null;
    if (sort) {
      const c = compare(a.data[sort.field], b.data[sort.field]);
      if (c !== 0) return sort.desc ? -c : c;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };

  private search(rec: Rec): number {
    let lo = 0;
    let hi = this.members.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.compare(this.members[mid]!, rec) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private indexOf(rec: Rec, data: unknown[]): number {
    // Locate by the sort key the rec had when it was inserted.
    const current = rec.data;
    rec.data = data;
    let i = this.search(rec);
    rec.data = current;
    while (i < this.members.length && this.members[i] !== rec) i++;
    return i < this.members.length ? i : this.members.indexOf(rec);
  }

  private inWindow(index: number) {
    return this.spec.limit === null || index < this.spec.limit;
  }

  private changed() {
    this.windowCache = null;
    this.notify();
  }

  private rebuild = (silent = false) => {
    const source: Iterable<Rec> = this.bucket ? (this.store.ensureIndex(this.bucket.field).buckets.get(this.bucket.key) ?? []) : this.store.recs.values();
    const next: Rec[] = [];
    for (const rec of source) if (this.passes(rec)) next.push(rec);
    next.sort(this.compare);
    const same = next.length === this.members.length && next.every((r, i) => r === this.members[i]);
    this.members = next;
    this.set.clear();
    for (const rec of next) this.set.add(rec);
    if (!same && !silent) this.changed();
  };

  private onRow = (rec: Rec, old: unknown[]) => {
    const was = this.set.has(rec);
    const now = this.passes(rec);
    if (!was && !now) return;
    if (was && !now) {
      const index = this.indexOf(rec, old);
      this.members.splice(index, 1);
      this.set.delete(rec);
      if (this.inWindow(index)) this.changed();
      return;
    }
    if (!was && now) {
      const index = this.search(rec);
      this.members.splice(index, 0, rec);
      this.set.add(rec);
      if (this.inWindow(index)) this.changed();
      return;
    }
    const sort = this.spec.sort as Extract<SortSpec, { kind: "field" }> | null;
    if (!sort || Object.is(old[sort.field], rec.data[sort.field])) return;
    const from = this.indexOf(rec, old);
    this.members.splice(from, 1);
    const to = this.search(rec);
    this.members.splice(to, 0, rec);
    if (from !== to && (this.inWindow(from) || this.inWindow(to))) this.changed();
  };

  activate() {
    if (this.unsubscribe) return;
    const reset = () => this.rebuild();
    this.unsubscribe = this.bucket ? this.store.subscribeBucket(this.bucket.field, this.bucket.key, this.onRow, reset) : this.store.subscribeAll(this.onRow, reset);
    this.members = [];
    this.set.clear();
    // The activating observer already read the current result through the computed path.
    this.rebuild(true);
    this.windowCache = null;
  }

  deactivate() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.members = [];
    this.set.clear();
    this.windowCache = null;
  }

  window(): readonly Rec[] {
    if (!this.windowCache) this.windowCache = this.spec.limit === null ? this.members.slice() : this.members.slice(0, this.spec.limit);
    return this.windowCache;
  }
}

function shallowEqual<T>(a: readonly T[], b: readonly T[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  return (a as number) < (b as number) ? -1 : 1;
}

export class LiveCollection<E> implements Collection<E> {
  private recsComputed: ReactiveComputed<readonly Rec[]> | undefined;
  private incremental: IncrementalState | null | undefined;
  private resultAtom: ReactiveAtom | undefined;
  private parentArchived: ReactiveComputed<boolean> | undefined;
  private entitiesComputed: ReactiveComputed<readonly E[]> | undefined;
  private readonly derived = new Map<string, LiveCollection<E>>();

  constructor(
    private readonly host: CollectionHost,
    private readonly store: ModelStore,
    private readonly spec: CollectionSpec,
  ) {}

  /* ------------------------------------------------------------------------------------------ */

  /**
   * Incremental maintenance applies when every filter is a plain field filter, sorting is by field, and
   * archive state is either ignored, decided by the row's own `archivedAt`, or (for children in a bucket on
   * their owner FK) by the single shared parent.
   */
  private setupIncremental(): IncrementalState | null {
    const { spec, store } = this;
    if (spec.filters.some((f) => f.kind === "fn") || spec.sort?.kind === "fn") return null;
    let filters = spec.filters;
    let bucket = spec.source.kind === "bucket" ? { field: spec.source.field, key: spec.source.key } : null;
    if (!bucket) {
      const indexed = filters.find((f) => f.kind === "eq" && store.indexes.has(f.field)) as Extract<FilterSpec, { kind: "eq" }> | undefined;
      if (indexed) {
        bucket = { field: indexed.field, key: indexed.value };
        filters = filters.filter((f) => f !== indexed);
      }
    }
    const owner = store.meta.owner;
    if (spec.archived !== "include" && owner) {
      const ownerFk = store.meta.fieldIndex[owner.fk]!;
      if (!bucket || bucket.field !== ownerFk) return null;
      const parentStore = (this.host as unknown as { stores: Record<string, ModelStore> }).stores[owner.target]!;
      const parentId = bucket.key as string;
      this.parentArchived = this.host.reactivity.computed(() => {
        parentStore.reportMembership();
        const parent = parentStore.recs.get(parentId);
        return parent ? this.host.isEffectivelyArchived(parent, true) : false;
      });
    }
    const ownArchive = spec.archived !== "include" && store.archivedAtIndex >= 0;
    this.resultAtom = this.host.reactivity.atom(`collection(${store.name})`, {
      onObserved: () => this.incremental?.activate(),
      onUnobserved: () => this.incremental?.deactivate(),
    });
    return new IncrementalState(store, spec, filters, bucket, ownArchive, () => this.resultAtom!.changed());
  }

  private recs(): readonly Rec[] {
    if (this.incremental === undefined) this.incremental = this.setupIncremental();
    const incremental = this.incremental;
    if (incremental) {
      this.resultAtom!.report();
      if (incremental.active) {
        if (this.parentArchived?.get()) return this.spec.archived === "only" ? incremental.window() : [];
        return incremental.window();
      }
    }
    this.recsComputed ??= this.host.reactivity.computed(() => this.compute(), shallowEqual);
    return this.recsComputed.get();
  }

  private compute(): Rec[] {
    const { store, spec, host } = this;
    let filters = spec.filters;
    let source: Iterable<Rec>;

    let bucketField: number | null = spec.source.kind === "bucket" ? spec.source.field : null;
    let bucketKey: unknown = spec.source.kind === "bucket" ? spec.source.key : undefined;
    if (bucketField === null) {
      const indexed = filters.find((f) => f.kind === "eq" && store.indexes.has(f.field)) as Extract<FilterSpec, { kind: "eq" }> | undefined;
      if (indexed) {
        bucketField = indexed.field;
        bucketKey = indexed.value;
        filters = filters.filter((f) => f !== indexed);
      }
    }

    if (bucketField !== null) {
      const index = store.ensureIndex(bucketField);
      store.reportBucket(index, bucketKey);
      source = index.buckets.get(bucketKey) ?? [];
    } else {
      store.reportMembership();
      source = store.recs.values();
    }

    for (const filter of filters) if (filter.kind !== "fn") store.reportColumn(filter.field);
    const archived = spec.archived;
    const out: Rec[] = [];
    for (const rec of source) {
      if (!rec.visible) continue;
      let pass = true;
      for (const filter of filters) {
        if (filter.kind === "eq") pass = Object.is(rec.data[filter.field], filter.value);
        else if (filter.kind === "in") pass = filter.values.has(rec.data[filter.field]);
        else pass = (filter.fn as (e: unknown) => boolean)(host.entityFor(rec));
        if (!pass) break;
      }
      if (!pass) continue;
      if (archived !== "include") {
        const isArchived = host.isEffectivelyArchived(rec, true);
        if (archived === "exclude" ? isArchived : !isArchived) continue;
      }
      out.push(rec);
    }

    const sort = spec.sort;
    if (sort) {
      const dir = sort.desc ? -1 : 1;
      if (sort.kind === "field") {
        store.reportColumn(sort.field);
        const f = sort.field;
        out.sort((a, b) => dir * compare(a.data[f], b.data[f]) || (a.id < b.id ? -1 : 1));
      } else {
        const fn = sort.fn as (e: unknown) => string | number | null;
        const keyed = out.map((rec) => [fn(host.entityFor(rec)), rec] as const);
        keyed.sort((a, b) => dir * compare(a[0], b[0]) || (a[1].id < b[1].id ? -1 : 1));
        for (let i = 0; i < keyed.length; i++) out[i] = keyed[i]![1];
      }
    }
    if (spec.limit !== null && out.length > spec.limit) out.length = spec.limit;
    return out;
  }

  private derive(key: string | null, patch: Partial<CollectionSpec>): LiveCollection<E> {
    if (key !== null) {
      const existing = this.derived.get(key);
      if (existing) return existing;
    }
    const next = new LiveCollection<E>(this.host, this.store, { ...this.spec, ...patch });
    if (key !== null) this.derived.set(key, next);
    return next;
  }

  /* ------------------------------------------------------------------------------------------ */

  get all(): readonly E[] {
    this.entitiesComputed ??= this.host.reactivity.computed(
      () => this.recs().map((rec) => this.host.entityFor(rec) as E),
      shallowEqual,
    );
    return this.entitiesComputed.get();
  }

  get first(): E | null {
    const recs = this.recs();
    return recs.length ? (this.host.entityFor(recs[0]!) as E) : null;
  }

  get last(): E | null {
    const recs = this.recs();
    return recs.length ? (this.host.entityFor(recs[recs.length - 1]!) as E) : null;
  }

  get count(): number {
    return this.recs().length;
  }

  get isEmpty(): boolean {
    return this.recs().length === 0;
  }

  get status(): CollectionStatus {
    const source = this.spec.source;
    return source.kind === "bucket"
      ? this.host.coverageStatus(this.store, source.field, source.key)
      : this.host.coverageStatus(this.store, null, undefined);
  }

  load(): Promise<void> {
    const source = this.spec.source;
    return source.kind === "bucket"
      ? this.host.loadCoverage(this.store, source.field, source.key)
      : this.host.loadCoverage(this.store, null, undefined);
  }

  findById(id: string): E | null {
    const rec = this.recs().find((r) => r.id === id);
    return rec ? (this.host.entityFor(rec) as E) : null;
  }

  where(filter: Filter<E>): Collection<E> {
    if (typeof filter === "function") {
      return this.derive(null, { filters: [...this.spec.filters, { kind: "fn", fn: filter as (e: never) => boolean }] });
    }
    const added: FilterSpec[] = [];
    const keyParts: string[] = [];
    for (const [name, value] of Object.entries(filter)) {
      const field = this.store.meta.fieldIndex[name];
      if (field === undefined) throw new Error(`Unknown field "${name}" on ${this.store.name}`);
      if (Array.isArray(value)) {
        added.push({ kind: "in", field, values: new Set(value) });
        keyParts.push(`${name}∈${JSON.stringify(value)}`);
      } else {
        added.push({ kind: "eq", field, value });
        keyParts.push(`${name}=${JSON.stringify(value)}`);
      }
    }
    return this.derive(`w:${keyParts.join("&")}`, { filters: [...this.spec.filters, ...added] });
  }

  orderBy(key: SortKey<E> | ((entity: E) => string | number | null), direction: "asc" | "desc" = "asc"): Collection<E> {
    const desc = direction === "desc";
    if (typeof key === "function") {
      return this.derive(null, { sort: { kind: "fn", fn: key as (e: never) => string | number | null, desc } });
    }
    const field = this.store.meta.fieldIndex[key as string];
    if (field === undefined) throw new Error(`Unknown field "${String(key)}" on ${this.store.name}`);
    return this.derive(`o:${String(key)}:${direction}`, { sort: { kind: "field", field, desc } });
  }

  limit(count: number): Collection<E> {
    return this.derive(`l:${count}`, { limit: count });
  }

  includeArchived(): Collection<E> {
    return this.derive("a:include", { archived: "include" });
  }

  [Symbol.iterator](): Iterator<E> {
    return this.all[Symbol.iterator]();
  }
}
