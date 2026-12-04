import { afterEach, expect, it, vi } from "vitest";
import { clientHeaders } from "@clientdb/core";
import type { LoadKey, SyncAction } from "@clientdb/core";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { type BootstrapMessage, connectClient, createFetchHandler, createSession, defineModelRules, definePermissions, type SyncEngine } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

const user = model({ email: t.string().unique(), name: t.string() });
const team = model({ name: t.string() });
const membership = model({
  user: t.belongsTo("user", { inverse: "memberships", eager: true }),
  team: t.belongsTo("team", { inverse: "memberships" }),
  role: t.string(),
});
const subscription = model({ user: t.belongsTo("user", { inverse: "subscriptions", eager: true }), plan: t.string() });
const license = model({ subscription: t.belongsTo("subscription", { inverse: "licenses", eager: true }), seat: t.string() });
const device = model({ license: t.belongsTo("license", { inverse: "devices", eager: true }), name: t.string() });
const payment = model({ user: t.belongsTo("user", { inverse: "payments", eager: true }), amount: t.number(), secret: t.boolean() });
const refund = model({ payment: t.belongsTo("payment", { inverse: "refunds", eager: true }), amount: t.number() });
const folder = model({
  owner: t.belongsTo("user", { inverse: "folders", eager: true }),
  parent: t.belongsTo("folder", { inverse: "children", eager: true }).nullable(),
  name: t.string(),
});
const accountSchema = createSchema({ user, team, membership, subscription, license, device, payment, refund, folder });

const accountPermissions = definePermissions(accountSchema, [
  defineModelRules(accountSchema, "user", { read: (_row, $) => $.authenticated }),
  defineModelRules(accountSchema, "team", { read: (_row, $) => $.authenticated }),
  defineModelRules(accountSchema, "membership", { read: (_row, $) => $.authenticated }),
  defineModelRules(accountSchema, "subscription", { read: (_row, $) => $.authenticated }),
  defineModelRules(accountSchema, "license", { read: (_row, $) => $.authenticated }),
  defineModelRules(accountSchema, "device", { read: (_row, $) => $.authenticated }),
  defineModelRules(accountSchema, "payment", { read: (row, $) => $.and($.authenticated, $.not(row.secret)) }),
  defineModelRules(accountSchema, "refund", { read: (_row, $) => $.authenticated }),
  defineModelRules(accountSchema, "folder", { read: (_row, $) => $.authenticated }),
]);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ids = (actions: readonly SyncAction[], model: string) => actions.flatMap((action) => (action.type === "upsert" && action.model === model ? [action.id] : [])).sort();
const covers = (covered: readonly LoadKey[], model: string, field: string | null, key: unknown) => covered.some((load) => load.model === model && load.field === field && load.key === key);

/** Ann and Bob, in creation order (ids sort in that order). */
async function accounts(extra: { cascadeRowLimit?: number } = {}) {
  const env = await freshEngine(accountSchema, accountPermissions, extra);
  cleanups.push(env.close);
  const id = () => generateId();
  const rows = {
    ann: id(),
    bob: id(),
    team: id(),
    annMembership: id(),
    bobMembership: id(),
    s1: id(),
    s2: id(),
    l1: id(),
    l2: id(),
    l3: id(),
    d1: id(),
    d2: id(),
    p1: id(),
    p2: id(),
    r1: id(),
    r2: id(),
    f1: id(),
    f2: id(),
    f3: id(),
    bobSubscription: id(),
  };
  const create = (model: string, data: Record<string, unknown>) => ({ type: "create" as const, model, id: data.id as string, data });
  return { engine: env.engine, rows, create, pool: env.pool };
}

