export interface AtomHooks {
  onObserved?(): void;
  onUnobserved?(): void;
}

export interface ReactiveAtom {
  report(): void;
  changed(): void;
}

export interface ReactiveComputed<T> {
  get(): T;
  dispose(): void;
}

/**
 * Every reactive surface of the client goes through this interface, so the whole store can be backed
 * by the built-in signals (default) or by MobX (`@clientdb/mobx`) without changing any public type.
 */
export interface Reactivity {
  readonly name: string;
  atom(name?: string, hooks?: AtomHooks): ReactiveAtom;
  computed<T>(fn: () => T, equals?: (a: T, b: T) => boolean): ReactiveComputed<T>;
  batch<T>(fn: () => T): T;
  untracked<T>(fn: () => T): T;
  /** True while a derivation is collecting dependencies; lets the store skip atom allocation otherwise. */
  isTracking(): boolean;
  /** Runs `fn` now and again whenever its dependencies change. Returns a disposer. */
  effect(fn: () => void): () => void;
  /**
   * Tracks what `track(fn)` reads and calls `onInvalidate` when any of it changes, without running `fn` again.
   * The reads stay observed until the next `track` or `dispose` (renderers re-track on their own schedule).
   */
  reaction(onInvalidate: () => void): ReactiveReaction;
}

export interface ReactiveReaction {
  track<T>(fn: () => T): T;
  dispose(): void;
}

/* ------------------------------------------------------------------------------------------------
 * Built-in signals: push invalidation, pull evaluation, version vectors to skip unchanged sources.
 * ---------------------------------------------------------------------------------------------- */

const UP_TO_DATE = 0;
const POSSIBLY_STALE = 1;
const STALE = 2;

interface Source {
  version: number;
  observers: Set<Derivation>;
  addObserver(d: Derivation): void;
  removeObserver(d: Derivation): void;
  /** Brings a computed up to date; no-op for atoms. */
  refresh(): void;
}

interface Derivation {
  state: number;
  sources: Map<Source, number>;
  newSources: Map<Source, number> | null;
  markStale(level: number): void;
}

let currentDerivation: Derivation | null = null;
let batchDepth = 0;
const pendingEffects = new Set<{ runIfNeeded(): void }>();

function track(source: Source) {
  const d = currentDerivation;
  if (d?.newSources && !d.newSources.has(source)) d.newSources.set(source, source.version);
}

function runTracked<T>(d: Derivation, fn: () => T): T {
  const prev = currentDerivation;
  currentDerivation = d;
  d.newSources = new Map();
  try {
    return fn();
  } finally {
    currentDerivation = prev;
    const next = d.newSources;
    d.newSources = null;
    for (const source of d.sources.keys()) if (!next.has(source)) source.removeObserver(d);
    for (const source of next.keys()) if (!d.sources.has(source)) source.addObserver(d);
    // Re-read versions after the run so sources changed during the run are not missed.
    for (const source of next.keys()) next.set(source, source.version);
    d.sources = next;
  }
}

function sourcesChanged(d: Derivation): boolean {
  for (const [source, seen] of d.sources) {
    source.refresh();
    if (source.version !== seen) return true;
  }
  return false;
}

function flushEffects() {
  while (pendingEffects.size > 0) {
    const effects = [...pendingEffects];
    pendingEffects.clear();
    for (const effect of effects) effect.runIfNeeded();
  }
}

class AtomNode implements Source, ReactiveAtom {
  version = 0;
  observers = new Set<Derivation>();
  constructor(private readonly hooks?: AtomHooks) {}

  addObserver(d: Derivation) {
    this.observers.add(d);
    if (this.observers.size === 1) this.hooks?.onObserved?.();
  }
  removeObserver(d: Derivation) {
    this.observers.delete(d);
    if (this.observers.size === 0) this.hooks?.onUnobserved?.();
  }
  refresh() {}
  report() {
    if (currentDerivation) track(this);
  }
  changed() {
    this.version++;
    if (this.observers.size === 0) return;
    batchDepth++;
    try {
      for (const observer of [...this.observers]) observer.markStale(STALE);
    } finally {
      if (--batchDepth === 0) flushEffects();
    }
  }
}

class ComputedNode<T> implements Source, Derivation, ReactiveComputed<T> {
  version = 0;
  observers = new Set<Derivation>();
  state = STALE;
  sources = new Map<Source, number>();
  newSources: Map<Source, number> | null = null;
  private value: T | undefined;
  private disposed = false;

