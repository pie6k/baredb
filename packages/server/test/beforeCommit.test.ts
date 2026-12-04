import { afterEach, expect, it, vi } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createSession, type Writes } from "@clientdb/server";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

describePg("beforeCommit on the engine's own transaction", () => {
  it("sees every row a client transaction wrote, cascades included, and its SQL commits or rolls back with the change", async () => {
    const calls: { writes: string[]; transactionId: string; viewer: string | null }[] = [];
    const after: string[] = [];
    const env = await freshEngine(issuesSchema, issuesPermissions, {
      async beforeCommit(writes: Writes<typeof issuesSchema>, $) {
        calls.push({ writes: [...writes].map((write) => `${write.operation} ${write.model} ${write.id}`), transactionId: $.transactionId, viewer: $.viewer.id });
        for (const { after: issue } of writes.of("issue")) if (issue?.title === "Refused") throw new Error("refused by the hook");
        // `$.transaction` is the pg client of the transaction; `$.sql` runs on it too.
        await $.transaction.query(`INSERT INTO audit (entry) VALUES ($1)`, [`${writes.size} writes by ${$.viewer.id}`]);
        $.afterCommit(() => {
          after.push($.transactionId);
        });
        $.afterCommit(() => {
          throw new Error("the mail server is down");
        });
      },
    });
    cleanups.push(env.close);
    await env.pool.query(`CREATE TABLE audit (entry text NOT NULL)`);
    const ids = { alice: generateId(), team: generateId(), member: generateId(), issue: generateId(), first: generateId(), second: generateId() };
    await env.engine.systemWrite([
      { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
      { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "Core" } },
      { type: "create", model: "teamMember", id: ids.member, data: { id: ids.member, userId: ids.alice, teamId: ids.team, role: "admin" } },
      { type: "create", model: "issue", id: ids.issue, data: { id: ids.issue, teamId: ids.team, title: "Bug", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } },
      { type: "create", model: "comment", id: ids.first, data: { id: ids.first, issueId: ids.issue, body: "one" } },
      { type: "create", model: "comment", id: ids.second, data: { id: ids.second, issueId: ids.issue, body: "two" } },
    ]);
    // System writes don't call the hook.
    expect(calls).toEqual([]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const session = createSession(ids.alice);
    const transaction = (operations: never[]) => ({ clientId: "c1", clientTransactionId: generateId(), operations });

    const deleting = transaction([{ type: "delete", model: "issue", id: ids.issue }] as never[]);
    expect(await env.engine.mutate({ session, clientId: "c1" }, deleting)).toEqual({ ok: true });
    expect(calls.at(-1)).toEqual({
      writes: expect.arrayContaining([`delete issue ${ids.issue}`, `delete comment ${ids.first}`, `delete comment ${ids.second}`]),
      transactionId: deleting.clientTransactionId,
      viewer: ids.alice,
    });
    expect(calls.at(-1)!.writes).toHaveLength(3);
    // afterCommit ran after the commit; a failure there is logged and leaves the commit alone.
    expect(after).toEqual([deleting.clientTransactionId]);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("afterCommit"), expect.objectContaining({ message: "the mail server is down" }));
    expect((await env.pool.query(`SELECT entry FROM audit`)).rows).toEqual([{ entry: `3 writes by ${ids.alice}` }]);

    const refused = generateId();
    const result = await env.engine.mutate({ session, clientId: "c1" }, transaction([{ type: "create", model: "issue", id: refused, data: { id: refused, teamId: ids.team, title: "Refused", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } }] as never[]));
    expect(result).toMatchObject({ ok: false, rejection: { code: "Validation", message: "the server couldn't apply this transaction (create issue)" } });
    expect((await env.pool.query(`SELECT count(*)::int AS count FROM audit`)).rows[0].count).toBe(1);
    expect((await env.pool.query(`SELECT count(*)::int AS count FROM m_issue WHERE id = $1`, [refused])).rows[0].count).toBe(0);
    expect(after).toHaveLength(1);
  });
});
