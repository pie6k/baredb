import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { accessPlan, Replica } from "@clientdb/core";
import { indexedDb, LocalStorageError } from "@clientdb/client";
import { createSchema, model, t } from "@clientdb/schema";

it("keeps hidden fields, the viewer's tokens and the access plan across a reload from IndexedDB", async () => {
  const license = model({ name: t.string(), key: t.string().restricted() }, { load: "eager" });
  const schema = createSchema({ license });
  const plan = accessPlan({ license: { read: [{ atoms: [{ type: "global", kind: "admin" }] }], fields: { key: [{ atoms: [{ type: "global", kind: "customer" }] }] } } });
  const storage = indexedDb({ name: "restricted", indexedDB: new IDBFactory() })(schema);
  await storage.writeAll(
    [
      { model: "license", id: "hidden", row: ["hidden", "Seat", undefined], stamp: 1, hidden: ["key"] },
      { model: "license", id: "shown", row: ["shown", "Seat", "KEY"], stamp: 2 },
    ],
    { syncId: "2", tokens: ["admin|*", "customer|*"], plan },
  );
  const state = (await storage.load())!;
  expect(state.tokens).toEqual(["admin|*", "customer|*"]);
  const replica = new Replica(schema, { clientId: "c" });
  replica.load({ rows: state.rows, tokens: state.tokens, plan: state.plan, syncId: state.syncId, outbox: state.outbox });
  expect(replica.get("license", "hidden")!.data).toEqual(["hidden", "Seat", undefined]);
  expect(replica.get("license", "hidden")!.hidden).toEqual(["key"]);
  expect(replica.get("license", "shown")!.data).toEqual(["shown", "Seat", "KEY"]);
  replica.receive({ syncId: "3", actions: [{ type: "tokens", add: [], remove: ["customer|*"] }] });
  expect(replica.get("license", "shown")!.data).toEqual(["shown", "Seat", undefined]);
});

it("refetches models whose rows the client holds otherwise after its load mode changed", async () => {
  const customer = model({ name: t.string() }, { load: "eager" });
  const payment = model({ customer: t.belongsTo("customer", { inverse: "payments" }), amount: t.decimal() });
  const schema = createSchema({ customer, payment });
  const factory = new IDBFactory();
  const write = async (load: "schema" | "all") => {
    const storage = indexedDb({ name: "modes", indexedDB: factory })(schema, { load });
    await storage.writeAll(
      [
        { model: "customer", id: "c1", row: ["c1", "Olga"], stamp: 1 },
        { model: "payment", id: "p1", row: ["p1", "c1", "12.00"], stamp: 1 },
      ],
      { syncId: "1", tokens: [], plan: null },
    );
    await storage.close();
  };
  const staleAfter = async (load: "schema" | "all" | "lazy") => {
    const storage = indexedDb({ name: "modes", indexedDB: factory })(schema, { load });
    const state = await storage.load();
    await storage.close();
    return state!.staleModels;
  };
  await write("schema");
  // Some payments (a lazy model) were stored; a client that holds every payment must fetch them all.
  expect(await staleAfter("all")).toEqual(["payment"]);
  await write("all");
  expect(await staleAfter("all")).toEqual([]);
  expect(await staleAfter("lazy")).toEqual(["customer", "payment"]);
});

describe("IndexedDB that can't hang or block", () => {
  const note = model({ title: t.string() }, { load: "eager" });
  const schema = createSchema({ note });
  const row = (id: string, title: string) => ({ model: "note", id, row: [id, title], stamp: 1 });

  /** A factory whose next `open` never answers, as a database another tab keeps stuck does. */
  const hangingOnce = (inner: IDBFactory) => {
    let hang = true;
    return new Proxy(inner, {
      get(target, key) {
        if (key === "open") {
          return (name: string, version?: number) => {
            if (!hang) return target.open(name, version);
            hang = false;
            return {} as IDBOpenDBRequest;
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };

  it("resets a database that hangs on open, reports it, and loads nothing so the client downloads again", async () => {
    const factory = new IDBFactory();
    const seeded = indexedDb({ name: "hang", indexedDB: factory })(schema);
    await seeded.writeAll([row("n1", "Kept")], { syncId: "5", tokens: [], plan: null });
    await seeded.close();
    const reported: unknown[] = [];
    const storage = indexedDb({ name: "hang", indexedDB: hangingOnce(factory), timeoutMs: 50 })(schema, { load: "schema", report: (error) => reported.push(error) });
    expect(await storage.load()).toBeNull();
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBeInstanceOf(LocalStorageError);
    expect((reported[0] as Error).message).toBe('IndexedDB "hang" couldn\'t be read and was reset; the client downloads its data again');
    expect(((reported[0] as Error).cause as Error).message).toBe('IndexedDB "hang": opening took over 50 ms');
    // The reset database works again.
    await storage.writeAll([row("n2", "Fresh")], { syncId: "6", tokens: [], plan: null });
    expect((await storage.load())!.rows.note!.map((stored) => stored[0])).toEqual(["n2"]);
  });

  it("resets a database it can't read", async () => {
    const factory = new IDBFactory();
    const seeded = indexedDb({ name: "broken", indexedDB: factory })(schema);
    await seeded.writeAll([row("n1", "Kept")], { syncId: "5", tokens: [], plan: null });
    // Meta from a build that wrote something else: no model hashes.
    const database = await seeded.database();
    const tx = database.transaction("meta", "readwrite");
    tx.objectStore("meta").put({ syncId: "5" }, "meta");
    await new Promise((resolve) => (tx.oncomplete = resolve));
    await seeded.close();
    const reported: unknown[] = [];
    const storage = indexedDb({ name: "broken", indexedDB: factory })(schema, { load: "schema", report: (error) => reported.push(error) });
    expect(await storage.load()).toBeNull();
    expect(reported).toHaveLength(1);
    expect(await storage.load()).toBeNull();
  });

  it("closes its connection when another tab deletes the database (signing out), and reopens on the next write", async () => {
    const factory = new IDBFactory();
    const storage = indexedDb({ name: "tabs", indexedDB: factory })(schema);
    await storage.writeAll([row("n1", "Mine")], { syncId: "1", tokens: [], plan: null });
    // The other tab's delete would wait for this connection forever without versionchange handling.
    await new Promise<void>((resolve, reject) => {
      const deleting = factory.deleteDatabase("tabs");
      deleting.onsuccess = () => resolve();
      deleting.onerror = () => reject(deleting.error);
      deleting.onblocked = () => reject(new Error("blocked by the open connection"));
    });
    await storage.write({ rows: [row("n2", "After")], syncId: "2", tokens: [], plan: null });
    expect((await storage.load())!.rows.note!.map((stored) => stored[0])).toEqual(["n2"]);
  });

  it("fails a write that hangs without blocking the writes after it", async () => {
    const factory = new IDBFactory();
    const storage = indexedDb({ name: "slow", indexedDB: hangingOnce(factory), timeoutMs: 50 })(schema);
    await expect(storage.write({ rows: [row("n1", "Lost")], syncId: "1", tokens: [], plan: null })).rejects.toThrow('IndexedDB "slow": opening took over 50 ms');
    await storage.write({ rows: [row("n2", "Saved")], syncId: "2", tokens: [], plan: null });
    expect((await storage.load())!.rows.note!.map((stored) => stored[0])).toEqual(["n2"]);
  });
});
