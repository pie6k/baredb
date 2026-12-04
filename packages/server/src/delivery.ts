import { holdsOwnFacts, isReader, type AccessPlan, type SyncAction } from "@clientdb/core";
import type { AnySchema } from "@clientdb/schema";
import type { LogAction, LogEntry } from "./drain";
import { wireValues } from "./loader";
import { heldToken, holdsQualified, isQualified } from "./permissions/plan";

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
  /** The models the client reads: those whose hash its schema shares with the server's (`ConnectOptions.manifest`); null: every model. */
  readonly models?: ReadonlySet<string> | null;
  /**
   * The viewer's stored tokens of kinds with claim filters (`kind|anchor␟claim:…`), by the token they give: `walk`
   * holds that token while the session holds the claims one of them needs.
   */
  qualified?: Map<string, Set<string>>;
}

/** Groups stored tokens of kinds with claim filters by the token they give (`StreamState.qualified`). */
export function qualifiedByToken(stored: Iterable<string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const token of stored) {
    if (!isQualified(token)) continue;
    const held = heldToken(token);
    const set = out.get(held);
    if (set) set.add(token);
    else out.set(held, new Set([token]));
  }
  return out;
}

/** Whether the stream's session holds `token` through one of the stored tokens of kinds with claim filters. */
function heldThroughClaims(state: StreamState, token: string, walk: ReadonlySet<string> = state.walk): boolean {
  for (const stored of state.qualified?.get(token) ?? []) if (holdsQualified(stored, walk)) return true;
  return false;
}

/**
 * Applies a delta of the viewer's stored tokens to the stream, and returns the delta its client receives: a stored
 * token of a kind with claim filters counts as the token it gives, held while the session holds its claims.
 */
export function applyTokens(state: StreamState, add: readonly string[], remove: readonly string[]): { add: string[]; remove: string[] } {
  const qualified = (state.qualified ??= new Map());
  const added: string[] = [];
  const removed: string[] = [];
  for (const token of add) {
    if (!isQualified(token)) {
      state.walk.add(token);
      added.push(token);
      continue;
    }
    const held = heldToken(token);
    const set = qualified.get(held);
    if (set) set.add(token);
    else qualified.set(held, new Set([token]));
    if (!state.walk.has(held) && holdsQualified(token, state.walk)) {
      state.walk.add(held);
      added.push(held);
    }
  }
  for (const token of remove) {
    if (!isQualified(token)) {
      state.walk.delete(token);
      removed.push(token);
      continue;
    }
    const held = heldToken(token);
    const set = qualified.get(held);
    set?.delete(token);
    if (set?.size === 0) qualified.delete(held);
    if (state.walk.has(held) && !heldThroughClaims(state, held)) {
      state.walk.delete(held);
      removed.push(held);
    }
  }
  return { add: added, remove: removed };
}

/**
 * The session's claim tokens changed from `before` to `after` (`updateSession`): moves them in the stream along with
 * the tokens of kinds with claim filters they give or take, and returns the client's delta.
 */
export function applyClaims(state: StreamState, before: readonly string[], after: readonly string[]): { add: string[]; remove: string[] } {
  const next = new Set(state.walk);
  const lost = before.filter((token) => !after.includes(token));
  const gained = after.filter((token) => !before.includes(token));
  for (const token of lost) next.delete(token);
  for (const token of gained) next.add(token);
  const add = [...gained];
  const remove = [...lost];
  for (const held of state.qualified?.keys() ?? []) {
    const had = state.walk.has(held);
    const has = heldThroughClaims(state, held, next);
    if (had && !has) {
      next.delete(held);
      remove.push(held);
    } else if (!had && has) {
      next.add(held);
      add.push(held);
    }
  }
  state.walk.clear();
  for (const token of next) state.walk.add(token);
  return { add: add.sort(), remove: remove.sort() };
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
      const delta = applyTokens(state, action.add, action.remove);
      if (delta.add.length || delta.remove.length) out.actions.push({ type: "tokens", add: delta.add, remove: delta.remove });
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
