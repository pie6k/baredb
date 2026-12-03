import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncAction } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createSession, type LogBatch, type SyncEngine } from "@clientdb/server";
import { RecentLog } from "../src/recentLog";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const batch = (syncId: number): LogBatch => {
  return { syncId, nonce: `n${syncId}`, tenantId: "t", clientId: null, clientTransactionId: null, actions: [] };
};
const syncIds = (batches: readonly LogBatch[] | null) => {
  return batches?.map((each) => each.syncId) ?? null;
};

describe("recent log", () => {
  it("returns a range only when it holds all of it", () => {
    const recent = new RecentLog(4);
    for (let syncId = 3; syncId <= 8; syncId++) recent.append(batch(syncId));
    expect(syncIds(recent.range(4, 8))).toEqual([5, 6, 7, 8]);
    expect(syncIds(recent.range(5, 7))).toEqual([6, 7]);
    expect(recent.range(3, 8)).toBeNull();
    expect(recent.range(6, 9)).toBeNull();
    expect(recent.range(8, 8)).toEqual([]);
  });

  it("starts over after a gap and keeps nothing when its size is 0", () => {
    const recent = new RecentLog(10);
    recent.append(batch(1));
    recent.append(batch(2));
    recent.append(batch(5));
    expect(recent.range(0, 2)).toBeNull();
    expect(syncIds(recent.range(4, 5))).toEqual([5]);
    const off = new RecentLog(0);
    off.append(batch(1));
    expect(off.range(0, 1)).toBeNull();
  });

  it("keeps the last batches across many evictions", () => {
    const recent = new RecentLog(3);
    for (let syncId = 1; syncId <= 100; syncId++) recent.append(batch(syncId));
    expect(syncIds(recent.range(97, 100))).toEqual([98, 99, 100]);
    expect(recent.range(96, 100)).toBeNull();
  });
});

const tenant = "recent";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describePg("catch-up from the recent log", () => {
  const pullAll = async (engine: SyncEngine, input: Parameters<SyncEngine["pull"]>[0]) => {
    const messages: unknown[] = [];
    for await (const message of engine.pull({ ...input, sequenceInline: false })) messages.push(message);
    return messages;
  };

  it("answers a pull from memory exactly as from the log table, confirmations included", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    const { engine } = env;
    const ids = { alice: generateId(), team: generateId(), issue: generateId() };
    await engine.systemWrite(
      [
        { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
        { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
        { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
      ],
      { tenant },
    );
    await engine.idle();
    const session = createSession(ids.alice, { tenant });
    const start = (await pullAll(engine, { session, clientId: "alice", since: "0", knownGroups: [] })).at(-1) as { syncId: string };
    const meta = (await pullAll(engine, { session, clientId: "alice", since: start.syncId, knownGroups: [] }))[0] as { groups: string[] };

    const issue = (title: string) => {
      return { id: ids.issue, teamId: ids.team, title, hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null };
    };
    await engine.systemWrite([{ type: "create", model: "issue", id: ids.issue, data: issue("First") }], { tenant });
    await engine.push({ session, clientId: "alice", transactions: [{ clientId: "alice", clientTransactionId: "t1", operations: [{ type: "update", model: "issue", id: ids.issue, data: { title: "Second" } }] }] });
    const third = generateId();
    await engine.systemWrite([{ type: "create", model: "issue", id: third, data: { ...issue("Third"), id: third } }], { tenant });
    await engine.systemWrite([{ type: "update", model: "issue", id: ids.issue, data: { title: "Fourth" } }], { tenant });
    await engine.idle();

    const fromTable = env.another(issuesPermissions, { recentLogSize: 0 });
    const range = vi.spyOn((engine as unknown as { recentLog: RecentLog }).recentLog, "range");
    const input = { session, clientId: "alice", since: start.syncId, knownGroups: meta.groups };
    const fromMemory = await pullAll(engine, input);
    expect(range.mock.results.some((result) => result.value !== null)).toBe(true);
    expect(fromMemory).toEqual(await pullAll(fromTable, input));
    const end = fromMemory.at(-1) as { confirmed: string[] };
    expect(end.confirmed).toEqual(["t1"]);
    // One action per row, in the order of each row's latest change.
    const upserts = fromMemory.flatMap((message) => (message as { t: string; actions?: SyncAction[] }).actions ?? []).filter((action) => action.type === "upsert" && action.model === "issue");
    expect(upserts.map((action) => action.type === "upsert" && [action.id, action.row[2]])).toEqual([
      [third, "Third"],
      [ids.issue, "Fourth"],
    ]);
  });
});
