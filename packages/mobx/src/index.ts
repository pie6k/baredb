import * as mobxModule from "mobx";
import { autorun, computed as mobxComputed } from "mobx";
import type { ReactiveComputed, Reactivity } from "@clientdb/client";

/** The subset of the `mobx` module the adapter needs. */
export interface MobxModule {
  createAtom(name: string, onBecomeObserved?: () => void, onBecomeUnobserved?: () => void): { reportObserved(): boolean; reportChanged(): void };
  computed<T>(fn: () => T, options?: { equals?: (a: T, b: T) => boolean; name?: string }): { get(): T };
  runInAction<T>(fn: () => T): T;
  untracked<T>(fn: () => T): T;
  autorun(fn: () => void): () => void;
  Reaction: new (name: string, onInvalidate: () => void) => { track(fn: () => void): void; dispose(): void };
  _getGlobalState?: () => { trackingDerivation: unknown };
}

/**
 * Makes every client surface (entity fields, relations, collections, load status, dirty flags)
 * MobX-observable. Components wrapped in `observer()` read entities directly; no hooks are needed.
 * Public client types are identical with either reactivity. Uses the app's `mobx` (a peer dependency);
 * pass a module only to use another copy.
 */
export function mobxReactivity(mobx: MobxModule = mobxModule as unknown as MobxModule): Reactivity {
  const globalState = mobx._getGlobalState?.();
  return {
    name: "mobx",
    atom(name = "clientdb", hooks) {
      const atom = mobx.createAtom(name, hooks?.onObserved, hooks?.onUnobserved);
      return {
        report: () => void atom.reportObserved(),
        changed: () => atom.reportChanged(),
      };
    },
    computed(fn, equals) {
      const value = mobx.computed(fn, equals ? { equals } : undefined);
      return { get: () => value.get(), dispose() {} };
    },
    batch: (fn) => mobx.runInAction(fn),
    untracked: (fn) => mobx.untracked(fn),
    isTracking: globalState ? () => globalState.trackingDerivation != null : () => true,
    effect: (fn) => mobx.autorun(fn),
    reaction(onInvalidate) {
      const reaction = new mobx.Reaction("clientdb", onInvalidate);
      return {
        track<T>(fn: () => T): T {
          // MobX logs and swallows what the tracked function throws; callers need it rethrown.
          let outcome!: { value: T } | { error: unknown };
          reaction.track(() => {
            try {
              outcome = { value: fn() };
            } catch (error) {
              outcome = { error };
            }
          });
          if ("error" in outcome) throw outcome.error;
          return outcome.value;
        },
        dispose: () => reaction.dispose(),
      };
    },
  };
}

/**
 * A derived value over clientdb data for clients using MobX reactivity (the same as MobX's `computed`).
 *
 * ```ts
 * const openCount = computed(() => db.todo.where({ done: false }).count);
 * ```
 */
export function computed<T>(fn: () => T, equals?: (a: T, b: T) => boolean): ReactiveComputed<T> {
  const value = mobxComputed(fn, equals ? { equals } : undefined);
  return { get: () => value.get(), dispose() {} };
}

/** Runs `fn` now and whenever MobX-observable clientdb data it read changes (MobX's `autorun`). Returns a disposer. */
export function effect(fn: () => void): () => void {
  return autorun(fn);
}
