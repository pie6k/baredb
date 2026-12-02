import type { AnySchema } from "@baredb/schema";
import type { Op, RowData, SyncAction, SyncPacket, Transport, TransactionRejection, WireTransaction } from "../protocol";

interface Connection {
  receive(packet: SyncPacket): void;
  queue: SyncPacket[];
}

export interface LoopbackOptions {
  /** `auto` delivers packets on a microtask; `manual` waits for `deliver()`. */
  readonly mode?: "auto" | "manual";
  /** Return a rejection to refuse a transaction. */
  readonly validate?: (tx: WireTransaction, server: LoopbackServer) => Omit<TransactionRejection, "clientTxId"> | null;
}

/**
 * An in-memory authoritative server without permissions: applies transactions in arrival order,
 * assigns revisions, cascades owned deletes and broadcasts full-row actions to every connection.
 */
export class LoopbackServer {
  readonly rows: Record<string, Map<string, RowData>> = {};
  private rev = 0;
  private syncId = 0;
  private readonly connections = new Set<Connection>();
  private scheduled = false;
  readonly received: WireTransaction[] = [];

  constructor(
    readonly schema: AnySchema,
    private readonly options: LoopbackOptions = {},
  ) {
    for (const name of Object.keys(schema.meta)) this.rows[name] = new Map();
  }

  /**
   * Connects a client: `receive` gets the current rows at once (an initial snapshot, so it must already be
   * callable), then every later change.
   */
  connect(receive: (packet: SyncPacket) => void): Transport & { disconnect(): void } {
    const connection: Connection = { receive, queue: [] };
    this.connections.add(connection);
    const snapshot = Object.entries(this.rows).flatMap(([model, rows]) => [...rows.values()].map((row) => this.upsertAction(model, row)));
    if (snapshot.length) receive({ syncId: String(this.syncId), actions: snapshot });
    return {
      send: (txs) => {
        for (const tx of txs) this.handle(tx, connection);
      },
      disconnect: () => this.connections.delete(connection),
    };
  }

  /** Seeds rows directly (as if they already existed) and returns them as bootstrap arrays. */
  seed(model: string, rows: RowData[]): unknown[][] {
    const meta = this.schema.meta[model]!;
    return rows.map((row) => {
      const full = { ...row, _rev: ++this.rev };
      this.rows[model]!.set(row.id as string, full);
      return meta.fieldNames.map((f) => row[f] ?? null);
    });
  }

  snapshot(model: string): unknown[][] {
    const meta = this.schema.meta[model]!;
    return [...this.rows[model]!.values()].map((row) => meta.fieldNames.map((f) => row[f] ?? null));
  }

  deliver() {
    for (const connection of this.connections) {
      const queue = connection.queue.splice(0);
      for (const packet of queue) connection.receive(packet);
    }
  }

  private schedule() {
    if (this.options.mode === "manual" || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.deliver();
    });
  }

  private broadcast(actions: SyncAction[], origin: Connection | null, confirmed: string[], rejected: TransactionRejection[]) {
    const syncId = String(++this.syncId);
    for (const connection of this.connections) {
      const own = connection === origin;
      if (!actions.length && !own) continue;
      connection.queue.push({ syncId, actions, confirmed: own ? confirmed : [], rejected: own ? rejected : [] });
    }
    this.schedule();
  }

  private upsertAction(model: string, row: RowData): SyncAction {
    const meta = this.schema.meta[model]!;
    return { type: "upsert", model, id: row.id as string, rev: row._rev as number, row: meta.fieldNames.map((f) => row[f] ?? null) };
  }

  private handle(tx: WireTransaction, origin: Connection) {
    this.received.push(tx);
    const rejection = this.options.validate?.(tx, this);
    if (rejection) {
      this.broadcast([], origin, [], [{ ...rejection, clientTxId: tx.clientTxId }]);
      return;
    }
    const actions: SyncAction[] = [];
    try {
      for (const op of tx.ops) this.apply(op, actions);
    } catch (error) {
      this.broadcast([], origin, [], [{ clientTxId: tx.clientTxId, code: "Validation", message: (error as Error).message }]);
      return;
    }
    this.broadcast(actions, origin, [tx.clientTxId], []);
  }

  /** Applies a write directly (as another user would) and broadcasts it. */
  serverWrite(op: Op) {
    const actions: SyncAction[] = [];
    this.apply(op, actions);
    this.broadcast(actions, null, [], []);
  }

  private apply(op: Op, actions: SyncAction[]) {
    switch (op.op) {
      case "create": {
        const table = this.rows[op.model]!;
        if (table.has(op.id)) throw new Error(`${op.model} ${op.id} exists`);
        const row = { ...op.data, _rev: ++this.rev };
        table.set(op.id, row);
        actions.push(this.upsertAction(op.model, row));
        return;
      }
      case "update":
      case "archive":
      case "unarchive": {
        const table = this.rows[op.model]!;
        const existing = table.get(op.id);
        if (!existing) throw new Error(`${op.model} ${op.id} not found`);
        const patch =
          op.op === "update" ? op.data : op.op === "archive" ? { archivedAt: op.archivedAt, archivedBy: op.archivedBy } : { archivedAt: null, archivedBy: null };
        const row = { ...existing, ...patch, _rev: ++this.rev };
        table.set(op.id, row);
        actions.push(this.upsertAction(op.model, row));
        return;
      }
      case "delete":
        this.deleteCascade(op.model, op.id, actions, true);
        return;
      case "restore":
        for (const entry of op.rows) {
          const row = { ...entry.data, _rev: ++this.rev };
          this.rows[entry.model]!.set(entry.data.id as string, row);
          actions.push(this.upsertAction(entry.model, row));
        }
        return;
      case "call":
        return;
    }
  }

  private deleteCascade(model: string, id: string, actions: SyncAction[], root: boolean) {
    const table = this.rows[model]!;
    if (!table.has(id)) {
      if (root) throw new Error(`${model} ${id} not found`);
      return;
    }
    table.delete(id);
    const rev = ++this.rev;
    if (root) actions.push({ type: "delete", model, id, rev });
    for (const meta of Object.values(this.schema.meta)) {
      for (const relation of Object.values(meta.forward)) {
        if (relation.target !== model) continue;
        for (const [childId, child] of [...this.rows[meta.name]!]) {
          if (child[relation.fk] !== id) continue;
          if (relation.owned || relation.onDelete === "cascade") this.deleteCascade(meta.name, childId, actions, !relation.owned);
          else if (relation.onDelete === "setNull") {
            const row = { ...child, [relation.fk]: null, _rev: ++this.rev };
            this.rows[meta.name]!.set(childId, row);
            actions.push(this.upsertAction(meta.name, row));
          }
        }
      }
    }
  }
}
