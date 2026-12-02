import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { generateId, model, schema, t } from "@clientdb/schema";
import { compileAccess, connectClient, defineModelRules, definePermissions, defineRule, MemoryData, Router, RuleInterpreter } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

/** A small domain exercising deny groups (blocked users) and an explicit group (auditors). */
const user = model("user", { id: t.id(), name: t.string(), auditor: t.boolean().default(false) });
const team = model("team", { id: t.id(), name: t.string() });
const teamMember = model("teamMember", { id: t.id(), teamId: t.uuid(), userId: t.uuid() });
const doc = model("doc", { id: t.id(), teamId: t.uuid(), title: t.string(), audited: t.boolean().default(false) });
const docBlock = model("docBlock", { id: t.id(), docId: t.uuid(), userId: t.uuid() });
const docsSchema = schema({ user, team, teamMember, doc, docBlock }, (r) => [
  r.belongsTo(teamMember, "teamId", team, { as: "team", inverse: "members" }),
  r.belongsTo(teamMember, "userId", user, { as: "user", inverse: "memberships" }),
  r.belongsTo(doc, "teamId", team, { as: "team", inverse: "docs" }),
  r.belongsTo(docBlock, "docId", doc, { as: "doc", inverse: "blocks", owned: true }),
  r.belongsTo(docBlock, "userId", user, { as: "user", inverse: "blocks" }),
]);

const memberOf = defineRule(docsSchema, "team", (team, $) => team.members.some((m) => m.userId.is($.viewer.id)));

const permissions = definePermissions(
  docsSchema,
  [
    defineModelRules(docsSchema, "user", { read: (_user, $) => $.authenticated }),
    defineModelRules(docsSchema, "team", { read: (t) => memberOf(t) }),
    defineModelRules(docsSchema, "teamMember", { read: (m) => memberOf(m.team) }),
    defineModelRules(docsSchema, "doc", {
      // Team members (or auditors for audited docs) — except users blocked on that doc.
      read: (d, $) => $.and($.not(d.blocks.some((b) => b.userId.is($.viewer.id))), $.or(memberOf(d.team), $.and(d.audited, $.group("auditors")))),
      update: { when: (d) => memberOf(d.team) },
    }),
    defineModelRules(docsSchema, "docBlock", { read: (b) => b.doc.canRead(), create: { when: (b) => memberOf(b.doc.team) }, delete: { when: (b) => memberOf(b.doc.team) } }),
  ],
  {
    groups: {
      // Escape hatch: membership computed in TypeScript (here: a flag on the user row).
      auditors: {
        members: async (viewerId, db) => ((await db.get("user", viewerId))?.auditor ? ["*"] : []),
        affects: { user: (row) => row.id as string },
      },
    },
  },
);

describe("deny groups and explicit groups (compiler + oracle)", () => {
  const plan = compileAccess(permissions);

  it("compiles a whole-rule deny and an explicit group", () => {
    const text = plan.explain();
    expect(text).toContain("⊘");
    expect(text).toContain("auditors");
    expect([...plan.kinds.values()].some((k) => k.anchor.t === "explicit")).toBe(true);
  });

  it("routing with deny tags agrees with the interpreter on random worlds", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          users: fc.array(fc.boolean(), { minLength: 2, maxLength: 5 }),
          memberships: fc.array(fc.tuple(fc.nat(), fc.nat({ max: 1 })), { maxLength: 6 }),
          docs: fc.array(fc.tuple(fc.nat({ max: 1 }), fc.boolean()), { minLength: 1, maxLength: 4 }),
          blocks: fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 4 }),
        }),
        async (shape) => {
          const db = new MemoryData();
          const userIds = shape.users.map((auditor, i) => db.put("user", { id: generateId(), name: `u${i}`, auditor }).id as string);
          const teamIds = [0, 1].map((i) => db.put("team", { id: generateId(), name: `t${i}` }).id as string);
          for (const [u, tm] of shape.memberships) db.put("teamMember", { id: generateId(), teamId: teamIds[tm], userId: userIds[u % userIds.length] });
          const docIds = shape.docs.map(([tm, audited], i) => db.put("doc", { id: generateId(), teamId: teamIds[tm], title: `d${i}`, audited }).id as string);
          for (const [d, u] of shape.blocks) db.put("docBlock", { id: generateId(), docId: docIds[d % docIds.length], userId: userIds[u % userIds.length] });
          const router = new Router(permissions, plan, db);
          const oracle = new RuleInterpreter(permissions, db);
          const { isVisible } = await import("../src/permissions/routing");
          for (const viewer of [...userIds, null]) {
            const groups = new Set(await router.viewerGroups(viewer));
            for (const name of ["doc", "docBlock", "team"]) {
              for (const row of db.all(name)) {
                const routed = isVisible(await router.rowGroups(name, row), groups);
                expect(routed).toBe(await oracle.canRead(name, row, { id: viewer }));
              }
            }
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

describePg("deny groups and explicit groups on Postgres", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  it("blocking moves a doc out for that user only; unblocking moves it back; auditors join via the explicit group", async () => {
    const env = await freshEngine(docsSchema, permissions);
    cleanups.push(env.close);
    const tenant = "docs";
    const [alice, bob, carol] = [generateId(), generateId(), generateId()];
    const teamId = generateId();
    const docId = generateId();
    const auditedId = generateId();
    await env.engine.systemWrite([
      ...[alice, bob, carol].map((id, i) => ({ type: "create" as const, model: "user", id, data: { id, name: ["alice", "bob", "carol"][i], auditor: false } })),
      { type: "create", model: "team", id: teamId, data: { id: teamId, name: "T" } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), teamId, userId: alice } },
      { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), teamId, userId: bob } },
      { type: "create", model: "doc", id: docId, data: { id: docId, teamId, title: "Plan", audited: false } },
      { type: "create", model: "doc", id: auditedId, data: { id: auditedId, teamId, title: "Books", audited: true } },
    ], { tenant });
    await env.engine.idle();
    const [a, b, c] = await Promise.all([alice, bob, carol].map((viewerId) => connectClient(env.engine, { schema: docsSchema, tenant: tenant, viewer: viewerId })));
    expect(b!.db.doc.get(docId)?.title).toBe("Plan");

    const block = a!.db.docBlock.create({ docId, userId: bob });
    await env.engine.idle();
    expect(b!.db.doc.get(docId)).toBeUndefined();
    expect(a!.db.doc.get(docId)?.title).toBe("Plan");
    expect(b!.db.doc.get(auditedId)?.title).toBe("Books");

    a!.db.docBlock.get(block.id)!.delete();
    await env.engine.idle();
    expect(b!.db.doc.get(docId)?.title).toBe("Plan");

    expect(c!.db.doc.count).toBe(0);
    await env.engine.systemWrite([{ type: "update", model: "user", id: carol, data: { auditor: true } }], { tenant });
    await env.engine.idle();
    expect(c!.db.doc.all.map((d) => d.title)).toEqual(["Books"]);
  });
});
