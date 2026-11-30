import { createClient, type ClientDb, type ModelsOption, type Reactivity, type SyncPacket } from "@clientdb/client";
import type { AnySchema } from "@clientdb/schema";
import type { Connection, SyncEngine } from "./engine";

export interface ConnectedClient<S extends AnySchema> {
  readonly db: ClientDb<S>;
  readonly connection: Connection;
  /** Drops the connection (the client keeps its local state, like going offline). */
  disconnect(): void;
  /** Reconnects with the client's last sync id and groups (catch-up), optionally to another engine (a deploy). */
  reconnect(to?: SyncEngine): Promise<void>;
}

/**
 * Connects a real `@clientdb/client` to an in-process engine: the transport calls `engine.mutate`, the
 * loader calls `engine.partial`, and packets from the fanout go to `db.receive`.
 */
export async function connectClient<S extends AnySchema>(
  engine: SyncEngine,
  options: { schema: S; tenantId: string; viewerId: string | null; reactivity?: Reactivity; models?: ModelsOption<S> },
): Promise<ConnectedClient<S>> {
  let connection: Connection | null = null;
  let online = true;
  const queued: Parameters<Connection["mutate"]>[0][] = [];
  const db = createClient({
    schema: options.schema,
    viewerId: options.viewerId,
    readOnly: options.viewerId === null,
    reactivity: options.reactivity,
    models: options.models as never,
    transport: {
      send: (txs) => {
        if (online && connection) void connection.mutate(txs);
        else queued.push(txs);
      },
    },
    loader: async (model, field, key) => {
      const actions = await current.partial(options.tenantId, options.viewerId, model, field, key);
      db.receive({ syncId: null, actions });
    },
  }) as ClientDb<S>;
  const receive = (packet: SyncPacket) => {
    if (online) db.receive(packet);
  };
  let current = engine;
  const open = async (resume: boolean) => {
    connection = await current.connect({
      tenantId: options.tenantId,
      viewerId: options.viewerId,
      clientId: db.clientId,
      send: receive,
      since: resume && db.lastSyncId !== null ? Number(db.lastSyncId) : null,
      knownGroups: resume ? [...db.groups] : undefined,
    });
  };
  await open(false);
  return {
    db,
    get connection() {
      return connection!;
    },
    disconnect() {
      online = false;
      connection?.close();
    },
    async reconnect(to?: SyncEngine) {
      if (to) current = to;
      online = true;
      await open(true);
      for (const txs of queued.splice(0)) await connection!.mutate(txs);
    },
  };
}
