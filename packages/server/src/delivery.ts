import { holdsOwnFacts, isReader, type AccessPlan, type SyncAction } from "@clientdb/core";
import type { AnySchema } from "@clientdb/schema";
import type { LogAction, LogEntry } from "./drain";
import { wireValues } from "./loader";

/**
 * What one recipient's stream has reached: its tokens as of its position (`walk`), the addresses it wants (null:
 * every row change it may read), the plan it evaluates with, and who it is. Delivery walks log entries in order and
 * updates it.
 */
export interface StreamState {
  readonly tenantId: string;
  readonly viewerId: string | null;
  readonly clientIds: ReadonlySet<string>;
  readonly walk: Set<string>;
  readonly interest: Set<string> | null;
  planHash: string | null;
  /** The models the client can read, its hash matching the server's (`Hello.modelHashes`); null: every model. */
  readonly models?: ReadonlySet<string> | null;
}

export interface Delivered {
  readonly actions: SyncAction[];
  readonly confirmed: string[];
}

/**
 * §5.4: an upsert when the row's own facts hold under the action's new state and the recipient (with its tokens as of
 * this log position) is among the action's exact readers; a delete only to plausible old holders.
 */
export function decide(schema: AnySchema, plan: AccessPlan, action: Extract<LogAction, { kind: "row" }>, position: number, walk: ReadonlySet<string>, viewerId: string | null): SyncAction | null {
  const terms = plan.models[action.model]?.read ?? [];
  const holdsNew = action.next !== null && action.content !== null && holdsOwnFacts(terms, action.next, walk, viewerId);
  if (action.content && holdsNew && isReader(action.readers, walk)) {
    const hidden = action.fieldReaders ? Object.keys(action.fieldReaders).filter((field) => !isReader(action.fieldReaders![field]!, walk)) : [];
    return shared(action, position, `u${hidden.join(",")}`, () => {
      const row = hidden.length ? { ...action.content, ...Object.fromEntries(hidden.map((field) => [field, null])) } : action.content!;
      return { type: "upsert", model: action.model, id: action.id, stamp: position, row: wireValues(schema, action.model, row), ...(hidden.length ? { hidden } : {}) };
    });
  }
  const heldBefore = action.olds.some((old) => holdsOwnFacts(terms, old, walk, viewerId));
  if (heldBefore || (!action.content && holdsNew)) return shared(action, position, "d", () => ({ type: "delete", model: action.model, id: action.id, stamp: position }));
  return null;
}

/** Decisions per log action: recipients that get the same action share one object (and its serialization). */
const decisions = new WeakMap<LogAction, Map<string, SyncAction>>();

function shared(action: LogAction, position: number, kind: string, build: () => SyncAction): SyncAction {
  let byKind = decisions.get(action);
  if (!byKind) decisions.set(action, (byKind = new Map()));
  const key = `${position}:${kind}`;
  let decided = byKind.get(key);
  if (!decided) byKind.set(key, (decided = build()));
  return decided;
}

/** Whether an entry's tenant reaches the recipient's. */
export function reaches(entry: LogEntry, tenantId: string): boolean {
  return entry.tenantId === tenantId || entry.tenantId === "*";
}

/**
 * The entries as the recipient receives them (`World.pull` of the simulator), appended to `out`; `state` moves along.
 * Row actions go to holders of one of their tokens or edge keys, and, with interest, only when they touch a wanted
 * address (an upserted row's own address joins the interest: its later actions in the range reach it too). Nothing is
 * delivered under a plan other than `plan`: the recipient revalidates on the plan action.
 */
export function deliver(schema: AnySchema, plan: AccessPlan, entries: Iterable<LogEntry>, state: StreamState, out: Delivered) {
  for (const entry of entries) {
    if (!reaches(entry, state.tenantId)) continue;
    const action = entry.action;
    if (action.kind === "plan") {
      out.actions.push({ type: "plan", hash: action.hash });
      state.planHash = action.hash;
      continue;
    }
    if (action.kind === "confirm") {
      if (state.clientIds.has(action.clientId)) out.confirmed.push(action.transactionId);
      continue;
    }
    if (state.planHash !== plan.hash) continue;
    if (action.kind === "tokens") {
      if (action.viewer !== state.viewerId) continue;
      for (const token of action.add) state.walk.add(token);
      for (const token of action.remove) state.walk.delete(token);
      out.actions.push({ type: "tokens", add: action.add, remove: action.remove });
      continue;
    }
    if (action.kind === "invalidate") {
      if (action.lazyOnly && !state.interest) continue;
      const models = state.models ? action.models.filter((model) => state.models!.has(model)) : action.models;
      if (models.length && (action.tokens === null || action.tokens.some((token) => state.walk.has(token)))) out.actions.push({ type: "invalidate", models, ...(action.lazyOnly ? { lazyOnly: true } : {}) });
      continue;
    }
    if (state.models && !state.models.has(action.model)) continue;
    if (!holdsAny(state.walk, action.tokens) && !holdsAny(state.walk, action.edgeKeys)) continue;
    if (state.interest && !holdsAny(state.interest, action.addresses)) continue;
    const decided = decide(schema, plan, action, entry.position, state.walk, state.viewerId);
    if (!decided) continue;
    out.actions.push(decided);
    if (decided.type === "upsert" && state.interest) state.interest.add(`${decided.model}:${decided.id}`);
  }
}

function holdsAny(set: ReadonlySet<string>, values: readonly string[]): boolean {
  for (let index = 0; index < values.length; index++) if (set.has(values[index]!)) return true;
  return false;
}
