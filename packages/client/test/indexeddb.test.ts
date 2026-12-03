import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import { accessPlan, Replica } from "@clientdb/core";
import { indexedDb } from "@clientdb/client";
import { createSchema, model, t } from "@clientdb/schema";

it("keeps hidden fields, the viewer's tokens and the access plan across a reload from IndexedDB", async () => {
  const license = model({ name: t.string(), key: t.string().restricted() }, { load: "eager" });
  const schema = createSchema({ license });
  const plan = accessPlan({ license: { read: [{ atoms: [{ t: "global", kind: "admin" }] }], fields: { key: [{ atoms: [{ t: "global", kind: "customer" }] }] } } });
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
