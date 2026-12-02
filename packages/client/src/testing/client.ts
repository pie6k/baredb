import type { AnySchema, ModelNames } from "@clientdb/schema";
import { createDatabaseClient, type ClientDb, type DatabaseClientOptions } from "../database";
import type { RowData, SyncPacket, WireTransaction } from "../protocol";
import type { ModelsOption, RegisterCheck } from "../types";
import { LoopbackServer, type LoopbackOptions } from "./loopback";

export interface TestClientOptions<S extends AnySchema, M extends ModelsOption<S>> extends Omit<DatabaseClientOptions<S, M>, "schema" | "sync" | "transport" | "loader"> {
  /** Rows the server starts with, per model. Ignored when `server` is given. */
  readonly seed?: { readonly [N in ModelNames<S>]?: readonly RowData[] };
  /** A server to share with other test clients (e.g. two devices); default: a new one. */
  readonly server?: LoopbackServer;
  /** Simulated network delay, each way (demos); a function is read on every message. Tests leave it out. */
  readonly latencyMs?: number | (() => number);
  /** `manual`: server packets wait for `server.deliver()` (tests of in-flight states). */
  readonly mode?: LoopbackOptions["mode"];
  /** Start offline (default online); see `setOnline`. */
  readonly online?: boolean;
  /** The signed-in viewer, as a server would report it (for `$viewer` and `$session`; null: anonymous, read-only). */
  readonly viewer?: { readonly model: ModelNames<S>; readonly id: string } | null;
}

export interface TestClient<S extends AnySchema, M> {
  readonly db: ClientDb<S, M>;
  readonly server: LoopbackServer;
  /** Offline: writes queue up locally and server packets wait; back online, both are delivered. */
  setOnline(online: boolean): void;
}

/**
 * A database client wired to an in-memory server (`LoopbackServer`): for tests, demos and previews.
 *
 * ```ts
 * const { db, server } = createTestClient(schema, { seed: { team: [{ id: "team-core", name: "Core" }] } });
 * ```
 */
export function createTestClient<S extends AnySchema, const M extends ModelsOption<S> = {}>(schema: S, options: TestClientOptions<S, M> & RegisterCheck<S, M> = {} as never): TestClient<S, M> {
  const { seed, server: shared, latencyMs = 0, mode, online: initiallyOnline = true, viewer, ...clientOptions } = options;
  const server = shared ?? new LoopbackServer(schema, { mode });
  if (!shared && seed) for (const [model, rows] of Object.entries(seed as Record<string, readonly RowData[]>)) server.seed(model, [...rows]);
  let online = initiallyOnline;
  const waitingUp: WireTransaction[][] = [];
  const waitingDown: SyncPacket[] = [];
  const later = (fn: () => void) => {
    const delay = typeof latencyMs === "function" ? latencyMs() : latencyMs;
    return delay > 0 ? void setTimeout(fn, delay) : fn();
  };
  let transport: ReturnType<LoopbackServer["connect"]> | null = null;
  const db = createDatabaseClient({
    ...(clientOptions as Omit<DatabaseClientOptions<S, M>, "schema">),
    schema,
    network: false,
    transport: {
      send: (transactions) => {
        if (!online) return void waitingUp.push([...transactions]);
        later(() => transport!.send(transactions));
      },
    },
  } as DatabaseClientOptions<S, M> & { readonly readOnly?: false } & RegisterCheck<S, M>);
  if (viewer !== undefined) db.$view.setSession({ viewer, claims: [], readOnly: viewer === null });
  const receive = (packet: SyncPacket) => {
    if (!online) return void waitingDown.push(packet);
    db.$receive(packet);
  };
  let first = true;
  transport = server.connect((packet) => {
    // The initial snapshot arrives at once, so the client starts with the server's rows.
    if (first) {
      first = false;
      return receive(packet);
    }
    later(() => receive(packet));
  });
  first = false;
  return {
    db,
    server,
    setOnline(next) {
      online = next;
      if (!next) return;
      for (const transactions of waitingUp.splice(0)) later(() => transport!.send(transactions));
      for (const packet of waitingDown.splice(0)) db.$receive(packet);
    },
  };
}
