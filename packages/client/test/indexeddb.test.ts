import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import { Replica } from "@clientdb/core";
import { indexedDb } from "@clientdb/client";
import { createSchema, model, t } from "@clientdb/schema";

it("keeps restricted fields hidden across a reload from IndexedDB", async () => {
  const license = model({ name: t.string(), key: t.string().restricted() }, { load: "eager" });
  const schema = createSchema({ license });
  const storage = indexedDb({ name: "restricted", indexedDB: new IDBFactory() })(schema);
  await storage.writeAll(
    [
      { model: "license", id: "hidden", row: ["hidden", "Seat", undefined], revision: 1, groups: ["admin|t"], fieldGroups: {} },
      { model: "license", id: "shown", row: ["shown", "Seat", "KEY"], revision: 1, groups: ["admin|t"], fieldGroups: { key: ["customer|u"] } },
    ],
    { syncId: "1", groups: ["admin|t", "customer|u"] },
  );
  const state = (await storage.load())!;
  const replica = new Replica(schema, { clientId: "c" });
  replica.load({ rows: state.rows, groups: state.groups, syncId: state.syncId, outbox: state.outbox });
  expect(replica.get("license", "hidden")!.data).toEqual(["hidden", "Seat", undefined]);
  expect(replica.get("license", "shown")!.data).toEqual(["shown", "Seat", "KEY"]);
  replica.receive({ syncId: null, actions: [{ type: "groups", add: [], remove: ["customer|u"] }] });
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
        { model: "customer", id: "c1", row: ["c1", "Olga"], revision: 1, groups: null },
        { model: "payment", id: "p1", row: ["p1", "c1", "12.00"], revision: 1, groups: null },
      ],
      { syncId: "1", groups: [] },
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
