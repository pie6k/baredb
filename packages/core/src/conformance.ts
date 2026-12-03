import type { AnySchema } from "@clientdb/schema";
import type { AccessPlan } from "./access";
import type { LoadResult, Operation, Replay, ReplayResult, RevalidateRequest, RevalidateResult, SyncPacket, WireRow, WireTransaction } from "./protocol";
import { Replica, type ChangeSet, type PersistRow, type Settled, type TransactionMode } from "./replica";
import { CoreError } from "./rows";

/**
 * Conformance vectors (`spec/vectors/*.json`): a schema, a list of steps, and after each step the
 * observable state every implementation must reproduce exactly.
 */
export interface Vector {
  readonly name: string;
  readonly description: string;
  /** File name under `spec/schemas/`. */
  readonly schema: string;
  readonly clientId: string;
  readonly undoLimit?: number;
  /** `"lazy"`: the replica treats every model as lazy; `"all"`: as eager (`ReplicaOptions.load`). */
  readonly load?: "lazy" | "all";
  readonly steps: readonly Step[];
}

export type Step = StepInput & { readonly expect?: Observation };

export type StepInput =
  | { readonly do: "ingest"; readonly model: string; readonly rows: readonly WireRow[] }
  | { readonly do: "commit"; readonly transactionId: string; readonly operations: readonly Operation[]; readonly mode?: TransactionMode }
  | { readonly do: "draft"; readonly model: string; readonly id: string; readonly data: Record<string, unknown> }
  | { readonly do: "revertDraft"; readonly model: string; readonly id: string }
  | { readonly do: "discardPreview"; readonly transactionId: string }
  /** Seals the drafts of these rows as transaction `transactionId`. */
  | { readonly do: "save"; readonly transactionId: string; readonly rows: readonly (readonly [string, string])[] }
  | { readonly do: "receive"; readonly packet: SyncPacket }
  | { readonly do: "undo"; readonly transactionId: string }
  | { readonly do: "redo"; readonly transactionId: string }
  | { readonly do: "undoGroup"; readonly steps: readonly StepInput[] }
  | { readonly do: "markCovered"; readonly model: string; readonly field: string | null; readonly key: unknown }
  /** A bootstrap's `meta`: the viewer's tokens and the access plan. */
  | { readonly do: "access"; readonly tokens: readonly string[]; readonly planHash: string; readonly plan?: AccessPlan }
  /** A load's answer, read at `result.stamp` (applied once the stream reached it); null when it failed. */
  | { readonly do: "finishLoad"; readonly result: LoadResult | null; readonly ids?: { readonly model: string; readonly ids: readonly string[] } }
  /** The answer to the revalidation the replica asked for as request `id`. */
  | { readonly do: "answer"; readonly id: number; readonly result: RevalidateResult }
  /** The revalidation request `id` failed: the replica asks again. */
  | { readonly do: "retry"; readonly id: number }
  | { readonly do: "replay"; readonly result: ReplayResult }
  /** A barrier's answer: the stream reached `syncId`. */
  | { readonly do: "advance"; readonly syncId: string }
  /** `startReload`, the rows the reload delivered (`ingest`), `finishReload`. */
  | { readonly do: "reload"; readonly model: string; readonly rows: readonly WireRow[] }
  | {
      readonly do: "load";
      readonly rows: Readonly<Record<string, readonly WireRow[]>>;
      readonly tokens: readonly string[];
      readonly plan: AccessPlan | null;
      readonly syncId: string | null;
      readonly outbox: readonly WireTransaction[];
    };

export interface Observation {
  /** Error code of the step (`CoreError.code`), or null. */
  readonly error: string | null;
  /** Visible rows per model, sorted by id. */
  readonly visible: Readonly<Record<string, readonly (readonly unknown[])[]>>;
  /** `model:id` of visible rows that are effectively archived, sorted. */
  readonly archived: readonly string[];
  /** Unsaved drafts: `model:id` → field → value. */
  readonly drafts: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly outbox: readonly WireTransaction[];
  readonly settled: readonly { readonly transactionId: string; readonly rejection: Settled["rejection"] }[];
  /** Server-confirmed rows to persist, sorted by model and id. */
  readonly persist: readonly PersistRow[];
  readonly syncId: string | null;
  readonly tokens: readonly string[];
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Undo/redo: fields left alone because someone else changed them. Delete: unloaded partial descendants. */
  readonly skipped?: readonly { model: string; id: string; field: string }[];
  readonly unloaded?: number;
  /** A load's answer that must be asked again. */
  readonly retry?: boolean;
  /** Revalidations the replica asks for, by request id. */
  readonly requests: readonly { readonly id: number; readonly request: RevalidateRequest }[];
  /** Addresses added to the stream's interest, sorted, and replays asked for. */
  readonly interest: { readonly add: readonly string[]; readonly replays: readonly Replay[] } | null;
}

export function createReplica(schema: AnySchema, vector: Pick<Vector, "clientId" | "undoLimit" | "load">): Replica {
  return new Replica(schema, { clientId: vector.clientId, ...(vector.undoLimit ? { undoLimit: vector.undoLimit } : {}), ...(vector.load ? { load: vector.load } : {}) });
}

/** Runs one step and returns what an implementation must observe afterwards. */
export function runStep(replica: Replica, input: StepInput): Observation {
  // Implementations may take ownership of input arrays (ingest, receive); vectors stay untouched.
  const step = JSON.parse(JSON.stringify(input)) as StepInput;
  let error: string | null = null;
  const extra: Extra = {};
  try {
    perform(replica, step, extra);
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    error = e.code;
  }
  return observe(replica, error, replica.take(), extra);
}

