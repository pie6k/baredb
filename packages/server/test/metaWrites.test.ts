import type pg from "pg";
import { afterEach, expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

type PlanNode = { "Node Type": string; "Relation Name"?: string; "Actual Rows": number; "Actual Loops": number; Plans?: PlanNode[] };

function rowsScanned(node: PlanNode, relation: string): number {
  const own = node["Relation Name"] === relation && node["Node Type"] !== "ModifyTable" ? node["Actual Rows"] * node["Actual Loops"] : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsScanned(child, relation), 0);
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describePg("routing metadata writes on engine-owned tables", () => {
  it("read only the written rows, also before the table has statistics", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const tenant = "meta";
    const team = generateId();
    const first = generateId();
    await env.engine.systemWrite(
      [
        { type: "create", model: "team", id: team, data: { id: team, name: "T" } },
        { type: "create", model: "issue", id: first, data: { id: first, teamId: team, title: "First", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } },
      ],
      { tenant },
    );
    await env.pool.query(
      `INSERT INTO m_issue SELECT (jsonb_populate_record(NULL::m_issue, to_jsonb(t) || jsonb_build_object('id', t.id || '-' || n))).* FROM m_issue t, generate_series(1, 5000) n`,
    );
    const items = [first, `${first}-1`].map((id, index) => ({ id, row: {}, revision: 1_000 + index, groups: [`team:${team}`], fieldReaders: {} }));

    const statements: { text: string; values: unknown[] }[] = [];
    const recorder = {
      query: async (text: string, values: unknown[] = []) => {
        statements.push({ text, values });
        return { rows: [], rowCount: 0 };
      },
    };
    await env.engine.tables.setMetaMany(recorder as unknown as pg.PoolClient, tenant, "issue", items);
    const client = await env.pool.connect();
    try {
      await client.query("BEGIN");
      const explained = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${statements[0]!.text}`, statements[0]!.values);
      expect(rowsScanned(explained.rows[0]["QUERY PLAN"][0].Plan, "m_issue")).toBeLessThanOrEqual(items.length);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    await env.engine.tables.setMetaMany(env.pool, tenant, "issue", items);
    const stored = await env.pool.query(`SELECT id, _revision::int AS revision FROM m_issue WHERE tenant_id = $1 AND id = ANY($2) ORDER BY id`, [tenant, items.map((item) => item.id)]);
    expect(stored.rows).toEqual(items.map((item) => ({ id: item.id, revision: item.revision })));
  });
});
