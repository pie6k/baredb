import type { QueryCursor, QueryRequest, QueryResult, RowState } from "@clientdb/core";
import type { Query } from "./query";
import type { ReactiveAtom, Reactivity } from "./reactivity";
import type { CollectionStatus, ServerQuery } from "./types";

/** What server queries need from the client view. */
export interface ServerQueryHost {
  readonly reactivity: Reactivity;
  entityFor(row: RowState): object;
  /** False without a server to ask (`network: false`, no `query` option). */
  readonly canQuery: boolean;
  /** Sends one page request and applies its answer as a load (`into`: the tracked load to add it to). */
  runQuery(request: QueryRequest, into: number | null): Promise<{ result: QueryResult; load: number | null }>;
  touchLoad(load: number): void;
  activateServerQuery(query: ServerQueryState<object>): void;
  deactivateServerQuery(query: ServerQueryState<object>): void;
}

/** The request without its page position. */
export type QueryRequestBase = Omit<QueryRequest, "after">;

/**
 * A server query, interned by its request so repeating it is instant: once answered it reads as complete and is
 * asked again (revalidated) whenever it becomes observed. The result is `base` (the device's matching rows, live and
 * in order) up to the last row of the loaded pages, and at most `limit` rows per loaded page.
 */
export class ServerQueryState<E> implements ServerQuery<E> {
  private answered = false;
  /** Answered before the session's groups changed: reads as partial until it is asked again. */
  private stale = false;
  /** Position of the last loaded row while the server has more; null once every page is loaded. */
  private boundary: QueryCursor | null = null;
  private pages = 0;
  private failed = false;
  private scheduled = false;
  private busy: Promise<void> | null = null;
  private active = false;
  /** The tracked load holding this query's rows (eviction). */
  load: number | null = null;
  /** `reset()` calls so far: pages requested before the last one don't count as answers. */
  private resets = 0;
  private readonly atom: ReactiveAtom;
  private cache: { rows: readonly RowState[]; version: number; window: readonly RowState[]; list: readonly E[] | null } | null = null;
  private version = 0;

  constructor(
    private readonly host: ServerQueryHost,
    readonly base: Query<E>,
    readonly request: QueryRequestBase,
    readonly key: string,
  ) {
    this.atom = host.reactivity.atom(`serverQuery(${request.model})`, {
      onObserved: () => {
        this.active = true;
        host.activateServerQuery(this as ServerQueryState<object>);
        // Revalidates a cached answer, after the derivation that started observing it.
        if (this.answered) queueMicrotask(() => void (this.active && !this.busy && this.refresh().catch(() => {})));
      },
      onUnobserved: () => {
        this.active = false;
        host.deactivateServerQuery(this as ServerQueryState<object>);
      },
    });
  }

  get isActive() {
    return this.active;
  }

  /* ------------------------------------------------------------------------------------------ */

  private changed() {
    this.version++;
    this.atom.changed();
  }

  /** Reading the result asks the server once (a failed request only again through `preload`, `refresh` or `loadMore`). */
  private read() {
    this.atom.report();
    if (this.load !== null) this.host.touchLoad(this.load);
    if ((this.answered && !this.stale) || this.busy || this.scheduled || this.failed || !this.host.canQuery) return;
    this.scheduled = true;
    // Reads happen during renders and derivations: ask (and change the loading state) after them.
    queueMicrotask(() => {
      this.scheduled = false;
      if ((!this.answered || this.stale) && !this.busy) this.fetch(Math.max(1, this.pages)).catch(() => {});
    });
  }