interface Extra {
  skipped?: Observation["skipped"];
  unloaded?: number;
  retry?: boolean;
}

function perform(replica: Replica, step: StepInput, extra: Extra) {
  switch (step.do) {
    case "ingest":
      return replica.ingest(step.model, step.rows);
    case "commit": {
      replica.begin(step.transactionId, step.mode ?? "normal");
      let unloaded = 0;
      try {
        for (const op of step.operations) unloaded += replica.apply(op).unloaded;
      } catch (e) {
        replica.abort();
        throw e;
      }
      replica.seal();
      if (step.operations.some((op) => op.type === "delete")) extra.unloaded = unloaded;
      return;
    }
    case "draft":
      return replica.setDraft(step.model, step.id, step.data);
    case "revertDraft":
      return replica.revertDraft(step.model, step.id);
    case "discardPreview":
      return replica.discardPreview(step.transactionId);
    case "save":
      replica.begin(step.transactionId);
      for (const [model, id] of step.rows) replica.includeDraft(model, id);
      replica.seal();
      return;
    case "receive":
      return replica.receive(step.packet);
    case "undo":
    case "redo": {
      const result = step.do === "undo" ? replica.undo(step.transactionId) : replica.redo(step.transactionId);
      if (result) extra.skipped = result.skipped;
      return;
    }
    case "undoGroup": {
      const opened = replica.beginUndoGroup();
      try {
        for (const inner of step.steps) perform(replica, inner, {});
      } finally {
        if (opened) replica.endUndoGroup();
      }
      return;
    }
    case "markCovered":
      return replica.markCovered(step.model, step.field, step.key);
    case "access":
      return replica.setAccess(step);
    case "finishLoad": {
      const outcome = replica.finishLoad(step.result, step.ids ? { ids: step.ids } : {});
      if (outcome.retry) extra.retry = true;
      return;
    }
    case "answer":
      return replica.answer(step.id, step.result);
    case "retry":
      return replica.retry(step.id);
    case "replay":
      return replica.applyReplay(step.result);
    case "advance":
      return replica.advance(step.syncId);
    case "reload": {
      const generation = replica.startReload(step.model);
      replica.ingest(step.model, step.rows);
      replica.finishReload(step.model, generation);
      return;
    }
    case "load":
      return replica.load(step);
  }
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function observe(replica: Replica, error: string | null, changes: ChangeSet, extra: Extra = {}): Observation {
  const settled: readonly Settled[] = changes.settled;
  const persist: readonly PersistRow[] = changes.persist?.rows ?? [];
  const visible: Record<string, unknown[][]> = {};
  const archived: string[] = [];
  const drafts: Record<string, Record<string, unknown>> = {};
  for (const table of Object.values(replica.tables)) {
    const rows = [...table.rows.values()].sort(byId);
    const out: unknown[][] = [];
    for (const row of rows) {
      if (row.visible) {
        out.push([...row.data]);
        if (row.archived) archived.push(`${table.name}:${row.id}`);
      }
      if (row.draft) {
        const fields: Record<string, unknown> = {};
        for (const [f, v] of [...row.draft].sort((a, b) => a[0] - b[0])) fields[table.meta.fieldNames[f]!] = v;
        drafts[`${table.name}:${row.id}`] = fields;
      }
    }
    if (out.length) visible[table.name] = out;
  }
  return {
    error,
    visible,
    archived: archived.sort(),
    drafts,
    outbox: replica.outbox().map((tx) => ({ clientId: tx.clientId, clientTransactionId: tx.clientTransactionId, operations: tx.operations })),
    // The vector format keeps its wire-style key.
    settled: settled.map((s) => ({ transactionId: s.transactionId, rejection: s.rejection })),
    persist: [...persist]
      .map((p) => ({ model: p.model, id: p.id, row: p.row ? [...p.row] : null, stamp: p.stamp, ...(p.hidden ? { hidden: [...p.hidden] } : {}) }))
      .sort((a, b) => (a.model + a.id < b.model + b.id ? -1 : a.model + a.id > b.model + b.id ? 1 : 0)),
    syncId: replica.syncId,
    tokens: [...replica.tokens].sort(),
    canUndo: replica.canUndo,
    canRedo: replica.canRedo,
    ...(extra.skipped ? { skipped: extra.skipped } : {}),
    ...(extra.unloaded !== undefined ? { unloaded: extra.unloaded } : {}),
    ...(extra.retry ? { retry: true } : {}),
    requests: changes.requests.map(({ id, request }) => ({ id, request })),
    interest: changes.interest ? { add: [...changes.interest.add].sort(), replays: changes.interest.replays } : null,
  };
}

/** Replays a vector; returns the first mismatch, or null when the implementation conforms. */
export function checkVector(schema: AnySchema, vector: Vector): { step: number; expected: Observation; actual: Observation } | null {
  const replica = createReplica(schema, vector);
  for (let i = 0; i < vector.steps.length; i++) {
    const step = vector.steps[i]!;
    const actual = runStep(replica, step);
    if (step.expect && JSON.stringify(normalize(actual)) !== JSON.stringify(normalize(step.expect))) return { step: i, expected: step.expect, actual };
  }
  return null;
}

/** JSON round-trip with sorted keys, so comparisons ignore key order and `undefined`. */
export function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = normalize(entry);
    }
    return out;
  }
  return value;
}
