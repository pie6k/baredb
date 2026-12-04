import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateRows, type AccessRowSource } from "@clientdb/core";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { compilePlan, connectClient, defineModelRules, definePermissions, defineRule, MemoryData, RuleInterpreter, viewerTokens } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

/** A small domain exercising deny groups (blocked users) and an explicit group (auditors). */
const user = model({ name: t.string(), auditor: t.boolean().default(false) }, { load: "eager" });
const team = model({ name: t.string() }, { load: "eager" });
const teamMember = model(
  {
    team: t.belongsTo("team", { inverse: "members" }),
    user: t.belongsTo("user", { inverse: "memberships" }),
  },
  { load: "eager" },
);
const doc = model({ team: t.belongsTo("team", { inverse: "docs" }), title: t.string(), audited: t.boolean().default(false) }, { load: "eager" });
const docBlock = model(
  {
    doc: t.belongsTo("doc", { inverse: "blocks", onDelete: "cascade" }),
    user: t.belongsTo("user", { inverse: "blocks" }),
  },
  { load: "eager" },
);
const docsSchema = createSchema({ user, team, teamMember, doc, docBlock });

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
      update: { when: (d) => memberOf(d.team), fields: ["title", "audited"] },
    }),
    defineModelRules(docsSchema, "docBlock", { read: (b, $) => $.canRead(b.doc), create: { when: (b) => memberOf(b.doc.team) }, delete: { when: (b) => memberOf(b.doc.team) } }),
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
  const compiled = compilePlan(docsSchema, permissions);

  it("compiles a whole-rule deny into every term and an explicit group to a global token", () => {
    const deny = { type: "deny", token: { type: "id", kind: "doc.blocks" } };
    expect(compiled.plan.models.doc!.read.map((term) => term.atoms)).toEqual([
      [deny, { type: "fkToken", kind: "team.members", column: "teamId" }],
      [deny, { type: "local", condition: { type: "eq", field: "audited", value: true } }, { type: "global", kind: "auditors" }],
    ]);
    expect(compiled.kinds.get("auditors")!.anchor).toEqual({ t: "explicit", name: "auditors" });
  });

  it("the plan with deny tokens agrees with the interpreter on random worlds", async () => {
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
          const oracle = new RuleInterpreter(permissions, db);
          const source: AccessRowSource = { rows: (model) => db.all(model), get: (model, id) => db.get(model, id) ?? undefined };
          for (const viewer of [...userIds, null]) {
            const tokens = new Set(await viewerTokens(compiled, permissions, db, { id: viewer }));
            const evaluation = evaluateRows(compiled.plan, source, { id: viewer, tokens });
            for (const name of ["doc", "docBlock", "team"]) {
              for (const row of db.all(name)) {
                expect(evaluation.rows[name]!.has(row.id as string)).toBe(await oracle.canRead(name, row, { id: viewer }));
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
