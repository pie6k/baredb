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

function setup() {
  const server = fakeServer();
  server.add(
    "customer",
    { id: "c1", name: "Ann", email: "ann@acme.com" },
    { id: "c2", name: "anna", email: "anna@acme.com" },
    { id: "c3", name: "Bob", email: "bob@other.org" },
    { id: "c4", name: "50%_off", email: "deal@acme.com" },
    { id: "c5", name: "Zed", email: "zed@acme.com" },
  );
  server.add("order", { id: "o1", customerId: "c1", total: 5 }, { id: "o2", customerId: "c2", total: 9 });
  const db = createDatabaseClient({
    schema: shopSchema,
    network: false,
    reactivity: testReactivity,
    loader: (loads) => server.loader(loads),
    query: (request) => server.query(request),
  });
  return { db, server };
}

describe("server queries on the client", () => {
  it("reads as loading until the server answers, then complete, with the server's rows as ordinary rows", async () => {
    const { db, server } = setup();
    const search = db.customer.query({ where: { email: { endsWith: "@acme.com" } }, orderBy: ["name", "asc"], limit: 2 });
    expect(search.status).toBe("loading");
    expect(search.isLoading).toBe(true);
    expect(search.all).toEqual([]);
    await until(() => search.status === "complete");
    expect(server.queries).toEqual([{ model: "customer", where: [{ field: "email", op: "endsWith", value: "@acme.com" }], orderBy: ["name", "asc"], limit: 2, after: null }]);
    expect(search.all.map((row) => row.name)).toEqual(["50%_off", "Ann"]);
    expect(search.first?.name).toBe("50%_off");
    expect(search.last?.name).toBe("Ann");
    expect(search.count).toBe(2);
    expect(search.hasMore).toBe(true);
    expect(db.customer.get("c1")).toBe(search.all[1]);
    // The cascade came along: the customer's orders read complete without another load.
    expect(db.customer.get("c1")!.orders.status).toBe("complete");
    expect(db.customer.get("c1")!.orders.all.map((row) => row.total)).toEqual([5]);
    await tick();
    expect(server.loads).toEqual([]);
  });

  it("shows matching rows already on the device as partial, and merges the answer without duplicates", async () => {
    const { db } = setup();
    expect(db.customer.get("c2")).toBeUndefined();
    await until(() => db.customer.get("c2") !== undefined);
    const anns = db.customer.query({ where: { name: { contains: "ANN", mode: "insensitive" } }, orderBy: ["name", "desc"], limit: 5 });
    expect(anns.status).toBe("partial");
    expect(anns.all.map((row) => row.name)).toEqual(["anna"]);
    await anns.preload();
    expect(anns.status).toBe("complete");
    expect(anns.all.map((row) => row.name)).toEqual(["anna", "Ann"]);
    expect(db.$view.replica.tables.customer!.rows.size).toBe(2);
  });

  it("cuts the window at the last row the server sent, so rows it hasn't sent yet never show between pages", async () => {
    const { db } = setup();
    const page = db.customer.query({ orderBy: ["name", "asc"], limit: 2 });
    await page.preload();
    expect(page.all.map((row) => row.name)).toEqual(["50%_off", "Ann"]);
    // Bob is loaded separately; he sorts after the page, so he stays out until loadMore reaches him.
    void db.customer.get("c3");
    await until(() => db.customer.get("c3") !== undefined);
    expect(page.all.map((row) => row.name)).toEqual(["50%_off", "Ann"]);
    await page.loadMore();
    expect(page.all.map((row) => row.name)).toEqual(["50%_off", "Ann", "Bob", "Zed"]);
    await page.loadMore();
    expect(page.all.map((row) => row.name)).toEqual(["50%_off", "Ann", "Bob", "Zed", "anna"]);
    expect(page.hasMore).toBe(false);
  });

  it("stays live once complete: local edits join and leave it; server-side matches appear on refresh()", async () => {
    const { db, server } = setup();
    const search = db.customer.query({ where: { email: { endsWith: "@acme.com" } }, orderBy: ["name", "asc"], limit: 10 });
    const seen: string[][] = [];
    const stop = db.$reactivity.effect(() => {
      seen.push(search.all.map((row) => row.name));
    });
    await until(() => search.status === "complete");
    expect(seen.at(-1)).toEqual(["50%_off", "Ann", "Zed", "anna"]);
    db.customer.get("c1")!.email = "ann@other.org";
    expect(seen.at(-1)).toEqual(["50%_off", "Zed", "anna"]);
    db.customer.get("c1")!.email = "ann@acme.com";
    db.customer.create({ name: "Abe", email: "abe@acme.com" });
    expect(seen.at(-1)).toEqual(["50%_off", "Abe", "Ann", "Zed", "anna"]);

    server.add("customer", { id: "c6", name: "Amy", email: "amy@acme.com" });
    await tick();
    expect(seen.at(-1)).toEqual(["50%_off", "Abe", "Ann", "Zed", "anna"]);
    const requests = server.queries.length;
    await search.refresh();
    expect(server.queries.length).toBe(requests + 1);
    expect(seen.at(-1)).toEqual(["50%_off", "Abe", "Amy", "Ann", "Zed", "anna"]);
    stop();
  });

  it("is interned by spec: repeating a query is instant (complete) and revalidates when observed again", async () => {
    const { db, server } = setup();
    const options = { where: { name: { startsWith: "A" } }, limit: 5 } as const;
    const first = db.customer.query(options);
    await first.preload();
    expect(server.queries).toHaveLength(1);
    const again = db.customer.query({ where: { name: { startsWith: "A" } }, limit: 5 });
    expect(again).toBe(first);
    expect(again.status).toBe("complete");
    expect(again.all.map((row) => row.name)).toEqual(["Ann"]);
    const stop = db.$reactivity.effect(() => {
      void again.all;
    });
    await until(() => server.queries.length === 2);
    expect(again.status).toBe("complete");
    stop();
    expect(db.customer.query({ where: { name: { startsWith: "A" } }, limit: 6 })).not.toBe(first);
  });

  it("reads as partial (not loading forever) when the server fails, and asks again on preload()", async () => {
    const { db, server } = setup();
    server.fail(true);
    const search = db.customer.query({ where: { name: "Zed" }, limit: 1 });
    expect(search.status).toBe("loading");
    await until(() => search.status !== "loading");
    expect(search.status).toBe("partial");
    expect(server.queries).toHaveLength(1);
    void search.all;
    await tick();
    expect(server.queries).toHaveLength(1);
    await expect(search.loadMore()).rejects.toThrow("offline");
    server.fail(false);
    await search.preload();
    expect(search.status).toBe("complete");
    expect(search.all.map((row) => row.email)).toEqual(["zed@acme.com"]);
  });

  it("forgets its answer on $clear(), and asks again when read", async () => {
    const { db, server } = setup();
    const search = db.customer.query({ where: { name: "Zed" }, limit: 1 });
    await search.preload();
    await db.$clear();
    expect(db.customer.query({ where: { name: "Zed" }, limit: 1 }).status).toBe("loading");
    await until(() => db.customer.query({ where: { name: "Zed" }, limit: 1 }).status === "complete");
    expect(server.queries).toHaveLength(2);
  });

  it("validates the query on the client: fields, operators, order and limit", () => {
    const { db } = setup();
    // @ts-expect-error unknown field
    expect(() => db.customer.query({ where: { nickname: "x" }, limit: 1 })).toThrow('Unknown field "nickname" on customer');
    expect(() => db.order.query({ where: { total: { contains: "1" } as never }, limit: 1 })).toThrow('order.total (number) doesn\'t support "contains"');
    expect(() => db.customer.query({ limit: 0 })).toThrow("limit must be a positive integer");
    // @ts-expect-error unknown order field
    expect(() => db.customer.query({ orderBy: ["nickname", "asc"], limit: 1 })).toThrow('Unknown field "nickname" on customer');
  });

  it("without a server it reads the device's matches as partial and never loads", async () => {
    const db = createDatabaseClient({ schema: shopSchema, network: false, reactivity: testReactivity });
    db.$ingest("tag", [["t1", "red"], ["t2", "Reddish"], ["t3", "blue"]]);
    const red = db.tag.query({ where: { label: { startsWith: "red", mode: "insensitive" } }, orderBy: ["label", "asc"], limit: 5 });
    expect(red.status).toBe("partial");
    expect(red.all.map((row) => row.label)).toEqual(["Reddish", "red"]);
    await red.preload();
    expect(red.status).toBe("partial");
  });
});

