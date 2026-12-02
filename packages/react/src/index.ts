import * as React from "react";
import { createContext, createElement, Fragment, memo, useContext, useEffect, useReducer, useRef, useState, type FunctionComponent, type NamedExoticComponent, type ReactNode } from "react";
import { onUntrackedRead, signals, type ReactiveComputed, type Reactivity, type TransactionRejection } from "@clientdb/client";

/** The parts of a database client the React bindings use. */
interface DatabaseLike {
  readonly $reactivity: Reactivity;
  $ready(): Promise<void>;
}

const DatabaseContext = createContext<DatabaseLike | null>(null);
const ReactivityContext = createContext<Reactivity>(signals);

export interface DatabaseProviderProps<D extends DatabaseLike> {
  readonly db: D;
  /** Render `fallback` until the eager models are usable. Without it, children render at once. */
  readonly ready?: boolean;
  readonly fallback?: ReactNode;
  readonly children?: ReactNode;
}

/**
 * Makes `db` available to `useDatabase()`, `useLive()` and `live()` (with its reactivity, signals or MobX),
 * starts it, and optionally waits until it is ready.
 *
 * ```tsx
 * <DatabaseProvider db={db} ready fallback={<Spinner />}>{children}</DatabaseProvider>
 * ```
 */
export function DatabaseProvider<D extends DatabaseLike>({ db, ready, fallback = null, children }: DatabaseProviderProps<D>) {
  const [state, setState] = useState<{ db: D; done: boolean; error: unknown }>({ db, done: false, error: null });
  const current = state.db === db ? state : { db, done: false, error: null };
  useEffect(() => {
    let active = true;
    db.$ready().then(
      () => active && setState({ db, done: true, error: null }),
      (error: unknown) => active && setState({ db, done: false, error }),
    );
    return () => {
      active = false;
    };
  }, [db]);
  if (ready && current.error) throw current.error;
  const content = ready && !current.done ? fallback : children;
  return createElement(DatabaseContext.Provider, { value: db }, createElement(ReactivityContext.Provider, { value: db.$reactivity }, createElement(Fragment, null, content)));
}

interface RejectionSource {
  $onTransactionError(listener: (rejection: TransactionRejection) => void): () => void;
}

/**
 * Calls `listener` for every transaction the server rejects (their optimistic changes are already undone),
 * for example to show a toast. Uses the client of the nearest `DatabaseProvider`, or `db`.
 */
export function useTransactionErrors(listener: (rejection: TransactionRejection) => void, db?: RejectionSource): void {
  const provided = useContext(DatabaseContext) as unknown as RejectionSource | null;
  const target = db ?? provided;
  if (!target) throw new Error("useTransactionErrors() needs a <DatabaseProvider db={db}> above this component, or the db as its second argument");
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => target.$onTransactionError((rejection) => latest.current(rejection)), [target]);
}

/** The database client from the nearest `DatabaseProvider`. */
export function useDatabase<D extends DatabaseLike>(): D {
  const db = useContext(DatabaseContext);
  if (!db) throw new Error("useDatabase() needs a <DatabaseProvider db={db}> above this component");
  return db as D;
}

function depsChanged(a: readonly unknown[] | undefined, b: readonly unknown[]) {
  return !a || a.length !== b.length || a.some((value, i) => !Object.is(value, b[i]));
}

/**
 * Subscribes a component to whatever `fn` reads (entities, relations, collections) and re-renders only when
 * the result changes. `fn` runs on every render, so it always sees the current props: no dependency array.
 * Entities in the result are live objects, but reading their fields later in render is not tracked: read
 * what you render inside `fn`, or render the entity in a `live()` component. With MobX use `observer()`.
 *
 * ```tsx
 * const todos = useLive(() => db.todo.where({ projectId }).all);
 * ```
 *
 * The second argument is ignored (dependencies are no longer needed) and will be removed.
 */
export function useLive<T>(fn: () => T, _deps?: readonly unknown[]): T {
  const reactivity = useContext(ReactivityContext);
  if (reactivity.name === "mobx") {
    throw new Error("useLive is not used with MobX reactivity: wrap the component in observer() and read data directly");
  }
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const subscription = useRef<{ dispose: (() => void) | null; unmounted: boolean }>({ dispose: null, unmounted: false });
  // This render's `fn` (with this render's props) replaces the previous subscription, which is disposed only
  // after the new one subscribed: data read by both never becomes unobserved (that would revalidate server queries).
  const previous = subscription.current.dispose;
  const computed: ReactiveComputed<T> = reactivity.computed(fn);
  const reaction = reactivity.reaction(rerender);
  subscription.current.dispose = () => {
    reaction.dispose();
    computed.dispose();
  };
  let result: { value: T } | { error: unknown };
  try {
    result = { value: reaction.track(() => computed.get()) };
  } catch (error) {
    result = { error };
  }
  previous?.();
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
  if ("error" in result) throw result.error;
  return result.value;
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
    // Track this render's reads; the previous render's subscription is disposed after, as in useLive.
    const previous = subscription.current.dispose;
    const reaction = reactivity.reaction(rerender);
    subscription.current.dispose = () => reaction.dispose();
    let result: { output: ReactNode } | { error: unknown };
    try {
      result = { output: reaction.track(() => component(props)) };
    } catch (error) {
      result = { error };
    }
    previous?.();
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
    if ("error" in result) throw result.error;
    return result.output;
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
