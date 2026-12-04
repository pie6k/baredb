import type { Pool } from "pg";
import type { AnySchema, ClaimInputs, Insert, ModelNames, Row, Update } from "@clientdb/schema";
import { generateId } from "@clientdb/schema";
import type { LoadMode, Operation } from "@clientdb/core";
import { createEngine, type EngineOptions, type SyncEngine } from "./engine";
import { connectClient, type ConnectedClient } from "./testing";

export { connectClient, type ConnectedClient } from "./testing";

/** Typed writes without permission checks; each resolves once connected test clients received the result. */
export type SystemWriter<S extends AnySchema> = {
  readonly [N in ModelNames<S>]: {
    create(data: Insert<S, N>): Promise<Row<S, N>>;
    update(id: string, data: Update<S, N>): Promise<void>;
    delete(id: string): Promise<void>;
  };
};

export interface TestEngine<S extends AnySchema> {
  readonly engine: SyncEngine<S>;
  /** The tenant this test's rows live in (unique per test on engine-owned tables). */
  readonly tenant: string;
  /** Connects a client as `viewer` (null: anonymous) and waits for its initial data. */
  connect(
    viewer: string | null,
    session?: {
      readonly claims?: ClaimInputs<S["claims"]>;
      readonly readOnly?: boolean;
      readonly forceSync?: boolean;
      /** The session's `load` (default `"all"`). */
      readonly sessionLoad?: LoadMode;
      /** The client's `load`. */
      readonly load?: LoadMode;
    },
  ): Promise<ConnectedClient<S>>;
  readonly system: SystemWriter<S>;
  /** Waits until every write has reached every connected client. */
  settled(): Promise<void>;
  /** Disconnects the clients and closes the engine. */
  close(): Promise<void>;
}

/**
 * An engine ready for a test: migrated and started, with a tenant of its own (on engine-owned tables) so tests
 * can share one database. Its writes and `connect()` resolve after fanout, so tests never wait by hand.
 *
 * ```ts
 * const testing = await testEngine({ schema, permissions, database: process.env.TEST_DATABASE_URL });
 * const bob = await testing.connect("bob");
 * await testing.system.teamMember.update("member-bob", { role: "admin" });
 * expect(bob.db.issue.count).toBe(2);
 * ```
 */
export async function testEngine<S extends AnySchema>(options: EngineOptions<S> & { readonly database: string | Pool; readonly tenant?: string }): Promise<TestEngine<S>> {
  const engine = createEngine(options);
  await engine.migrate();
  await engine.start();
  const tenant = options.tenant ?? (engine.tables.kind === "external" ? "default" : `test-${generateId()}`);
  const clients: ConnectedClient<S>[] = [];
  const write = async (op: Operation) => {
    await engine.systemWrite([op], { tenant });
    await engine.idle();
  };
  const system = new Proxy({} as SystemWriter<S>, {
    get(_target, model) {
      if (typeof model !== "string" || !engine.schema.meta[model]) return undefined;
      return {
        async create(data: Record<string, unknown>) {
          const id = (data.id as string | undefined) ?? generateId();
          await write({ type: "create", model, id, data: { ...data, id } });
          return { ...data, id };
        },
        update: (id: string, data: Record<string, unknown>) => write({ type: "update", model, id, data }),
        delete: (id: string) => write({ type: "delete", model, id }),
      };
    },
  });
  return {
    engine,
    tenant,
    system,
    async connect(viewer, session) {
      const client = await connectClient(engine, { viewer, tenant, ...session });
      clients.push(client);
      await engine.idle();
      return client;
    },
    settled: () => engine.idle(),
    async close() {
      for (const client of clients) client.disconnect();
      await engine.close();
    },
  };
}
