import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, expect, it } from "vitest";
import { compareFieldValues, rowMatcher, type LoadKey, type QueryClause, type QueryCondition, type QueryOrder, type QueryRequest, type QueryResult, clientHeaders } from "@clientdb/core";
import { createDatabaseClient } from "@clientdb/client";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { connectClient, createFetchHandler, createSession, defineModelRules, definePermissions, RequestError, type SyncEngine } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ name: t.string() });
const customer = model({ email: t.string().unique(), name: t.string(), revenue: t.number().nullable(), hidden: t.boolean() });
const order = model({ customer: t.belongsTo("customer", { inverse: "orders", eager: true }), total: t.number() });
const shopSchema = createSchema({ user, customer, order }, { viewer: "user" });

const shopPermissions = definePermissions(shopSchema, [
  defineModelRules(shopSchema, "user", { read: (_user, $) => $.authenticated }),
  defineModelRules(shopSchema, "customer", {
    read: (row, $) => $.and($.authenticated, $.not(row.hidden)),
    create: { when: (_row, $) => $.authenticated },
    update: { when: (_row, $) => $.authenticated, fields: ["email", "name", "revenue", "hidden"] },
    query: {
      fields: { email: ["is", "contains", "endsWith"], name: ["is", "contains", "startsWith", "endsWith", "gt", "lt"], revenue: ["gte", "lt", "in"] },
      maxLimit: 5,
    },
  }),
  defineModelRules(shopSchema, "order", { read: (_order, $) => $.authenticated }),
]);

