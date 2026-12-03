import type { AnySchema } from "@clientdb/schema";
import type { LoadResult, Operation, SyncPacket, WireRow, WireTransaction } from "./protocol";
import { Replica, type PersistRow, type Settled, type TransactionMode } from "./replica";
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
  | { readonly do: "beginLoad" }
  /** The answer to the oldest load in flight (with its `beginLoad` ticket); null when it failed. */
  | { readonly do: "finishLoad"; readonly result: LoadResult | null }
  /** `startReload` (with `replace`), the load's answer (`finishLoad` without coverage), `finishReload`. */
  | { readonly do: "reload"; readonly model: string; readonly packet: SyncPacket; readonly replace?: boolean }
  | { readonly do: "load"; readonly rows: Readonly<Record<string, readonly WireRow[]>>; readonly groups: readonly string[]; readonly syncId: string | null; readonly outbox: readonly WireTransaction[] };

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
  readonly groups: readonly string[];
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Undo/redo: fields left alone because someone else changed them. Delete: unloaded partial descendants. */
  readonly skipped?: readonly { model: string; id: string; field: string }[];
  readonly unloaded?: number;
  /** Models the server invalidated. */
  readonly reload: readonly string[];
}

export function createReplica(schema: AnySchema, vector: Pick<Vector, "clientId" | "undoLimit" | "load">): Replica {
  return new Replica(schema, { clientId: vector.clientId, ...(vector.undoLimit ? { undoLimit: vector.undoLimit } : {}), ...(vector.load ? { load: vector.load } : {}) });
}

/** `beginLoad` tickets of the loads in flight, oldest first. */
const tickets = new WeakMap<Replica, number[]>();

/** Runs one step and returns what an implementation must observe afterwards. */
export function runStep(replica: Replica, input: StepInput): Observation {
  // Implementations may take ownership of input arrays (ingest, receive); vectors stay untouched.
  const step = JSON.parse(JSON.stringify(input)) as StepInput;
  let error: string | null = null;
  const extra: { skipped?: Observation["skipped"]; unloaded?: number } = {};
  try {
    perform(replica, step, extra);
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    error = e.code;
  }
  const changes = replica.take();
  return observe(replica, error, changes.settled, changes.persist?.rows ?? [], changes.reload, extra);
}

function perform(replica: Replica, step: StepInput, extra: { skipped?: Observation["skipped"]; unloaded?: number }) {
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
    case "beginLoad": {
      const inFlight = tickets.get(replica) ?? [];
      inFlight.push(replica.beginLoad());
      tickets.set(replica, inFlight);
      return;
    }
    case "finishLoad": {
      const ticket = tickets.get(replica)?.shift();
      if (ticket === undefined) throw new Error("finishLoad without a load in flight");
      replica.finishLoad(ticket, step.result);
      return;
    }
    case "reload": {
      const generation = replica.startReload(step.model, { replace: step.replace === true });
      replica.finishLoad(replica.beginLoad(), { actions: step.packet.actions, covered: [] });
      replica.finishReload(step.model, generation);
      return;
    }
    case "load":
      return replica.load(step);
  }
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function observe(
  replica: Replica,
  error: string | null,
  settled: readonly Settled[],
  persist: readonly PersistRow[],
  reload: readonly string[],
  extra: { skipped?: Observation["skipped"]; unloaded?: number } = {},
): Observation {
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
    persist: [...persist].map((p) => ({ model: p.model, id: p.id, row: p.row ? [...p.row] : null, revision: p.revision, groups: p.groups ? [...p.groups] : null, ...(p.fieldGroups ? { fieldGroups: p.fieldGroups } : {}) })).sort((a, b) => (a.model + a.id < b.model + b.id ? -1 : a.model + a.id > b.model + b.id ? 1 : 0)),
    syncId: replica.syncId,
    groups: [...replica.groups].sort(),
    canUndo: replica.canUndo,
    canRedo: replica.canRedo,
    ...(extra.skipped ? { skipped: extra.skipped } : {}),
    ...(extra.unloaded !== undefined ? { unloaded: extra.unloaded } : {}),
    reload: [...reload],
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