async function seedAccounts(engine: SyncEngine, rows: Awaited<ReturnType<typeof accounts>>["rows"], create: Awaited<ReturnType<typeof accounts>>["create"]) {
  await engine.systemWrite([
    create("user", { id: rows.ann, email: "ann@example.com", name: "Ann" }),
    create("user", { id: rows.bob, email: "bob@example.com", name: "Bob" }),
    create("team", { id: rows.team, name: "Studio" }),
    create("membership", { id: rows.annMembership, userId: rows.ann, teamId: rows.team, role: "owner" }),
    create("membership", { id: rows.bobMembership, userId: rows.bob, teamId: rows.team, role: "member" }),
    create("subscription", { id: rows.s1, userId: rows.ann, plan: "pro" }),
    create("subscription", { id: rows.bobSubscription, userId: rows.bob, plan: "free" }),
    create("license", { id: rows.l1, subscriptionId: rows.s1, seat: "one" }),
    create("license", { id: rows.l2, subscriptionId: rows.s1, seat: "two" }),
    create("device", { id: rows.d1, licenseId: rows.l1, name: "laptop" }),
    create("device", { id: rows.d2, licenseId: rows.l2, name: "phone" }),
    create("payment", { id: rows.p1, userId: rows.ann, amount: 49, secret: false }),
    create("payment", { id: rows.p2, userId: rows.ann, amount: 99, secret: true }),
    create("refund", { id: rows.r1, paymentId: rows.p1, amount: 10 }),
    create("refund", { id: rows.r2, paymentId: rows.p2, amount: 20 }),
    create("folder", { id: rows.f1, ownerId: rows.ann, parentId: null, name: "Home" }),
    create("folder", { id: rows.f2, ownerId: rows.ann, parentId: rows.f1, name: "Docs" }),
    create("folder", { id: rows.f3, ownerId: rows.bob, parentId: rows.f1, name: "Bob's, inside Ann's" }),
  ]);
}

