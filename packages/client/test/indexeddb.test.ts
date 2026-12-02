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
