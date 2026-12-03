import { createDatabaseClient, type ClientDb, type ModelsOption, type Reactivity, type SyncPacket } from "@clientdb/client";
import type { AnySchema, ClaimGrant } from "@clientdb/schema";
import { createSession } from "./auth";
import type { Connection, SyncEngine } from "./engine";

export interface ConnectedClient<S extends AnySchema> {
  readonly db: ClientDb<S>;
  readonly connection: Connection;
  /** Drops the connection (the client keeps its local state, like going offline). */
  disconnect(): void;
  /** Reconnects with the client's last sync id and groups (catch-up), optionally to another engine (a deploy). */
  reconnect(to?: SyncEngine<any>): Promise<void>;
  /** Changes the session's claims or read-only flag, as a live server does when it checks the session again. */
  setSession(changes: { readonly claims?: readonly ClaimGrant[]; readonly readOnly?: boolean }): Promise<void>;
}

/**
 * Connects a real `@clientdb/client` database client to an in-process engine: the transport calls
 * `engine.mutate`, the loader calls `engine.partialMany`, server queries call `engine.query`, and packets from the fanout go to `db.$receive`.
 */
interface ConnectOptions<S extends AnySchema> {
  readonly viewer: string | null;
  /** Default `"default"`. */
  readonly tenant?: string;
  /** Claims the session grants: `[$staff()]`. */
  readonly claims?: readonly ClaimGrant[];
  /** A read-only session: the server refuses its writes. */
  readonly readOnly?: boolean;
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
  let session = createSession(options.viewer, { tenant: options.tenant, claims: options.claims, readOnly: options.readOnly });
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
    loader: (loads) => current.partialMany(session, loads),
    query: (request) => current.query(session, request),
  } as Parameters<typeof createDatabaseClient<S>>[0]) as unknown as ClientDb<S>;
  // What the server would report in `meta` for this session.
  db.$view.setSession(engine.sessionState(session));
  // A copy, as from the wire: the fanout shares one packet between connections that see the same rows.
  const receive = (packet: SyncPacket) => {
    if (online) db.$receive(JSON.parse(JSON.stringify(packet)) as SyncPacket);
  };
  let current = engine;
  const open = async (resume: boolean) => {
    connection = await current.connect({
      session,
      clientId: db.$clientId,
      send: receive,
      since: resume ? db.$lastSyncId : null,
      knownGroups: resume ? [...db.$groups] : undefined,
      load: options.load,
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
    async setSession(changes) {
      session = createSession(options.viewer, { tenant: options.tenant, claims: changes.claims ?? options.claims, readOnly: changes.readOnly ?? options.readOnly });
      db.$view.setSession(current.sessionState(session));
      if (connection) await current.updateSession(connection, session);
    },
  };
}