  constructor(
    private readonly fn: () => T,
    private readonly equals: (a: T, b: T) => boolean = Object.is,
  ) {}

  addObserver(d: Derivation) {
    this.observers.add(d);
  }
  removeObserver(d: Derivation) {
    this.observers.delete(d);
  }
  markStale(level: number) {
    if (this.state === UP_TO_DATE) {
      this.state = level;
      for (const observer of [...this.observers]) observer.markStale(POSSIBLY_STALE);
    } else if (level > this.state) {
      this.state = level;
    }
  }
  refresh() {
    if (this.state === UP_TO_DATE) return;
    if (this.state === POSSIBLY_STALE && this.version > 0 && !sourcesChanged(this)) {
      this.state = UP_TO_DATE;
      return;
    }
    const first = this.version === 0;
    const next = runTracked(this, this.fn);
    this.state = UP_TO_DATE;
    if (first || !this.equals(this.value as T, next)) {
      this.value = next;
      this.version++;
    }
  }
  get(): T {
    if (this.disposed) return this.fn();
    track(this);
    this.refresh();
    return this.value as T;
  }
  dispose() {
    this.disposed = true;
    for (const source of this.sources.keys()) source.removeObserver(this);
    this.sources.clear();
  }
}

class EffectNode implements Derivation {
  state = STALE;
  sources = new Map<Source, number>();
  newSources: Map<Source, number> | null = null;
  private disposed = false;

  constructor(private readonly fn: () => void) {}

  markStale(level: number) {
    if (this.disposed) return;
    if (level > this.state) this.state = level;
    pendingEffects.add(this);
  }
  runIfNeeded() {
    if (this.disposed || this.state === UP_TO_DATE) return;
    if (this.state === POSSIBLY_STALE && !sourcesChanged(this)) {
      this.state = UP_TO_DATE;
      return;
    }
    this.run();
  }
  run() {
    this.state = UP_TO_DATE;
    runTracked(this, this.fn);
  }
  dispose() {
    this.disposed = true;
    pendingEffects.delete(this);
    for (const source of this.sources.keys()) source.removeObserver(this);
    this.sources.clear();
  }
}

class ReactionNode implements Derivation, ReactiveReaction {
  state = UP_TO_DATE;
  sources = new Map<Source, number>();
  newSources: Map<Source, number> | null = null;
  private disposed = false;

  constructor(private readonly onInvalidate: () => void) {}

  markStale(level: number) {
    if (this.disposed) return;
    if (level > this.state) this.state = level;
    pendingEffects.add(this);
  }
  runIfNeeded() {
    if (this.disposed || this.state === UP_TO_DATE) return;
    const changed = this.state === STALE || sourcesChanged(this);
    this.state = UP_TO_DATE;
    if (changed) this.onInvalidate();
  }
  track<T>(fn: () => T): T {
    this.state = UP_TO_DATE;
    return runTracked(this, fn);
  }
  dispose() {
    this.disposed = true;
    pendingEffects.delete(this);
    for (const source of this.sources.keys()) source.removeObserver(this);
    this.sources.clear();
  }
}

export const signals: Reactivity = {
  name: "signals",
  atom: (_name, hooks) => new AtomNode(hooks),
  computed: (fn, equals) => new ComputedNode(fn, equals),
  batch<T>(fn: () => T): T {
    batchDepth++;
    try {
      return fn();
    } finally {
      if (--batchDepth === 0) flushEffects();
    }
  },
  untracked<T>(fn: () => T): T {
    const prev = currentDerivation;
    currentDerivation = null;
    try {
      return fn();
    } finally {
      currentDerivation = prev;
    }
  },
  isTracking: () => currentDerivation !== null,
  effect(fn) {
    const node = new EffectNode(fn);
    node.run();
    return () => node.dispose();
  },
  reaction: (onInvalidate) => new ReactionNode(onInvalidate),
};

/**
 * A derived value over clientdb data (built-in signals), recomputed lazily when what it read changes.
 * `db.$computed()` does the same with whichever reactivity the client uses.
 *
 * ```ts
 * const openCount = computed(() => db.todo.where({ done: false }).count);
 * openCount.get();
 * ```
 */
export function computed<T>(fn: () => T, equals?: (a: T, b: T) => boolean): ReactiveComputed<T> {
  return signals.computed(fn, equals);
}

/**
 * Runs `fn` now and again whenever clientdb data it read changes (built-in signals). Returns a disposer.
 * `db.$effect()` does the same with whichever reactivity the client uses.
 */
export function effect(fn: () => void): () => void {
  return signals.effect(fn);
}
