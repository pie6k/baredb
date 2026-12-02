import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { toRowObject, type Operation, type Vector } from "@clientdb/core";
import { createRules, definePermissions } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";

/**
 * The server applies operations with the same `expand` rules as the client core (`spec/replica.md` §4):
 * every local write in the conformance vectors, replayed as a system transaction on Postgres, must
 * leave exactly the rows the core shows (or fail with the corresponding rejection).
 */
const spec = new URL("../../../spec/vectors/", import.meta.url);
const LOCAL_STEPS = new Set(["ingest", "markCovered", "commit", "undo", "redo", "undoGroup"]);
const CODES: Record<string, string> = { Restrict: "Conflict", Conflict: "Conflict", NotFound: "NotFound", Validation: "Validation" };
const ORDER = ["user", "team", "teamMember", "issue", "comment"] as const;

const vectors = readdirSync(spec)
  .map((file) => JSON.parse(readFileSync(new URL(file, spec), "utf8")) as Vector)
  .filter((v) => v.schema === "issues.json" && v.steps.every((s) => LOCAL_STEPS.has(s.do)));

const { rules } = createRules(issuesSchema, { viewer: "user" });
const everyone = definePermissions([rules("user", {})], { strict: false });

describePg("server conformance with spec/vectors (expand rules)", () => {
  it(`replays the local writes of ${vectors.length} vectors`, async () => {
    expect(vectors.length).toBeGreaterThan(10);
    const env = await freshEngine(issuesSchema, everyone);
    let cases = 0;
    try {
      for (const vector of vectors) {
        for (let i = 1; i < vector.steps.length; i++) {
          const step = vector.steps[i]!;
          const before = vector.steps[i - 1]!.expect!;
          const after = step.expect!;
          if (step.do === "ingest" || step.do === "markCovered") continue;
          const known = new Set(before.outbox.map((tx) => tx.clientTransactionId));
          const added = after.outbox.filter((tx) => !known.has(tx.clientTransactionId));
          const operations: Operation[] = after.error ? (step.do === "commit" ? [...step.operations] : []) : added.flatMap((tx) => tx.operations);
          if (operations.length === 0) continue;
          cases++;
          const tenant = `${vector.name}-${i}`;
          const seed: Operation[] = [];
          for (const model of ORDER) {
            for (const row of before.visible[model] ?? []) {
              const data = toRowObject(issuesSchema.meta[model], row);
              seed.push({ type: "create", model, id: data.id as string, data });
            }
          }
          if (seed.length) await env.engine.systemWrite(seed, { tenant });
          let error: string | null = null;
          try {
            await env.engine.systemWrite(operations, { tenant });
          } catch (e) {
            error = (e as Error).message.split(":")[0]!;
          }
          const label = `${vector.name} step ${i} (${step.do})`;
          expect(error, label).toBe(after.error ? CODES[after.error]! : null);
          for (const model of ORDER) {
            const result = await env.pool.query(`SELECT * FROM "m_${model}" WHERE tenant_id = $1 ORDER BY id`, [tenant]);
            // System writes stamp `updatedAt` (server policy, not an expand rule), so those values aren't compared.
            const meta = issuesSchema.meta[model];
            const stamped = new Set(meta.updatedAtFields.map((f) => meta.fieldIndex[f]!));
            const comparable = (row: readonly unknown[]) => row.map((value, index) => (stamped.has(index) ? "<updatedAt>" : value));
            const rows = result.rows.map((r) => comparable(meta.fieldNames.map((f) => r[f] ?? null)));
            expect(rows, `${label}: ${model}`).toEqual((after.error ? (before.visible[model] ?? []) : (after.visible[model] ?? [])).map(comparable));
          }
        }
      }
      expect(cases).toBeGreaterThan(100);
    } finally {
      await env.close();
    }
  }, 300_000);
});
