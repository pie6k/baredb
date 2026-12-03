import { afterEach, expect, it } from "vitest";
import type { Operation } from "@clientdb/core";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { compileAccess, defineModelRules, definePermissions, defineRule, MemoryData, RuleInterpreter, type SyncEngine } from "@clientdb/server";
import { isVisible } from "../src/permissions/routing";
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

it("routes every $.canRead(parent) model set-based, cascading parent or not", () => {
  expect(compileAccess(permissions).inherit).toEqual({
    teamMember: { parent: "team", fk: "teamId" },
    doc: { parent: "team", fk: "teamId" },
    block: { parent: "doc", fk: "docId" },
    note: { parent: "doc", fk: "docId" },
  });
});

describePg("$.canRead(parent) routing on Postgres", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  async function boot(bulkInherit: boolean) {
    const environment = await freshEngine(docsSchema, permissions, { bulkInherit });
    cleanups.push(environment.close);
    const query = async (sql: string, values: unknown[]) => (await environment.pool.query(sql, values)).rows;
    return {
      engine: environment.engine as SyncEngine<typeof docsSchema>,
      write: (operations: Operation[]) => environment.engine.systemWrite(operations, { tenant }),
      /** Each row's stored groups, by model and id. */
      async groups(): Promise<Record<string, Record<string, string[]>>> {
        const out: Record<string, Record<string, string[]>> = {};
        for (const name of MODELS) {
          out[name] = Object.fromEntries((await query(`SELECT id, _groups FROM "m_${name}" WHERE tenant_id = $1`, [tenant])).map((row) => [row.id as string, [...(row._groups as string[])].sort()]));
        }
        return out;
      },
      /** What every viewer reads by routing, and what the rules say they may read. */
      async visibility(viewers: readonly string[]) {
        const data = new MemoryData();
        for (const name of ["user", ...MODELS]) for (const row of await query(`SELECT * FROM "m_${name}" WHERE tenant_id = $1`, [tenant])) data.put(name, row);
        const oracle = new RuleInterpreter(permissions, data);
        const routed: string[] = [];
        const allowed: string[] = [];
        for (const viewer of viewers) {
          const viewerGroups = new Set(((await query(`SELECT groups FROM clientdb_viewer_groups WHERE tenant_id = $1 AND viewer_id = $2`, [tenant, viewer]))[0]?.groups as string[] | undefined) ?? []);
          for (const name of MODELS) {
            for (const row of await query(`SELECT * FROM "m_${name}" WHERE tenant_id = $1`, [tenant])) {
              const key = `${viewer} ${name}:${row.id}`;
              if (isVisible(row._groups as string[], viewerGroups)) routed.push(key);
              if (await oracle.canRead(name, data.get(name, row.id as string)!, { id: viewer })) allowed.push(key);
            }
          }
        }
        return { routed: routed.sort(), allowed: allowed.sort() };
      },
    };
  }

  it("moves docs, blocks and notes in and out with their team, set-based, exactly like per-row routing and the rules", async () => {
    const bulk = await boot(true);
    const perRow = await boot(false);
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
    const viewers = [ids.ann, ids.bob];
    const steps: { label: string; operations: Operation[]; expectBobReads?: boolean }[] = [
      {
        label: "seed",
        operations: [
          { type: "create", model: "user", id: ids.ann, data: { id: ids.ann, name: "Ann" } },
          { type: "create", model: "user", id: ids.bob, data: { id: ids.bob, name: "Bob" } },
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
      await bulk.write(step.operations);
      await perRow.write(step.operations);
      expect(await bulk.groups(), step.label).toEqual(await perRow.groups());
      const { routed, allowed } = await bulk.visibility(viewers);
      expect(routed, step.label).toEqual(allowed);
      if (step.expectBobReads !== undefined) {
        const bobReads = [`${ids.bob} doc:${ids.plan}`, ...ids.blocks.map((id) => `${ids.bob} block:${id}`)];
        for (const key of bobReads) expect(routed.includes(key), `${step.label}: ${key}`).toBe(step.expectBobReads);
      }
    }
    const final = await bulk.groups();
    expect(Object.keys(final.block!)).toEqual([]);
    expect(final.note![ids.note]).toEqual([]);
    expect(final.note![ids.loose]).toEqual([]);
  });
});