describePg("eager-relation cascades", () => {
  it("a lazy load by a unique field brings the eager relations down the tree, in the same response", async () => {
    const { engine, rows, create } = await accounts();
    await seedAccounts(engine, rows, create);
    const { actions, covered } = await engine.partial(createSession(rows.bob), "user", "email", "ann@example.com");

    expect(ids(actions, "user")).toEqual([rows.ann]);
    expect(ids(actions, "membership")).toEqual([rows.annMembership]);
    expect(ids(actions, "subscription")).toEqual([rows.s1]);
    expect(ids(actions, "license")).toEqual([rows.l1, rows.l2]);
    expect(ids(actions, "device")).toEqual([rows.d1, rows.d2]);
    expect(ids(actions, "payment")).toEqual([rows.p1]);
    expect(ids(actions, "refund")).toEqual([rows.r1]);

    expect(covers(covered, "user", "email", "ann@example.com")).toBe(true);
    expect(covers(covered, "membership", "userId", rows.ann)).toBe(true);
    expect(covers(covered, "subscription", "userId", rows.ann)).toBe(true);
    expect(covers(covered, "license", "subscriptionId", rows.s1)).toBe(true);
    expect(covers(covered, "device", "licenseId", rows.l1)).toBe(true);
    expect(covers(covered, "device", "licenseId", rows.l2)).toBe(true);
    expect(covers(covered, "payment", "userId", rows.ann)).toBe(true);
    expect(covers(covered, "refund", "paymentId", rows.p1)).toBe(true);
  });

  it("brings the rows cascaded children point at as parents, without their own cascade", async () => {
    const { engine, rows, create } = await accounts();
    await seedAccounts(engine, rows, create);
    const { actions, covered } = await engine.partial(createSession(rows.ann), "user", "id", rows.ann);
    expect(ids(actions, "team")).toEqual([rows.team]);
    // The team's other memberships aren't under Ann.
    expect(ids(actions, "membership")).toEqual([rows.annMembership]);
    expect(covers(covered, "membership", "teamId", rows.team)).toBe(false);
  });

  it("stops at a model already on its path", async () => {
    const { engine, rows, create } = await accounts();
    await seedAccounts(engine, rows, create);
    const { actions, covered } = await engine.partial(createSession(rows.ann), "user", "id", rows.ann);
    // Ann's folders come through folder.owner; folder.parent leads back to folder, so Bob's folder inside Ann's doesn't.
    expect(ids(actions, "folder")).toEqual([rows.f1, rows.f2]);
    expect(covers(covered, "folder", "ownerId", rows.ann)).toBe(true);
    expect(covers(covered, "folder", "parentId", rows.f1)).toBe(false);
  });

  it("applies read rules to every cascaded row: children of a row the viewer can't read don't come", async () => {
    const { engine, rows, create } = await accounts();
    await seedAccounts(engine, rows, create);
    const { actions, covered } = await engine.partial(createSession(rows.ann), "user", "id", rows.ann);
    expect(ids(actions, "payment")).toEqual([rows.p1]);
    expect(ids(actions, "refund")).toEqual([rows.r1]);
    expect(covers(covered, "refund", "paymentId", rows.p2)).toBe(false);
  });

  it("stops at the row limit and leaves out the load keys it didn't deliver completely", async () => {
    const { engine, rows, create } = await accounts({ cascadeRowLimit: 4 });
    await engine.systemWrite([
      create("user", { id: rows.ann, email: "ann@example.com", name: "Ann" }),
      create("subscription", { id: rows.s1, userId: rows.ann, plan: "pro" }),
      create("subscription", { id: rows.s2, userId: rows.ann, plan: "team" }),
      create("license", { id: rows.l1, subscriptionId: rows.s1, seat: "one" }),
      create("license", { id: rows.l2, subscriptionId: rows.s2, seat: "two" }),
      create("license", { id: rows.l3, subscriptionId: rows.s2, seat: "three" }),
      create("payment", { id: rows.p1, userId: rows.ann, amount: 49, secret: false }),
    ]);
    const { actions, covered } = await engine.partial(createSession(rows.ann), "user", "email", "ann@example.com");
    // Two subscriptions, then two of the three licenses (ordered by subscription): s1's whole, s2's cut.
    expect(ids(actions, "subscription")).toEqual([rows.s1, rows.s2]);
    expect(ids(actions, "license")).toHaveLength(2);
    expect(ids(actions, "license")).toContain(rows.l1);
    expect(actions).toHaveLength(5);
    expect(covers(covered, "user", "email", "ann@example.com")).toBe(true);
    expect(covers(covered, "subscription", "userId", rows.ann)).toBe(true);
    expect(covers(covered, "license", "subscriptionId", rows.s1)).toBe(true);
    expect(covers(covered, "license", "subscriptionId", rows.s2)).toBe(false);
    expect(covers(covered, "payment", "userId", rows.ann)).toBe(false);

    // A client loads what was cut when it is read.
    const client = await connectClient(engine, { viewer: rows.ann, schema: accountSchema });
    await client.db.user.where({ email: "ann@example.com" }).preload();
    const ann = client.db.user.get(rows.ann)!;
    expect(ann.subscriptions.status).toBe("complete");
    expect(client.db.subscription.get(rows.s1)!.licenses.status).toBe("complete");
    const cut = client.db.subscription.get(rows.s2)!.licenses;
    expect(cut.status).toBe("partial");
    await cut.preload();
    expect(cut.count).toBe(2);
    expect(ann.payments.status).toBe("partial");
  });

  it("marks everything the cascade delivered complete on the client, so reading it fetches nothing", async () => {
    const { engine, rows, create } = await accounts();
    await seedAccounts(engine, rows, create);
    // Group changes arriving while the load is in flight would rightly make the client ask again.
    await engine.idle();
    const partialMany = vi.spyOn(engine, "partialMany");
    const client = await connectClient(engine, { viewer: rows.ann, schema: accountSchema });
    const byEmail = client.db.user.where({ email: "ann@example.com" });
    await byEmail.preload();
    expect(partialMany).toHaveBeenCalledTimes(1);
    const ann = byEmail.first!;
    expect(ann.memberships.status).toBe("complete");
    expect(ann.subscriptions.status).toBe("complete");
    expect(ann.payments.status).toBe("complete");
    expect(ann.payments.count).toBe(1);
    const pro = ann.subscriptions.first!;
    expect(pro.licenses.status).toBe("complete");
    expect(pro.licenses.all.map((entry) => entry.devices.status)).toEqual(["complete", "complete"]);
    expect(ann.payments.first!.refunds.status).toBe("complete");
    expect(client.db.team.get(rows.team)?.name).toBe("Studio");
    expect(client.db.folder.get(rows.f1)!.children.status).toBe("partial");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(partialMany).toHaveBeenCalledTimes(1);
  });

  it("answers POST /partial with the cascade and its load keys, and loads whole models with one too", async () => {
    const { engine, rows, create } = await accounts();
    await seedAccounts(engine, rows, create);
    const handler = createFetchHandler(engine, { session: () => ({ viewer: rows.ann }) });
    const response = await handler(new Request("http://x/sync/partial", { method: "POST", headers: { "content-type": "application/json", ...clientHeaders({ schema: engine.schema.id, clientId: "test-client" }) }, body: JSON.stringify({ loads: [{ model: "subscription", field: null, key: null }] }) }));
    const result = (await response.json()) as { actions: SyncAction[]; covered: LoadKey[] };
    expect(ids(result.actions, "subscription")).toEqual([rows.s1, rows.bobSubscription].sort());
    expect(ids(result.actions, "license")).toEqual([rows.l1, rows.l2]);
    expect(ids(result.actions, "device")).toEqual([rows.d1, rows.d2]);
    expect(covers(result.covered, "subscription", null, null)).toBe(true);
    expect(covers(result.covered, "license", "subscriptionId", rows.bobSubscription)).toBe(true);
    // Every row brings the parents it points at.
    expect(ids(result.actions, "user")).toEqual([rows.ann, rows.bob].sort());
  });

  it("a lazy client keeps only rows it loaded: unrequested upserts are ignored, held rows update, deletes apply", async () => {
    const { engine, rows, create } = await accounts();
    await seedAccounts(engine, rows, create);
    const client = await connectClient(engine, { viewer: rows.ann, schema: accountSchema, load: "lazy" });
    await client.db.user.where({ email: "ann@example.com" }).preload();
    expect(client.db.subscription.get(rows.s1)?.plan).toBe("pro");
    const later = generateId();
    const annNew = generateId();
    await engine.systemWrite([
      create("subscription", { id: later, userId: rows.bob, plan: "trial" }),
      create("subscription", { id: annNew, userId: rows.ann, plan: "extra" }),
      { type: "update", model: "user", id: rows.ann, data: { name: "Ann B." } },
      { type: "update", model: "user", id: rows.bob, data: { name: "Robert" } },
      { type: "delete", model: "device", id: rows.d1 },
    ]);
    await engine.idle();
    await until(() => client.db.user.get(rows.ann)?.name === "Ann B.");
    expect(client.db.$view.replica.tables.subscription!.rows.has(later)).toBe(false);
    expect(client.db.$view.replica.tables.user!.rows.has(rows.bob)).toBe(false);
    expect(client.db.subscription.get(annNew)?.plan).toBe("extra");
    expect(client.db.device.get(rows.d1)).toBeUndefined();
  });
});

