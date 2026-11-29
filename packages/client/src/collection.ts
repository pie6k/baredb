import type { ReactiveComputed } from "./reactivity";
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
  private entitiesComputed: ReactiveComputed<readonly E[]> | undefined;
  private readonly derived = new Map<string, LiveCollection<E>>();

  constructor(
    private readonly host: CollectionHost,
    private readonly store: ModelStore,
    private readonly spec: CollectionSpec,
  ) {}

  /* ------------------------------------------------------------------------------------------ */

  private recs(): readonly Rec[] {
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