const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema(JSON.parse(readFileSync(new URL("../../../spec/protocol.schema.json", import.meta.url), "utf8")), "protocol");
const check = (definition: string, value: unknown) => {
  const valid = ajv.validate(`protocol#/$defs/${definition}`, value);
  expect(valid, `${definition}: ${ajv.errorsText()} in ${JSON.stringify(value).slice(0, 300)}`).toBe(true);
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const seed = [
  { key: "ann", name: "Ann", email: "ann@acme.com", revenue: 100, hidden: false },
  { key: "anna", name: "anna", email: "anna@acme.com", revenue: 50, hidden: false },
  { key: "annabel", name: "ANNABEL", email: "annabel@other.org", revenue: null, hidden: false },
  { key: "deal", name: "50%_off", email: "deal@acme.com", revenue: 10, hidden: false },
  { key: "percent", name: "50 percent", email: "percent@acme.com", revenue: 20, hidden: false },
  { key: "underscore", name: "A_B", email: "ab@acme.com", revenue: null, hidden: false },
  { key: "letter", name: "AxB", email: "axb@acme.com", revenue: 30, hidden: false },
  { key: "secret", name: "Hidden Ann", email: "hidden@acme.com", revenue: 999, hidden: true },
  { key: "zed", name: "Zed", email: "zed@acme.com", revenue: 70, hidden: false },
] as const;

async function shop() {
  const env = await freshEngine(shopSchema, shopPermissions);
  cleanups.push(env.close);
  const viewer = generateId();
  const ids = Object.fromEntries(seed.map((row) => [row.key, generateId()])) as Record<(typeof seed)[number]["key"], string>;
  const orders = { first: generateId(), second: generateId(), anna: generateId() };
  await env.engine.systemWrite([
    { type: "create", model: "user", id: viewer, data: { id: viewer, name: "Viewer" } },
    ...seed.map(({ key, ...data }) => ({ type: "create" as const, model: "customer", id: ids[key], data: { id: ids[key], ...data } })),
    { type: "create", model: "order", id: orders.first, data: { id: orders.first, customerId: ids.ann, total: 5 } },
    { type: "create", model: "order", id: orders.second, data: { id: orders.second, customerId: ids.ann, total: 7 } },
    { type: "create", model: "order", id: orders.anna, data: { id: orders.anna, customerId: ids.anna, total: 9 } },
  ]);
  return { engine: env.engine, viewer, ids, orders };
}

const request = (where: QueryClause[], orderBy: QueryOrder | null, limit: number, after: QueryRequest["after"] = null): QueryRequest => {
  return { model: "customer", where, orderBy, limit, after };
};

/** Every page of a query, following cursors. */
async function allPages(engine: SyncEngine, viewer: string, where: QueryClause[], orderBy: QueryOrder | null, limit: number) {
  const ids: string[] = [];
  let after: QueryRequest["after"] = null;
  let pages = 0;
  do {
    const result: QueryResult = await engine.query(createSession(viewer), request(where, orderBy, limit, after));
    ids.push(...result.ids);
    after = result.cursor;
    pages++;
  } while (after && pages < 50);
  return ids;
}

/** The same query evaluated on the client's evaluator over the seeded rows the viewer may read. */
function locally(ids: Record<string, string>, where: QueryClause[], orderBy: QueryOrder | null) {
  const meta = shopSchema.meta.customer!;
  const matches = rowMatcher(meta, where);
  const rows = seed.filter((row) => !row.hidden).map((row) => ({ id: ids[row.key]!, data: meta.fieldNames.map((field) => (field === "id" ? ids[row.key] : (row as Record<string, unknown>)[field])) }));
  const field = orderBy ? meta.fieldIndex[orderBy[0]]! : 0;
  const kind = meta.fields[meta.fieldNames[field]!]!.kind;
  return rows
    .filter((row) => matches(row.data))
    .sort((left, right) => {
      const order = compareFieldValues(kind, left.data[field], right.data[field]);
      if (order !== 0 && orderBy) return orderBy[1] === "desc" ? -order : order;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    })
    .map((row) => row.id);
}

const covers = (covered: readonly LoadKey[], model: string, field: string | null, key: unknown) => covered.some((load) => load.model === model && load.field === field && load.key === key);

async function until(condition: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describePg("server queries", () => {
  it("answers pages in order with a keyset cursor, only rows the viewer may read, with their eager relations", async () => {
    const { engine, viewer, ids, orders } = await shop();
    const where: QueryCondition[] = [{ field: "name", op: "contains", value: "ann", mode: "insensitive" }];
    const first = await engine.query(createSession(viewer), request(where, ["name", "asc"], 2));
    check("QueryRequest", request(where, ["name", "asc"], 2, first.cursor));
    check("QueryRequest", request([{ or: [[{ field: "name", op: "is", value: "Ann" }], []] }], null, 2));
    check("QueryResult", first);
    expect(first.ids).toEqual([ids.annabel, ids.ann]);
    expect(first.cursor).toEqual({ value: "Ann", id: ids.ann });
    expect(covers(first.covered, "customer", "id", ids.ann)).toBe(true);
    expect(covers(first.covered, "order", "customerId", ids.ann)).toBe(true);
    const sent = first.actions.flatMap((action) => (action.type === "upsert" ? [`${action.model}:${action.id}`] : []));
    expect(sent).toEqual(expect.arrayContaining([`order:${orders.first}`, `order:${orders.second}`]));
    expect(sent).not.toContain(`order:${orders.anna}`);

    const second = await engine.query(createSession(viewer), request(where, ["name", "asc"], 2, first.cursor));
    check("QueryResult", second);
    expect(second.ids).toEqual([ids.anna]);
    expect(second.cursor).toBeNull();
    // "Hidden Ann" matches but its read rule hides it: it is neither returned nor counted.
    expect([...first.ids, ...second.ids]).not.toContain(ids.secret);
    expect(JSON.stringify([first, second])).not.toContain("Hidden Ann");
  });

  it("matches text, ranges and lists exactly like the client's evaluator, in every order, across pages", async () => {
    const { engine, viewer, ids } = await shop();
    const conditions: QueryClause[][] = [
      [],
      [{ or: [[{ field: "name", op: "contains", value: "ann", mode: "insensitive" }], [{ field: "email", op: "endsWith", value: "@other.org" }]] }],
      [{ or: [[{ field: "name", op: "startsWith", value: "A" }, { field: "revenue", op: "gte", value: 50 }], [{ field: "revenue", op: "in", value: [null] }]] }],
      [{ field: "email", op: "endsWith", value: "@acme.com" }, { or: [[{ field: "name", op: "contains", value: "%" }], [{ field: "name", op: "is", value: "Zed" }]] }],
      [{ or: [] }],
      [{ or: [[]] }],
      [{ field: "name", op: "contains", value: "ann" }],
      [{ field: "name", op: "contains", value: "ANN", mode: "insensitive" }],
      [{ field: "name", op: "startsWith", value: "50%" }],
      [{ field: "name", op: "contains", value: "_" }],
      [{ field: "name", op: "startsWith", value: "A_" }],
      [{ field: "name", op: "endsWith", value: "b", mode: "insensitive" }],
      [{ field: "name", op: "contains", value: "\\" }],
      [{ field: "email", op: "endsWith", value: "@acme.com" }],
      [{ field: "name", op: "gt", value: "B" }],
      [{ field: "name", op: "lt", value: "a" }],
      [{ field: "revenue", op: "gte", value: 30 }],
      [{ field: "revenue", op: "in", value: [10, null] }],
      [
        { field: "email", op: "contains", value: "a" },
        { field: "revenue", op: "lt", value: 60 },
      ],
    ];
    const orders: (QueryOrder | null)[] = [null, ["name", "asc"], ["name", "desc"], ["revenue", "asc"], ["revenue", "desc"], ["email", "desc"]];
    for (const where of conditions) {
      for (const orderBy of orders) {
        expect(await allPages(engine, viewer, where, orderBy, 2), JSON.stringify({ where, orderBy })).toEqual(locally(ids, where, orderBy));
      }
    }
  });

  it("refuses queries outside the model's query rules: 403 for models, fields and operators, 400 over maxLimit or malformed", async () => {
    const { engine, viewer } = await shop();
    const handler = createFetchHandler(engine, { session: () => ({ viewer }) });
    const post = async (body: unknown) => {
      const response = await handler(new Request("http://x/sync/query", { method: "POST", headers: { "content-type": "application/json", ...clientHeaders({ schema: engine.schema.id, clientId: "test-client" }) }, body: JSON.stringify(body) }));
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const ok = await post(request([{ field: "email", op: "is", value: "ann@acme.com" }], null, 5));
    expect(ok.status).toBe(200);
    expect(ok.body.ids).toHaveLength(1);

    expect(await post({ model: "order", where: [], orderBy: null, limit: 1, after: null })).toEqual({
      status: 403,
      body: { type: "error", code: "Forbidden", message: 'order can\'t be queried: add `query: { fields, maxLimit }` to defineModelRules(schema, "order", …)' },
    });
    expect(await post(request([{ field: "hidden", op: "is", value: true }], null, 5))).toMatchObject({ status: 403, body: { code: "Forbidden", message: expect.stringContaining("customer.hidden isn't queryable") } });
    expect(await post(request([{ field: "email", op: "startsWith", value: "a" }], null, 5))).toMatchObject({
      status: 403,
      body: { code: "Forbidden", message: '"startsWith" on customer.email isn\'t allowed: its query.fields allow "is", "contains", "endsWith"' },
    });
    expect(await post(request([], null, 6))).toMatchObject({ status: 400, body: { code: "BadRequest", message: "limit 6 is over customer's query.maxLimit (5)" } });
    expect(await post(request([{ field: "revenue", op: "gte", value: "a lot" }], null, 5))).toMatchObject({ status: 400, body: { code: "BadRequest" } });
    expect(await post(request([], ["name", "sideways" as "asc"], 5))).toMatchObject({ status: 400, body: { code: "BadRequest" } });
    // Every condition inside alternatives is held to the same rules.
    expect(await post(request([{ or: [[{ field: "email", op: "contains", value: "a" }], [{ field: "hidden", op: "is", value: false }]] }], null, 5))).toMatchObject({
      status: 403,
      body: { code: "Forbidden", message: expect.stringContaining("customer.hidden isn't queryable") },
    });
    expect(await post(request([{ or: [{ field: "email", op: "is", value: "a" }] } as never], null, 5))).toMatchObject({ status: 400, body: { code: "BadRequest" } });
    await expect(engine.query(createSession(viewer), request([{ field: "name", op: "contains", value: "a", mode: "insensitive" }], null, 0))).rejects.toThrow(RequestError);
  });

  it("over HTTP: the database client asks POST …/query and shows the answer; a refused query reads partial with the server's reason", async () => {
    const { engine, viewer, ids } = await shop();
    const handler = createFetchHandler(engine, { session: () => ({ viewer }) });
    const errors: string[] = [];
    const db = createDatabaseClient({
      schema: shopSchema,
      url: "http://app.test/api/sync",
      fetch: (input, init) => handler(new Request(input instanceof URL ? input : String(input), init)),
      onError: (error) => errors.push(error.message),
    });
    cleanups.push(() => db.$close());
    const search = db.customer.query({ where: { email: { endsWith: "@acme.com" } }, orderBy: ["revenue", "desc"], limit: 2 });
    expect(search.status).toBe("loading");
    await search.preload();
    expect(search.all.map((row) => row.id)).toEqual([ids.ann, ids.zed]);
    expect(search.hasMore).toBe(true);

    // "Name or email contains": one query, with alternatives.
    const either = db.customer.query({ where: { or: [{ name: { contains: "zed", mode: "insensitive" } }, { email: { endsWith: "@other.org" } }] }, orderBy: ["name", "asc"], limit: 5 });
    await either.preload();
    expect(either.all.map((row) => row.name)).toEqual(["ANNABEL", "Zed"]);
    expect(db.customer.where({ or: [{ name: "Zed" }, { name: "ANNABEL" }] }).count).toBe(2);

    const refused = db.customer.query({ where: { email: { startsWith: "ann" } }, limit: 2 });
    await expect(refused.preload()).rejects.toThrow('query failed: 403 Forbidden: "startsWith" on customer.email isn\'t allowed');
    expect(refused.status).toBe("partial");
    expect(errors).toEqual([]);
  });

  it("on the client: loading, then complete; pages merge with rows already on the device, without duplicates", async () => {
    const { engine, viewer, ids } = await shop();
    const client = await connectClient(engine, { viewer, schema: shopSchema });
    const { db } = client;
    const options = { where: { email: { endsWith: "@acme.com" } }, orderBy: ["name", "asc"], limit: 3 } as const;
    const search = db.customer.query(options);
    expect(search.status).toBe("loading");
    expect(search.isLoading).toBe(true);
    await search.preload();
    expect(search.status).toBe("complete");
    expect(search.all.map((row) => row.name)).toEqual(["50 percent", "50%_off", "A_B"]);
    expect(search.hasMore).toBe(true);
    await search.loadMore();
    expect(search.all.map((row) => row.name)).toEqual(["50 percent", "50%_off", "A_B", "Ann", "AxB", "Zed"]);
    // Search results bring their eager relations, complete.
    expect(db.customer.get(ids.ann)!.orders.status).toBe("complete");
    expect(db.customer.get(ids.ann)!.orders.count).toBe(2);
    await search.loadMore();
    expect(search.all.map((row) => row.name)).toEqual(["50 percent", "50%_off", "A_B", "Ann", "AxB", "Zed", "anna"]);
    expect(search.hasMore).toBe(false);
    expect(db.$view.replica.tables.customer!.rows.size).toBe(7);

    // The same query again is the same object, complete at once (and revalidated when observed).
    expect(db.customer.query(options)).toBe(search);
    expect(db.customer.query(options).status).toBe("complete");

    // Another query over rows already on the device shows them at once, as partial.
    const anns = db.customer.query({ where: { name: { contains: "nn" } }, limit: 5 });
    expect(anns.status).toBe("partial");
    expect(anns.all.map((row) => row.name).sort()).toEqual(["Ann", "anna"]);
    await anns.preload();
    expect(anns.status).toBe("complete");
    expect(anns.count).toBe(2);
    expect(db.$view.replica.tables.customer!.rows.size).toBe(7);
  });

  it("on the client: a complete query follows local edits; rows that start matching on the server appear on refresh()", async () => {
    const { engine, viewer, ids } = await shop();
    const { db } = await connectClient(engine, { viewer, schema: shopSchema });
    const search = db.customer.query({ where: { email: { endsWith: "@acme.com" } }, orderBy: ["name", "asc"], limit: 5 });
    const seen: string[][] = [];
    const stop = db.$reactivity.effect(() => {
      seen.push(search.all.map((row) => row.name));
    });
    await until(() => search.status === "complete");
    expect(seen.at(-1)).toEqual(["50 percent", "50%_off", "A_B", "Ann", "AxB"]);

    // Leaves when it stops matching, comes back when it matches again.
    db.customer.get(ids.ann)!.email = "ann@other.org";
    expect(seen.at(-1)).toEqual(["50 percent", "50%_off", "A_B", "AxB"]);
    db.customer.get(ids.ann)!.email = "ann@acme.com";
    expect(seen.at(-1)).toEqual(["50 percent", "50%_off", "A_B", "Ann", "AxB"]);
    // A row created here joins at its place.
    db.customer.create({ email: "new@acme.com", name: "Aa", revenue: 1, hidden: false });
    expect(seen.at(-1)).toEqual(["50 percent", "50%_off", "A_B", "Aa", "Ann"]);
    await db.$flush();

    const added = generateId();
    await engine.systemWrite([{ type: "create", model: "customer", id: added, data: { id: added, email: "abe@acme.com", name: "Abe", revenue: 3, hidden: false } }]);
    await engine.idle();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(seen.at(-1)).toEqual(["50 percent", "50%_off", "A_B", "Aa", "Ann"]);
    await search.refresh();
    expect(search.status).toBe("complete");
    expect(seen.at(-1)).toEqual(["50 percent", "50%_off", "A_B", "Aa", "Abe"]);
    await search.loadMore();
    expect(search.all.map((row) => row.name)).toEqual(["50 percent", "50%_off", "A_B", "Aa", "Abe", "Ann", "AxB", "Zed", "anna"]);
    expect(search.hasMore).toBe(false);
    stop();
  });
});
