import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncAction } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";
import { createSchema, generateId, model, t } from "@clientdb/schema";
import { createSession, type LogAction, type LogBatch, type SyncEngine } from "@clientdb/server";
import { compactLog } from "../src/engine";
import { RecentLog } from "../src/recentLog";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const note = model({ title: t.string() });
const schema = createSchema({ note });
const GROUPS = ["a", "b", "c", "!a", "!b"];

const batch = (syncId: number, actions: LogAction[] = [], options: { tenantId?: string; clientId?: string } = {}): LogBatch => {
  const clientId = options.clientId ?? null;
  return { syncId, nonce: `n${syncId}`, tenantId: options.tenantId ?? "t", clientId, clientTransactionId: clientId && `tx${syncId}`, actions };
};
const upsert = (id: string, groups: string[], oldGroups: string[] = []): LogAction => {
  return { kind: "row", model: "note", id, revision: 1, type: "upsert", data: { id, title: id }, groups, oldGroups };
};

describe("recent log", () => {
  it("selects a range only when it holds all of it, across evictions and gaps", () => {
    const recent = new RecentLog(8);
    for (let syncId = 1; syncId <= 100; syncId++) recent.append(batch(syncId, [upsert(`n${syncId}`, ["a"])]));
    expect(recent.select("t", 96, 100, ["a"], [])!.actions.map((action) => action.kind === "row" && action.id)).toEqual(["n97", "n98", "n99", "n100"]);
    expect(recent.select("t", 95, 100, ["a"], [])).toBeNull();
    expect(recent.select("t", 97, 101, ["a"], [])).toBeNull();
    expect(recent.select("t", 100, 100, ["a"], [])).toEqual({ actions: [], confirmed: [] });
    recent.append(batch(105));
    expect(recent.select("t", 98, 100, ["a"], [])).toBeNull();
    expect(recent.select("t", 104, 105, ["a"], [])).toEqual({ actions: [], confirmed: [] });
    const off = new RecentLog(0);
    off.append(batch(1));
    expect(off.select("t", 0, 1, [], [])).toBeNull();
  });

  it("holds at most its limit of actions, and nothing of a batch heavier than that", () => {
    const recent = new RecentLog(100);
    for (let syncId = 1; syncId <= 1_000; syncId++) {
      recent.append(batch(syncId, Array.from({ length: syncId % 7 }, (_, index) => upsert(`n${syncId}.${index}`, ["a"]))));
      expect(recent.size).toBeLessThanOrEqual(100);
    }
    expect(recent.size).toBeGreaterThan(90);
    expect(recent.select("t", 990, 1_000, ["a"], [])).not.toBeNull();
    recent.append(batch(1_001, Array.from({ length: 100 }, (_, index) => upsert(`heavy${index}`, ["a"]))));
    expect(recent.size).toBe(0);
    expect(recent.select("t", 1_000, 1_001, ["a"], [])).toBeNull();
    recent.append(batch(1_002, [upsert("after", ["a"])]));
    expect(recent.select("t", 1_000, 1_002, ["a"], [])).toBeNull();
    expect(recent.select("t", 1_001, 1_002, ["a"], [])!.actions).toHaveLength(1);
  });

  it("compacts to what the whole range compacts to, for any history, viewer and range", () => {
    const action = fc.oneof(
      { weight: 6, arbitrary: fc.record({ kind: fc.constant("row" as const), id: fc.constantFrom("r1", "r2", "r3", "r4"), type: fc.constantFrom("upsert" as const, "delete" as const), revision: fc.nat(50), groups: fc.subarray(GROUPS), oldGroups: fc.subarray(GROUPS) }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant("invalidate" as const), groups: fc.subarray(GROUPS) }) },
    );
    const history = fc.array(fc.record({ tenantId: fc.constantFrom("t", "u"), clientId: fc.option(fc.constantFrom("c1", "c2"), { nil: undefined }), actions: fc.array(action, { maxLength: 3 }) }), { minLength: 1, maxLength: 30 });
    fc.assert(
      fc.property(history, fc.nat(30), fc.nat(30), fc.subarray(["a", "b", "c"]), fc.integer({ min: 1, max: 40 }), (entries, sinceOffset, length, viewerGroups, limit) => {
        const recent = new RecentLog(limit);
        const batches = entries.map((entry, index) => {
          const actions = entry.actions.map((generated): LogAction => {
            if (generated.kind === "invalidate") return { kind: "invalidate", model: "note", groups: generated.groups };
            const data = generated.type === "upsert" ? { id: generated.id, title: `${generated.id}@${index}` } : null;
            return { kind: "row", model: "note", id: generated.id, revision: generated.revision, type: generated.type, data, groups: generated.groups, oldGroups: generated.oldGroups };
          });
          return batch(index + 1, actions, { tenantId: entry.tenantId, clientId: entry.clientId });
        });
        for (const each of batches) recent.append(each);
        let firstHeld = batches.length + 1;
        for (let total = 0; firstHeld > 1 && (total += batches[firstHeld - 2]!.actions.length + 1) <= limit; firstHeld--);
        const since = Math.min(sinceOffset, batches.length);
        const head = Math.min(since + length, batches.length);
        const visible = new Set(viewerGroups);
        const selected = recent.select("t", since, head, visible, ["c1"]);
        if (since + 1 < firstHeld && head > since) {
          expect(selected).toBeNull();
          return;
        }
        const inRange = batches.filter((each) => each.syncId > since && each.syncId <= head && each.tenantId === "t");
        expect(selected).not.toBeNull();
        expect(compactLog(schema, selected!.actions, visible)).toEqual(compactLog(schema, inRange.flatMap((each) => each.actions), visible));
        expect(selected!.confirmed).toEqual(inRange.filter((each) => each.clientId === "c1").map((each) => each.clientTransactionId));
      }),
      { numRuns: 500 },
    );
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

    const fromTable = env.another(issuesPermissions, { recentLogActions: 0 });
    const select = vi.spyOn((engine as unknown as { recentLog: RecentLog }).recentLog, "select");
    const input = { session, clientId: "alice", since: start.syncId, knownGroups: meta.groups };
    const fromMemory = await pullAll(engine, input);
    expect(select.mock.results.some((result) => result.value !== null)).toBe(true);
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

  it("forgets what it kept when the database is restored from a backup, in the sequencing and in a following process", async () => {
    const env = await freshEngine(issuesSchema, issuesPermissions);
    cleanups.push(env.close);
    await env.engine.stop();
    const sequencing = env.another(issuesPermissions);
    const following = env.another(issuesPermissions);
    const follow = () => (following as unknown as { followAll(): Promise<void> }).followAll();
    const fromTable = env.another(issuesPermissions, { recentLogActions: 0 });
    const ids = { alice: generateId(), team: generateId(), issue: generateId() };
    const rename = async (title: string) => {
      await sequencing.systemWrite([{ type: "update", model: "issue", id: ids.issue, data: { title } }], { tenant });
      await sequencing.sequenceNow();
      await follow();
    };
    await sequencing.systemWrite(
      [
        { type: "create", model: "user", id: ids.alice, data: { id: ids.alice, name: "Alice" } },
        { type: "create", model: "team", id: ids.team, data: { id: ids.team, name: "T" } },
        { type: "create", model: "teamMember", id: generateId(), data: { id: generateId(), userId: ids.alice, teamId: ids.team, role: "admin" } },
        { type: "create", model: "issue", id: ids.issue, data: { id: ids.issue, teamId: ids.team, title: "Backed up", hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } },
      ],
      { tenant },
    );
    await sequencing.sequenceNow();
    await follow();
    const session = createSession(ids.alice, { tenant });
    const start = (await pullAll(fromTable, { session, clientId: "alice", since: "0", knownGroups: [] })).at(-1) as { syncId: string };
    const meta = (await pullAll(fromTable, { session, clientId: "alice", since: start.syncId, knownGroups: [] }))[0] as { groups: string[] };
    const backupHead = Number((await env.pool.query(`SELECT head FROM clientdb_head WHERE id = 1`)).rows[0].head);
    for (const title of ["Lost 1", "Lost 2"]) {
      const lost = generateId();
      await sequencing.systemWrite([{ type: "create", model: "issue", id: lost, data: { id: lost, teamId: ids.team, title, hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } }], { tenant });
      await sequencing.sequenceNow();
      await follow();
    }

    await env.pool.query(`DELETE FROM clientdb_log WHERE sync_id > $1`, [backupHead]);
    await env.pool.query(`UPDATE clientdb_head SET head = $1 WHERE id = 1`, [backupHead]);
    for (const title of ["Restored 1", "Restored 2", "Restored 3"]) await rename(title);

    const input = { session, clientId: "alice", since: start.syncId, knownGroups: meta.groups };
    const expected = await pullAll(fromTable, input);
    expect(JSON.stringify(expected)).toContain("Restored 3");
    expect(JSON.stringify(expected)).not.toContain("Lost");
    expect(await pullAll(sequencing, input)).toEqual(expected);
    expect(await pullAll(following, input)).toEqual(expected);
  });
});
