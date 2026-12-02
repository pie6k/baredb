import { createDatabaseClient, type ClientDb, type ModelsOption, type Reactivity, type SyncPacket } from "@clientdb/client";
import type { AnySchema } from "@clientdb/schema";
import type { Connection, SyncEngine } from "./engine";

export interface ConnectedClient<S extends AnySchema> {
  readonly db: ClientDb<S>;
  readonly connection: Connection;
  /** Drops the connection (the client keeps its local state, like going offline). */
  disconnect(): void;
  /** Reconnects with the client's last sync id and groups (catch-up), optionally to another engine (a deploy). */
  reconnect(to?: SyncEngine<any>): Promise<void>;
}

/**
 * Connects a real `@clientdb/client` database client to an in-process engine: the transport calls
 * `engine.mutate`, the loader calls `engine.partialMany`, server queries call `engine.query`, and packets from the fanout go to `db.$receive`.
 */
interface ConnectOptions<S extends AnySchema> {
  readonly viewer: string | null;
  /** Default `"default"`. */
  readonly tenant?: string;
  readonly reactivity?: Reactivity;
  readonly models?: ModelsOption<S>;
  /** `"lazy"`: a client that loads every model when it is read (`createDatabaseClient({ load })`). */
  readonly load?: "lazy";
  /** `createDatabaseClient({ eviction })`. */
  readonly eviction?: { readonly maxRows: number };
}

export function connectClient<S extends AnySchema>(engine: SyncEngine<S>, options: ConnectOptions<S>): Promise<ConnectedClient<S>>;
/** With `schema`: a client built against another copy of the schema (e.g. an older app version). */
export function connectClient<S extends AnySchema>(engine: SyncEngine<any>, options: ConnectOptions<S> & { readonly schema: S }): Promise<ConnectedClient<S>>;
export async function connectClient<S extends AnySchema>(engine: SyncEngine<any>, options: ConnectOptions<S> & { readonly schema?: S }): Promise<ConnectedClient<S>> {
  const schema = (options.schema ?? engine.schema) as S;
  const tenantId = options.tenant ?? "default";
  const viewerId = options.viewer;
  let connection: Connection | null = null;
  let online = true;
  const queued: Parameters<Connection["mutate"]>[0][] = [];
  const db = createDatabaseClient({
    schema,
    reactivity: options.reactivity,
    models: options.models as never,
    load: options.load,
    eviction: options.eviction,
    transport: {
      send: (transactions) => {
        if (online && connection) void connection.mutate(transactions);
        else queued.push(transactions);
      },
    },
    loader: (loads) => current.partialMany(tenantId, viewerId, loads),
    query: (request) => current.query(tenantId, viewerId, request),
  } as Parameters<typeof createDatabaseClient<S>>[0]) as unknown as ClientDb<S>;
  // What the server would report in `meta` for this session.
  db.$view.setViewer(engine.viewerOf(viewerId));
  const receive = (packet: SyncPacket) => {
    if (online) db.$receive(packet);
  };
  let current = engine;
  const open = async (resume: boolean) => {
    connection = await current.connect({
      tenantId,
      viewerId,
      clientId: db.$clientId,
      send: receive,
      since: resume && db.$lastSyncId !== null ? Number(db.$lastSyncId) : null,
      knownGroups: resume ? [...db.$groups] : undefined,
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
      for (const transactions of queued.splice(0)) await connection!.mutate(transactions);
    },
  };
}
