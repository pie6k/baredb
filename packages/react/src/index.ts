import * as React from "react";
import { createContext, createElement, memo, useCallback, useContext, useEffect, useReducer, useRef, useSyncExternalStore, type FunctionComponent, type NamedExoticComponent, type ReactNode } from "react";
import { onUntrackedRead, signals, type ReactiveComputed, type Reactivity } from "@clientdb/client";

const ReactivityContext = createContext<Reactivity>(signals);

/** Provides the client's reactivity to `useLive` and `live()`. Not needed with the default signals. */
export function ClientProvider({ client, children }: { client: { reactivity: Reactivity }; children?: ReactNode }) {
  return createElement(ReactivityContext.Provider, { value: client.reactivity }, children);
}

function depsChanged(a: readonly unknown[] | undefined, b: readonly unknown[]) {
  return !a || a.length !== b.length || a.some((value, i) => !Object.is(value, b[i]));
}

/**
 * Subscribes a component to whatever `fn` reads (entities, relations, collections) and re-renders
 * only when the result changes. Entities in the result are live objects: reading their fields or
 * relations later in render is not tracked, so read what you render inside `fn`, or render the
 * entity in a `live()` component. With the MobX adapter use `observer()` instead.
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

/**
 * Wraps a function component so every entity field, relation and collection it reads while rendering
 * is tracked, and it re-renders when any of them changes (like MobX `observer`). Props are compared
 * shallowly, as with `memo`.
 *
 * ```tsx
 * const UploadRow = live(({ upload }: { upload: Upload }) => <li>{upload.status} · {upload.files.count} files</li>);
 * ```
 */
export function live<P extends object>(component: (props: P) => ReactNode): NamedExoticComponent<P> {
  function Live(props: P): ReactNode {
    const reactivity = useContext(ReactivityContext);
    const [, rerender] = useReducer((n: number) => n + 1, 0);
    const subscription = useRef<{ dispose: (() => void) | null; unmounted: boolean }>({ dispose: null, unmounted: false });
    // Track this render's reads; the previous render's subscription is replaced.
    subscription.current.dispose?.();
    let first = true;
    let output: ReactNode = null;
    let failure: { error: unknown } | null = null;
    subscription.current.dispose = reactivity.effect(() => {
      if (!first) return rerender();
      first = false;
      try {
        output = component(props);
      } catch (error) {
        failure = { error };
      }
    });
    useEffect(() => {
      const current = subscription.current;
      // StrictMode re-mounts after an unmount that disposed the subscription: render again to re-subscribe.
      if (current.unmounted) {
        current.unmounted = false;
        rerender();
      }
      return () => {
        current.dispose?.();
        current.dispose = null;
        current.unmounted = true;
      };
    }, []);
    if (failure) throw (failure as { error: unknown }).error;
    return output;
  }
  const name = (component as FunctionComponent).displayName || component.name || "Component";
  Live.displayName = `live(${name})`;
  return memo(Live);
}

/* ------------------------------------------------------------------------------------------------
 * Development warning: entity reads during render that nothing tracks
 * ---------------------------------------------------------------------------------------------- */

type Dispatcher = { useState?: unknown; useCallback?: unknown } | null;
type ReactInternals = { H?: Dispatcher; ReactCurrentDispatcher?: { current: Dispatcher } };
const internals = ((React as unknown as Record<string, ReactInternals | undefined>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE ??
  (React as unknown as Record<string, ReactInternals | undefined>).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED) as ReactInternals | undefined;

/**
 * A working hooks dispatcher is installed only while React renders a function component. Between renders
 * React leaves either none or its context-only dispatcher, whose hooks all share one throwing function.
 */
function isRendering(): boolean {
  const dispatcher = internals?.H ?? internals?.ReactCurrentDispatcher?.current ?? null;
  return dispatcher !== null && typeof dispatcher.useState === "function" && dispatcher.useState !== dispatcher.useCallback;
}

const warned = new Set<string>();

const production = typeof process !== "undefined" && process.env.NODE_ENV === "production";
if (!production && internals) {
  onUntrackedRead((model, property) => {
    if (!isRendering()) return;
    const key = `${model}.${property}`;
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(
      `clientdb: ${key} read during render outside useLive()/live(); this component won't update when it changes. ` +
        `Read it inside useLive(() => …), or wrap the component in live() (observer() with MobX).`,
    );
  });
}
