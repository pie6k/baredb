import { createContext, createElement, useCallback, useContext, useRef, useSyncExternalStore, type ReactNode } from "react";
import { signals, type ReactiveComputed, type Reactivity } from "@clientdb/client";

const ReactivityContext = createContext<Reactivity>(signals);

/** Provides the client's reactivity to `useLive`. Not needed with the default signals. */
export function ClientProvider({ client, children }: { client: { reactivity: Reactivity }; children?: ReactNode }) {
  return createElement(ReactivityContext.Provider, { value: client.reactivity }, children);
}

function depsChanged(a: readonly unknown[] | undefined, b: readonly unknown[]) {
  return !a || a.length !== b.length || a.some((value, i) => !Object.is(value, b[i]));
}

/**
 * Subscribes a component to whatever `fn` reads (entities, relations, collections) and re-renders
 * only when the result changes. With the MobX adapter use `observer()` instead.
 */
export function useLive<T>(fn: () => T, deps: readonly unknown[] = []): T {
  const reactivity = useContext(ReactivityContext);
  if (reactivity.name === "mobx") {
    throw new Error("useLive is not used with MobX reactivity: wrap the component in observer() and read data directly");
  }
  const state = useRef<{ computed: ReactiveComputed<T>; deps: readonly unknown[] } | null>(null);
  if (!state.current || depsChanged(state.current.deps, deps)) {
    state.current?.computed.dispose();
    state.current = { computed: reactivity.computed(fn), deps };
  }
  const computed = state.current.computed;
  const subscribe = useCallback(
    (notify: () => void) => {
      let first = true;
      return reactivity.effect(() => {
        computed.get();
        if (first) first = false;
        else notify();
      });
    },
    [computed, reactivity],
  );
  const getSnapshot = useCallback(() => computed.get(), [computed]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