describe("local where with text operators", () => {
  it("filters with contains / startsWith / endsWith (insensitive too) and ranges, incrementally", () => {
    const db = createDatabaseClient({ schema: shopSchema, network: false, reactivity: testReactivity });
    db.$ingest("tag", [["t1", "50%_off"], ["t2", "50 percent"], ["t3", "A_B"], ["t4", "AxB"]]);
    const literal = db.tag.where({ label: { contains: "%_" } });
    const underscore = db.tag.where({ label: { startsWith: "A_" } });
    const endsWith = db.tag.where({ label: { endsWith: "b", mode: "insensitive" } }).orderBy("label");
    const range = db.tag.where({ label: { gte: "A", lt: "B" } }).orderBy("label");
    const seen: string[][] = [];
    const stop = db.$reactivity.effect(() => {
      seen.push(endsWith.all.map((row) => row.label));
    });
    expect(literal.all.map((row) => row.label)).toEqual(["50%_off"]);
    expect(underscore.all.map((row) => row.label)).toEqual(["A_B"]);
    expect(seen.at(-1)).toEqual(["AxB", "A_B"].sort());
    expect(range.all.map((row) => row.label)).toEqual(["AxB", "A_B"].sort());
    db.tag.create({ label: "Web" });
    expect(seen.at(-1)).toEqual(["A_B", "AxB", "Web"]);
    expect(() => db.tag.where({ label: { contains: 1 as unknown as string } })).toThrow('"contains" on tag.label takes a string');
    stop();
  });
});