  private window(): readonly RowState[] {
    const rows = this.base.rows();
    if (this.cache?.rows === rows && this.cache.version === this.version) return this.cache.window;
    let end = rows.length;
    const boundary = this.boundary;
    if (this.answered && boundary) {
      const orderField = this.request.orderBy ? this.base.table.meta.fieldIndex[this.request.orderBy[0]]! : 0;
      const position: unknown[] = [];
      position[orderField] = orderField === 0 ? boundary.id : boundary.value;
      let low = 0;
      let high = rows.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        const row = rows[middle]!;
        if (this.base.compareData(row.data, row.id, position, boundary.id) <= 0) low = middle + 1;
        else high = middle;
      }
      end = low;
    }
    end = Math.min(end, this.request.limit * Math.max(1, this.pages));
    const window = end === rows.length ? rows : rows.slice(0, end);
    this.cache = { rows, version: this.version, window, list: null };
    return window;
  }

  get all(): readonly E[] {
    this.read();
    const window = this.window();
    const cache = this.cache!;
    return (cache.list ??= window.map((row) => this.host.entityFor(row) as E));
  }

  get first(): E | null {
    this.read();
    const window = this.window();
    return window.length ? (this.host.entityFor(window[0]!) as E) : null;
  }

  get last(): E | null {
    this.read();
    const window = this.window();
    return window.length ? (this.host.entityFor(window[window.length - 1]!) as E) : null;
  }

  get count(): number {
    this.read();
    return this.window().length;
  }

  get isEmpty(): boolean {
    return this.count === 0;
  }

  get status(): CollectionStatus {
    this.read();
    if (this.answered && !this.stale) return "complete";
    if (this.window().length > 0) return "partial";
    return this.scheduled || this.busy ? "loading" : "partial";
  }

  get isLoading(): boolean {
    return this.status === "loading";
  }

  get hasMore(): boolean {
    this.atom.report();
    return this.answered && this.boundary !== null;
  }

  [Symbol.iterator](): Iterator<E> {
    return this.all[Symbol.iterator]();
  }

  /* ------------------------------------------------------------------------------------------ */

  /** Runs `task` after the request in progress, as the one in progress. */
  private exclusive(task: () => Promise<void>): Promise<void> {
    const run = (this.busy ?? Promise.resolve()).catch(() => {}).then(task);
    const busy = run.finally(() => {
      if (this.busy === busy) {
        this.busy = null;
        this.changed();
      }
    });
    busy.catch(() => {});
    this.busy = busy;
    this.changed();
    return busy;
  }

  /** Loads the first `pages` pages again and replaces the result with them. */
  private fetch(pages: number): Promise<void> {
    return this.exclusive(async () => {
      const resets = this.resets;
      try {
        let after: QueryCursor | null = null;
        let loaded = 0;
        do {
          const { result, load } = await this.host.runQuery({ ...this.request, after }, this.load);
          if (resets !== this.resets) return;
          this.load = load ?? this.load;
          after = result.cursor;
          loaded++;
        } while (loaded < pages && after !== null);
        this.answered = true;
        this.stale = false;
        this.failed = false;
        this.boundary = after;
        this.pages = loaded;
      } catch (error) {
        this.failed = true;
        throw error;
      }
    });
  }

  loadMore(): Promise<void> {
    if (!this.answered) return this.preload();
    return this.exclusive(async () => {
      const after = this.boundary;
      if (!this.answered || after === null) return;
      const resets = this.resets;
      const { result, load } = await this.host.runQuery({ ...this.request, after }, this.load);
      if (resets !== this.resets) return;
      this.load = load ?? this.load;
      this.boundary = result.cursor;
      this.pages++;
    });
  }

  refresh(): Promise<void> {
    if (!this.host.canQuery) return Promise.resolve();
    return this.fetch(Math.max(1, this.pages));
  }

  preload(): Promise<void> {
    if ((this.answered && !this.stale) || !this.host.canQuery) return Promise.resolve();
    if (this.busy) return this.busy.then(() => (this.answered && !this.stale ? undefined : this.preload()));
    this.failed = false;
    return this.fetch(Math.max(1, this.pages));
  }

  /**
   * The session's groups changed, so the server may answer differently: an answered query reads as partial and
   * is asked again, now while observed, otherwise on its next read.
   */
  invalidate() {
    if (!this.answered) return;
    this.stale = true;
    this.failed = false;
    this.changed();
    if (this.active && this.host.canQuery) this.refresh().catch(() => {});
  }

  /** Its rows are gone (evicted or cleared): it reads as not answered again, and the next read asks the server. */
  reset() {
    this.resets++;
    this.load = null;
    this.answered = false;
    this.stale = false;
    this.boundary = null;
    this.pages = 0;
    this.failed = false;
    this.changed();
  }
}
