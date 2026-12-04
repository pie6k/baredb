import { afterEach, expect, it } from "vitest";
import type { Operation } from "@clientdb/core";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { compilePlan, connectClient, defineModelRules, definePermissions, defineRule, MemoryData, RuleInterpreter } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

/**
 * Docs read like their team, blocks like their doc (a cascading parent), notes like their doc too, through an
 * optional relation that is set to null when the doc goes.
 */
const user = model({ name: t.string() });
const team = model({ name: t.string() });
const teamMember = model({ team: t.belongsTo("team", { inverse: "members", onDelete: "cascade" }), user: t.belongsTo("user", { inverse: "memberships" }) });
const doc = model({ team: t.belongsTo("team", { inverse: "docs" }), title: t.string() });
const block = model({ doc: t.belongsTo("doc", { inverse: "blocks", onDelete: "cascade" }), text: t.string() });
const note = model({ doc: t.belongsTo("doc", { inverse: "notes" }).nullable(), text: t.string() });
const docsSchema = createSchema({ user, team, teamMember, doc, block, note });

const isMember = defineRule(docsSchema, "team", (row, $) => {
  return row.members.some((member) => {
    return member.userId.is($.viewer.id);
  });
});

const permissions = definePermissions(docsSchema, [
  defineModelRules(docsSchema, "user", {
    read: (row, $) => {
      return row.id.is($.viewer.id);
    },
  }),
  defineModelRules(docsSchema, "team", {
    read: (row) => {
      return isMember(row);
    },
  }),
  defineModelRules(docsSchema, "teamMember", {
    read: (row, $) => {
      return $.canRead(row.team);
    },
  }),
  defineModelRules(docsSchema, "doc", {
    read: (row, $) => {
      return $.canRead(row.team);
    },
  }),
  defineModelRules(docsSchema, "block", {
    read: (row, $) => {
      return $.canRead(row.doc);
    },
  }),
  defineModelRules(docsSchema, "note", {
    read: (row, $) => {
      return $.canRead(row.doc);
    },
  }),
]);

const tenant = "acme";
const MODELS = ["team", "teamMember", "doc", "block", "note"] as const;

it("compiles every $.canRead(parent) to an edge to that parent", () => {
  const { plan } = compilePlan(docsSchema, permissions);
  const edges = Object.fromEntries(MODELS.filter((name) => name !== "team").map((name) => [name, plan.models[name]!.read.flatMap((term) => term.atoms)]));
  expect(edges).toEqual({
    teamMember: [{ type: "edge", relation: "team", column: "teamId", model: "team" }],
    doc: [{ type: "edge", relation: "team", column: "teamId", model: "team" }],
    block: [{ type: "edge", relation: "doc", column: "docId", model: "doc" }],
    note: [{ type: "edge", relation: "doc", column: "docId", model: "doc" }],
  });
});

describePg("$.canRead(parent) on Postgres", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  it("moves docs, blocks and notes in and out with their team on every client, exactly as the rules say", async () => {
    const environment = await freshEngine(docsSchema, permissions);
    cleanups.push(environment.close);
    const { engine } = environment;
    const query = async (sql: string, values: unknown[]) => (await environment.pool.query(sql, values)).rows;
    const ids = {
      ann: generateId(),
      bob: generateId(),
      red: generateId(),
      blue: generateId(),
      annRed: generateId(),
      bobBlue: generateId(),
      bobRed: generateId(),
      plan: generateId(),
      blocks: [generateId(), generateId(), generateId()],
      note: generateId(),
      loose: generateId(),
    };
    const write = (operations: Operation[]) => engine.systemWrite(operations, { tenant });
    await write([
      { type: "create", model: "user", id: ids.ann, data: { id: ids.ann, name: "Ann" } },
      { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
    ]);
    await engine.idle();
    const clients = { [ids.ann]: await connectClient(engine, { tenant, viewer: ids.ann, load: "all" }), [ids.bob]: await connectClient(engine, { tenant, viewer: ids.bob, load: "all" }) };
    /** What every viewer's client holds, and what the rules say it may read. */
    const visibility = async () => {
      const data = new MemoryData();
      for (const name of ["user", ...MODELS]) for (const row of await query(`SELECT * FROM "m_${name}" WHERE tenant_id = $1`, [tenant])) data.put(name, row);
      const oracle = new RuleInterpreter(permissions, data);
      const held: string[] = [];
      const allowed: string[] = [];
      for (const [viewer, client] of Object.entries(clients)) {
        for (const name of MODELS) {
          for (const row of client.db[name].all) held.push(`${viewer} ${name}:${row.id}`);
          for (const row of data.all(name)) if (await oracle.canRead(name, row, { id: viewer })) allowed.push(`${viewer} ${name}:${row.id}`);
        }
      }
      return { held: held.sort(), allowed: allowed.sort() };
    };
    const steps: { label: string; operations: Operation[]; expectBobReads?: boolean }[] = [
      {
        label: "seed",
        operations: [
          { type: "create", model: "team", id: ids.red, data: { id: ids.red, name: "Red" } },
          { type: "create", model: "team", id: ids.blue, data: { id: ids.blue, name: "Blue" } },
          { type: "create", model: "teamMember", id: ids.annRed, data: { id: ids.annRed, teamId: ids.red, userId: ids.ann } },
          { type: "create", model: "teamMember", id: ids.bobBlue, data: { id: ids.bobBlue, teamId: ids.blue, userId: ids.bob } },
          { type: "create", model: "doc", id: ids.plan, data: { id: ids.plan, teamId: ids.red, title: "Plan" } },
          ...ids.blocks.map((id, index): Operation => ({ type: "create", model: "block", id, data: { id, docId: ids.plan, text: `block ${index}` } })),
          { type: "create", model: "note", id: ids.note, data: { id: ids.note, docId: ids.plan, text: "note" } },
          { type: "create", model: "note", id: ids.loose, data: { id: ids.loose, docId: null, text: "loose" } },
        ],
        expectBobReads: false,
      },
      { label: "bob joins red: the doc and everything under it move in", operations: [{ type: "create", model: "teamMember", id: ids.bobRed, data: { id: ids.bobRed, teamId: ids.red, userId: ids.bob } }], expectBobReads: true },
      { label: "bob leaves red: they move out", operations: [{ type: "delete", model: "teamMember", id: ids.bobRed }], expectBobReads: false },
      { label: "the doc moves to blue: its blocks and notes follow it to bob", operations: [{ type: "update", model: "doc", id: ids.plan, data: { teamId: ids.blue } }], expectBobReads: true },
      { label: "a note moves off the doc: nobody reads it", operations: [{ type: "update", model: "note", id: ids.note, data: { docId: null } }] },
      { label: "a loose note joins the doc", operations: [{ type: "update", model: "note", id: ids.loose, data: { docId: ids.plan } }] },
      { label: "the doc moves back to red", operations: [{ type: "update", model: "doc", id: ids.plan, data: { teamId: ids.red } }], expectBobReads: false },
      { label: "the doc is deleted: blocks go, notes are cleared", operations: [{ type: "delete", model: "doc", id: ids.plan }] },
    ];
    for (const step of steps) {
      await write(step.operations);
      await engine.idle();
      const { held, allowed } = await visibility();
      expect(held, step.label).toEqual(allowed);
      if (step.expectBobReads !== undefined) {
        const bobReads = [`${ids.bob} doc:${ids.plan}`, ...ids.blocks.map((id) => `${ids.bob} block:${id}`)];
        for (const key of bobReads) expect(held.includes(key), `${step.label}: ${key}`).toBe(step.expectBobReads);
      }
    }
  });
});