/* ------------------------------------------------------------------------------------------------
 * Bootstraps
 * ---------------------------------------------------------------------------------------------- */

const workspace = model({ name: t.string() }, { load: "eager" });
const setting = model({ workspace: t.belongsTo("workspace", { inverse: "settings", eager: true }), key: t.string() }, { load: "eager" });
const label = model({ name: t.string() });
const project = model({ workspace: t.belongsTo("workspace", { inverse: "projects", eager: true }), name: t.string() });
const task = model({ project: t.belongsTo("project", { inverse: "tasks", eager: true }), label: t.belongsTo("label", { inverse: "tasks" }).nullable(), title: t.string() });
const member = model({ name: t.string() });
const workSchema = createSchema({ user: member, workspace, setting, label, project, task });
const workPermissions = definePermissions(workSchema, [
  defineModelRules(workSchema, "user", { read: (_row, $) => $.authenticated }),
  defineModelRules(workSchema, "workspace", { read: (_row, $) => $.authenticated }),
  defineModelRules(workSchema, "setting", { read: (_row, $) => $.authenticated }),
  defineModelRules(workSchema, "label", { read: (_row, $) => $.authenticated }),
  defineModelRules(workSchema, "project", { read: (_row, $) => $.authenticated }),
  defineModelRules(workSchema, "task", { read: (_row, $) => $.authenticated }),
]);

async function workspaces(extra: { bootstrapRowWarning?: number | false } = {}) {
  const env = await freshEngine(workSchema, workPermissions, extra);
  cleanups.push(env.close);
  const rows = { ann: generateId(), bob: generateId(), workspace: generateId(), setting: generateId(), label: generateId(), project: generateId(), t1: generateId(), t2: generateId() };
  await env.engine.systemWrite([
    { type: "create", model: "user", id: rows.ann, data: { id: rows.ann, name: "Ann" } },
    { type: "create", model: "user", id: rows.bob, data: { id: rows.bob, name: "Bob" } },
    { type: "create", model: "workspace", id: rows.workspace, data: { id: rows.workspace, name: "Acme" } },
    { type: "create", model: "setting", id: rows.setting, data: { id: rows.setting, workspaceId: rows.workspace, key: "theme" } },
    { type: "create", model: "label", id: rows.label, data: { id: rows.label, name: "bug" } },
    { type: "create", model: "project", id: rows.project, data: { id: rows.project, workspaceId: rows.workspace, name: "Site" } },
    { type: "create", model: "task", id: rows.t1, data: { id: rows.t1, projectId: rows.project, labelId: rows.label, title: "One" } },
    { type: "create", model: "task", id: rows.t2, data: { id: rows.t2, projectId: rows.project, labelId: null, title: "Two" } },
  ]);
  return { engine: env.engine, rows };
}

async function bootstrapOf(engine: SyncEngine, viewer: string, options: Parameters<SyncEngine["bootstrap"]>[1] = {}) {
  const messages: BootstrapMessage[] = [];
  for await (const message of engine.bootstrap(createSession(viewer), options)) messages.push(message);
  const rows = (model: string) => messages.flatMap((message) => (message.type === "rows" && message.model === model ? message.rows.map((row) => row[0] as string) : [])).sort();
  const covered = messages.flatMap((message) => (message.type === "covered" ? message.covered : []));
  return { messages, rows, covered };
}

