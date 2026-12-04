import { createDatabaseClient, type ClientDb, type ModelsOption, type Reactivity, type SyncPacket } from "@clientdb/client";
import type { LoadMode, Replay, ReplayResult } from "@clientdb/core";
import type { AnySchema, ClaimInputs } from "@clientdb/schema";
import { createSession } from "./auth";
import type { Connection, SyncEngine } from "./engine";

export interface ConnectedClient<S extends AnySchema> {
  readonly db: ClientDb<S>;
  readonly connection: Connection;
  /** Drops the connection (the client keeps its local state, like going offline). */
  disconnect(): void;
  /**
   * Reconnects with the client's last sync id, tokens and interest (catch-up), optionally to another engine (a
   * deploy). Rejects with the engine's `RevalidateRequired` or `ResetRequired` when it can't catch the client up.
   */
  reconnect(to?: SyncEngine<any>): Promise<void>;
  /** Changes the session, as a live server does when it checks the session again. */
  setSession(changes: SessionChanges<S>): Promise<void>;
}

interface SessionChanges<S extends AnySchema = AnySchema> {
  /** The session's claims: `{ staff: true, currentTeam: teamId }`. */
  readonly claims?: ClaimInputs<S["claims"]>;
  /** A read-only session: the server refuses its writes. */
  readonly readOnly?: boolean;
  /** The most the session lets its client download (`SyncSession.load`; default `"all"`, so any client `load` connects). */
  readonly sessionLoad?: LoadMode;
  /** The session may `forceSync` (`SyncSession.forceSync`). */
  readonly forceSync?: boolean;
}

/**
 * Connects a real `@clientdb/client` database client to an in-process engine: the transport calls
 * `engine.mutate`, the loader calls `engine.partialMany`, server queries call `engine.query`, `forceSync` calls
 * `engine.forceSync`, revalidations call `engine.revalidate`, packets from the fanout go to `db.$receive`, interest
 * goes to `connection.addInterest`, and answers wait for the stream through `connection.barrier`.
 */
interface ConnectOptions<S extends AnySchema> extends SessionChanges<S> {
  readonly viewer: string | null;
  /** Default `"default"`. */
  readonly tenant?: string;
  readonly reactivity?: Reactivity;
  readonly models?: ModelsOption<S>;
  /** The client's load mode (`createDatabaseClient({ load })`). */
  readonly load?: LoadMode;
  /** `createDatabaseClient({ eviction })`. */
  readonly eviction?: { readonly maxRows: number };
}

export function connectClient<S extends AnySchema>(engine: SyncEngine<S>, options: ConnectOptions<S>): Promise<ConnectedClient<S>>;
/** With `schema`: a client built against another copy of the schema (e.g. an older app version). */
export function connectClient<S extends AnySchema>(engine: SyncEngine<any>, options: ConnectOptions<S> & { readonly schema: S }): Promise<ConnectedClient<S>>;
export async function connectClient<S extends AnySchema>(engine: SyncEngine<any>, options: ConnectOptions<S> & { readonly schema?: S }): Promise<ConnectedClient<S>> {
  const schema = (options.schema ?? engine.schema) as S;
  const sessionOf = (changes: SessionChanges<S>) => {
    return createSession<AnySchema>(options.viewer, {
      schema: engine.schema,
      tenant: options.tenant,
      claims: changes.claims ?? options.claims,
      readOnly: changes.readOnly ?? options.readOnly,
      load: changes.sessionLoad ?? options.sessionLoad ?? "all",
      forceSync: changes.forceSync ?? options.forceSync,
    });
  };
  let session = sessionOf({});
  let connection: Connection | null = null;
  let online = true;
  const queued: Parameters<Connection["mutate"]>[0][] = [];
  /** Replays not answered yet: asked again on the next connection. */
  const replays = new Map<string, Replay>();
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
    forceSync: (request) => current.forceSync(session, request),
    revalidate: (request) => current.revalidate(session, request),
    interest: (delta) => {
      for (const replay of delta.replays) replays.set(replay.id, replay);
      if (!online || !connection) return;
      if (delta.add.length) void connection.addInterest(delta.add, undefined);
      for (const replay of delta.replays) void connection.addInterest([], replay);
    },
    reach: () => {
      const open = connection;
      if (!online || !open) return;
      // A barrier still running when the engine closes (the test ended) has nobody to answer.
      open.barrier().then(
        (syncId) => {
          if (online && connection === open) db.$view.advance(syncId);
        },
        () => {},
      );
    },
  } as Parameters<typeof createDatabaseClient<S>>[0]) as unknown as ClientDb<S>;
  // What the server would report in `meta` for this session.
  db.$view.setSession(engine.sessionState(session));
  // A copy, as from the wire: the fanout shares one packet between connections that see the same rows.
  const receive = (packet: SyncPacket) => {
    if (online) db.$receive(JSON.parse(JSON.stringify(packet)) as SyncPacket);
  };
  const receiveReplay = (result: ReplayResult) => {
    if (!online || !replays.delete(result.id)) return;
    db.$view.applyReplay(JSON.parse(JSON.stringify(result)) as ReplayResult);
  };
  let current = engine;
  const open = async (resume: boolean) => {
    connection = await current.connect({
      session,
      clientId: db.$clientId,
      send: receive,
      sendReplay: receiveReplay,
      since: resume ? db.$lastSyncId : null,
      knownTokens: resume ? [...db.$tokens] : undefined,
      planHash: db.$view.replica.planHash,
      interest: db.$view.replica.interest(),
      applied: () => db.$view.settled(),
      load: options.load,
    });
    for (const replay of replays.values()) void connection.addInterest([], replay);
  };
  await open(false);
  await current.idle();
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
      await current.idle();
    },
    async setSession(changes) {
      session = sessionOf(changes);
      db.$view.setSession(current.sessionState(session));
      if (connection) await current.updateSession(connection, session);
    },
  };
}
