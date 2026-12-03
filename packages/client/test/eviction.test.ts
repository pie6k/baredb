import { describe, expect, it } from "vitest";
import { createDatabaseClient } from "@clientdb/client";
import { fakeServer, shopSchema } from "./fakeServer";
import { testReactivity } from "./helpers";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(condition: () => boolean, timeoutMs = 2000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await tick();
  }
}

/** Customers c1…c4 with one order each; the client keeps at most `maxRows` rows. */
function setup(maxRows: number) {
  const server = fakeServer();
  for (const index of [1, 2, 3, 4]) {
    server.add("customer", { id: `c${index}`, name: `Customer ${index}`, email: `c${index}@acme.com` });
    server.add("order", { id: `o${index}`, customerId: `c${index}`, total: index });
  }
  const db = createDatabaseClient({
    schema: shopSchema,
    network: false,
    reactivity: testReactivity,
    eviction: { maxRows },
    loader: (loads) => server.loader(loads),
    query: (request) => server.query(request),
  });
  db.$ingest("tag", [["t1", "red"]]);
  const rows = () => db.$view.replica.rowCount;
  const has = (model: string, id: string) => db.$view.replica.tables[model]!.rows.has(id);
  const open = async (id: string) => {
    void db.customer.get(id);
    await until(() => db.customer.get(id) !== undefined);
    return db.customer.get(id)!;
  };
  return { db, server, rows, has, open };
}

describe("eviction", () => {
  it("drops the least recently used loads whole past maxRows; their collections read as not complete, then load again", async () => {
    const { db, server, rows, has, open } = setup(5);
    await open("c1");
    await open("c2");
    expect(rows()).toBe(5);
    // Reading c1 again makes c2 the least recently used.
    expect(db.customer.get("c1")!.orders.status).toBe("complete");
    await open("c3");
    expect(rows()).toBe(5);
    expect(has("customer", "c2") || has("order", "o2")).toBe(false);
    expect(has("customer", "c1") && has("order", "o1") && has("customer", "c3") && has("order", "o3")).toBe(true);
    // Eager rows stay.
    expect(has("tag", "t1")).toBe(true);

    const orders = db.order.where({ customerId: "c2" });
    expect(orders.status).toBe("partial");
    expect(orders.count).toBe(0);
    expect(orders.status).toBe("loading");
    await until(() => orders.status === "complete");
    expect(orders.all.map((row) => row.total)).toEqual([2]);
    expect(server.loads.at(-1)).toEqual([{ model: "order", field: "customerId", key: "c2" }]);
  });

  it("keeps loads something observes", async () => {
    const { db, has, open } = setup(5);
    await open("c1");
    const totals: number[][] = [];
    const stop = db.$reactivity.effect(() => {
      totals.push(db.order.where({ customerId: "c1" }).all.map((row) => row.total));
    });
    await open("c2");
    await open("c3");
    expect(has("order", "o1")).toBe(true);
    expect(has("customer", "c2")).toBe(false);
    expect(totals.at(-1)).toEqual([1]);
    stop();
    await open("c4");
    expect(has("order", "o1")).toBe(false);
  });

  it("keeps the loads holding a row observed through get(id), whichever load brought it", async () => {
    const { db, has, open } = setup(5);
    await open("c1");
    const totals: (number | undefined)[] = [];
    const stop = db.$reactivity.effect(() => {
      totals.push(db.order.get("o1")?.total);
    });
    await open("c2");
    await open("c3");
    await open("c4");
    expect(has("order", "o1") && has("customer", "c1")).toBe(true);
    expect(has("customer", "c2")).toBe(false);
    expect(totals).toEqual([1]);
    stop();
    await open("c2");
    expect(has("order", "o1")).toBe(false);
  });

  it("keeps the loads holding a row whose fields alone are observed", async () => {
    const { db, has, open } = setup(5);
    const order = (await open("c1")).orders.all[0]!;
    const totals: number[] = [];
    const stop = db.$reactivity.effect(() => void totals.push(order.total));
    await open("c2");
    await open("c3");
    expect(has("order", "o1")).toBe(true);
    expect(order.isDeleted).toBe(false);
    expect(totals).toEqual([1]);
    stop();
    await open("c4");
    expect(has("order", "o1")).toBe(false);
  });

  it("a read through get(id) marks the load that brought the row as used, whichever load it was", async () => {
    const { db, has, open } = setup(5);
    await open("c1");
    await open("c2");
    // o1 came with c1's load (its eager children): reading it makes c2 the least recently used.
    expect(db.order.get("o1")!.total).toBe(1);
    await open("c3");
    expect(has("customer", "c1") && has("order", "o1")).toBe(true);
    expect(has("customer", "c2")).toBe(false);
  });

  it("discards answers to loads and query pages requested before the local data was cleared", async () => {
    const { db, server, has } = setup(100);
    const search = db.customer.query({ where: { email: { endsWith: "@acme.com" } }, limit: 2 });
    const release = server.hold();
    void db.customer.get("c3");
    const preloading = search.preload();
    await until(() => server.loads.length === 1 && server.queries.length === 1);
    db.$view.clear();
    release();
    await preloading;
    expect(has("customer", "c1") || has("customer", "c3")).toBe(false);
    expect(search.status).not.toBe("complete");
    await search.preload();
    expect(search.status).toBe("complete");
    expect(search.all.map((row) => row.id)).toEqual(["c1", "c2"]);
  });

  it("keeps rows with unsent writes or drafts, dropping the rest of their load", async () => {
    const { db, has, open } = setup(5);
    const first = await open("c1");
    first.orders.first!.total = 100;
    const edited = db.$view.replica.tables.order!.rows.get("o1")!;
    expect(edited.transactions || edited.draft).toBeTruthy();
    await open("c2");
    await open("c3");
    expect(has("customer", "c1")).toBe(false);
    expect(has("order", "o1")).toBe(true);
    expect(db.order.get("o1")!.total).toBe(100);
  });

  it("drops a server query's pages as one load: it reads as loading again and asks again; an observed one stays", async () => {
    const { db, server, has, open } = setup(6);
    const search = db.customer.query({ where: { email: { endsWith: "@acme.com" } }, orderBy: ["name", "asc"], limit: 2 });
    await search.preload();
    expect(search.all.map((row) => row.id)).toEqual(["c1", "c2"]);
    await open("c3");
    await open("c4");
    expect(has("customer", "c1") || has("customer", "c2")).toBe(false);
    // Not complete any more: the matching rows still on the device show, as partial, while it asks again.
    expect(search.status).toBe("partial");
    expect(search.all.map((row) => row.id)).toEqual(["c3", "c4"]);
    await until(() => search.status === "complete");
    expect(server.queries).toHaveLength(2);
    expect(search.all.map((row) => row.id)).toEqual(["c1", "c2"]);

    const stop = db.$reactivity.effect(() => {
      void search.all;
    });
    await until(() => server.queries.length === 3);
    await tick();
    await open("c3");
    await open("c4");
    expect(has("customer", "c1") && has("customer", "c2")).toBe(true);
    expect(search.status).toBe("complete");
    stop();
  });
});