describePg("bootstraps with eager relations", () => {
  it("brings lazy children of eager rows (and theirs) with the bootstrap, and marks them complete", async () => {
    const { engine, rows } = await workspaces();
    const { messages, rows: sent, covered } = await bootstrapOf(engine, rows.ann);
    expect(sent("workspace")).toEqual([rows.workspace]);
    expect(sent("setting")).toEqual([rows.setting]);
    expect(sent("project")).toEqual([rows.project]);
    expect(sent("task")).toEqual([rows.t1, rows.t2].sort());
    expect(sent("label")).toEqual([rows.label]);
    expect(covers(covered, "project", "workspaceId", rows.workspace)).toBe(true);
    expect(covers(covered, "task", "projectId", rows.project)).toBe(true);
    // An eager child is sent whole with the eager models, not again by the cascade.
    expect(messages.filter((message) => message.type === "rows" && message.model === "setting")).toHaveLength(1);
    expect(messages.at(-1)).toEqual({ type: "end" });

    // A live connection's first snapshot carries the same cascade.
    const client = await connectClient(engine, { viewer: rows.ann, schema: workSchema });
    expect(client.db.workspace.get(rows.workspace)!.projects.status).toBe("complete");
    expect(client.db.$view.replica.tables.task!.rows.size).toBe(2);
  });

  it("over HTTP: a client gets the cascade with its bootstrap; ?load=lazy sends only the session's meta", async () => {
    const { engine, rows } = await workspaces();
    const handler = createFetchHandler(engine, { session: () => ({ viewer: rows.ann }) });
    const lines = async (url: string) => (await (await handler(new Request(url, { headers: { ...clientHeaders({ schema: engine.schema.id, clientId: "test-client" }) } }))).text()).trim().split("\n").map((line) => JSON.parse(line) as BootstrapMessage);
    const full = await lines("http://x/sync/bootstrap");
    expect(full.some((message) => message.type === "rows" && message.model === "task")).toBe(true);
    expect(full.some((message) => message.type === "covered")).toBe(true);
    const lazy = await lines("http://x/sync/bootstrap?load=lazy");
    expect(lazy.map((message) => message.type)).toEqual(["meta", "end"]);
    expect(lazy[0]).toMatchObject({ type: "meta", viewer: { model: "user", id: rows.ann } });
  });

  it("a lazy client skips the eager rows and ignores their upserts until it loads them", async () => {
    const { engine, rows } = await workspaces();
    const client = await connectClient(engine, { viewer: rows.ann, schema: workSchema, load: "lazy" });
    expect(client.db.$view.replica.tables.workspace!.rows.size).toBe(0);
    const other = generateId();
    await engine.systemWrite([{ type: "create", model: "workspace", id: other, data: { id: other, name: "Other" } }]);
    await engine.idle();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.db.$view.replica.tables.workspace!.rows.size).toBe(0);
    expect(client.db.workspace.get(rows.workspace)).toBeUndefined();
    await until(() => client.db.workspace.get(rows.workspace) !== undefined);
    expect(client.db.workspace.get(rows.workspace)?.name).toBe("Acme");
    expect(client.db.workspace.get(rows.workspace)!.projects.status).toBe("complete");
    expect(client.db.$view.replica.tables.workspace!.rows.has(other)).toBe(false);
  });

  it("warns once per viewer when a bootstrap sends more rows than bootstrapRowWarning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { engine, rows } = await workspaces({ bootstrapRowWarning: 4 });
    await bootstrapOf(engine, rows.ann);
    await bootstrapOf(engine, rows.ann);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toBe(
      `clientdb: a bootstrap for viewer ${rows.ann} sent 6 eager rows (task: 2, workspace: 1, setting: 1, project: 1, label: 1). Make large models lazy, or raise bootstrapRowWarning.`,
    );
    await bootstrapOf(engine, rows.bob);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("doesn't warn with bootstrapRowWarning: false, nor below the default of 20,000 rows", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const quiet = await workspaces({ bootstrapRowWarning: false });
    await bootstrapOf(quiet.engine, quiet.rows.ann);
    const defaults = await workspaces();
    await bootstrapOf(defaults.engine, defaults.rows.ann);
    expect(warn).not.toHaveBeenCalled();
  });
});

async function until(condition: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
