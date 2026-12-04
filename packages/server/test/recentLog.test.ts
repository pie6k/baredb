import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncAction } from "@clientdb/core";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createSession, type LogEntry, type SyncEngine } from "@clientdb/server";
import { RecentLog } from "../src/recentLog";
import { issuesPermissions } from "./issuesPermissions";
import { describePg, freshEngine } from "./pg";

const entry = (position: number): LogEntry => ({ position, nonce: `n${position}`, tenantId: "t", action: { kind: "confirm", clientId: "c", transactionId: `tx${position}` } });
const positions = (entries: readonly LogEntry[] | null) => entries?.map((each) => each.position) ?? null;

describe("recent log", () => {
  it("selects a range only when it holds all of it, across evictions and gaps", () => {
    const recent = new RecentLog(8);
    for (let position = 1; position <= 100; position++) recent.append(entry(position));
    expect(positions(recent.select(96, 100))).toEqual([97, 98, 99, 100]);
    expect(recent.select(91, 100)).toBeNull();
    expect(recent.select(97, 101)).toBeNull();
    expect(recent.select(100, 100)).toEqual([]);
    recent.append(entry(105));
    expect(recent.select(98, 100)).toBeNull();
    expect(positions(recent.select(104, 105))).toEqual([105]);
    const off = new RecentLog(0);
    off.append(entry(1));
    expect(off.select(0, 1)).toBeNull();
  });

  it("holds at most its limit of entries", () => {
    const recent = new RecentLog(100);
    for (let position = 1; position <= 1_000; position++) {
      recent.append(entry(position));
      expect(recent.size).toBeLessThanOrEqual(100);
    }
    expect(recent.size).toBe(100);
    expect(positions(recent.select(990, 1_000))).toEqual(Array.from({ length: 10 }, (_, index) => 991 + index));
    expect(recent.select(899, 1_000)).toBeNull();
    expect(recent.select(900, 1_000)).toHaveLength(100);
  });

  it("answers a range with exactly the entries appended in it, or null, for any history", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 60 }), fc.nat(80), fc.nat(20), fc.integer({ min: 1, max: 40 }), (steps, since, length, limit) => {
        const recent = new RecentLog(limit);
        const appended: LogEntry[] = [];
        let position = 0;
        for (const step of steps) {
          position += step;
          appended.push(entry(position));
          recent.append(entry(position));
        }
        const head = Math.min(since + length, position);
        const selected = recent.select(since, head);
        if (selected === null) return;
        expect(positions(selected)).toEqual(positions(appended.filter((each) => each.position > since && each.position <= head)));
        expect(selected.every((each, index) => index === 0 || each.position === selected[index - 1]!.position + 1)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("selects for a viewer every entry that may reach it: row entries by token or edge key, all others, and every entry once its tokens change", () => {
    const TOKENS = ["a", "b", "c", "d"];
    const kind = fc.oneof(
      fc.record({ kind: fc.constant("row" as const), tokens: fc.subarray(TOKENS), edgeKeys: fc.subarray(TOKENS), tenant: fc.constantFrom("t", "u", "*") }),
      fc.record({ kind: fc.constant("tokens" as const), viewer: fc.constantFrom("v", "w"), tenant: fc.constantFrom("t", "u") }),
      fc.record({ kind: fc.constant("confirm" as const), tenant: fc.constantFrom("t", "u") }),
    );
    fc.assert(
      fc.property(fc.array(kind, { minLength: 1, maxLength: 80 }), fc.subarray(TOKENS), fc.nat(80), fc.nat(40), fc.integer({ min: 1, max: 50 }), (kinds, held, since, length, limit) => {
        const recent = new RecentLog(limit);
        const appended: LogEntry[] = kinds.map((each, index) => {
          const position = index + 1;
          const action: LogEntry["action"] =
            each.kind === "row"
              ? { kind: "row", model: "issue", id: `i${position}`, old: null, olds: [], next: null, content: null, readers: [], tokens: each.tokens, edgeKeys: each.edgeKeys, addresses: [] }
              : each.kind === "tokens"
                ? { kind: "tokens", viewer: each.viewer, add: ["c"], remove: [] }
                : { kind: "confirm", clientId: "c", transactionId: `tx${position}` };
          return { position, nonce: `n${position}`, tenantId: each.tenant, action };
        });
        for (const each of appended) recent.append(each);
        const head = Math.min(since + length, appended.length);
        const selected = recent.selectFor(since, head, "t", "v", held);
        const all = recent.select(since, head);
        expect(selected === null).toBe(all === null);
        if (!selected || !all) return;
        const changesTokens = all.some((each) => each.action.kind === "tokens" && each.tenantId === "t" && each.action.viewer === "v");
        const reaches = (each: LogEntry) =>
          changesTokens || each.action.kind !== "row" || each.tenantId === "*" || [...each.action.tokens, ...each.action.edgeKeys].some((token) => held.includes(token) && each.tenantId === "t");
        expect(positions(selected)).toEqual(positions(all.filter(reaches)));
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
  /** Where a bootstrap leaves a client: its position, tokens and plan. */
  const position = async (engine: SyncEngine, session: ReturnType<typeof createSession>) => {
    for await (const message of engine.bootstrap(session, { sequenceInline: false })) {
      if (message.type === "meta") return { since: message.syncId, knownTokens: message.tokens ?? [], planHash: message.planHash };
    }
    throw new Error("no meta");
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
    const start = await position(engine, session);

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
    const select = vi.spyOn((engine as unknown as { recentLog: RecentLog }).recentLog, "selectFor");
    const input = { session, clientId: "alice", ...start };
    const fromMemory = await pullAll(engine, input);
    expect(select.mock.results.some((result) => result.value !== null)).toBe(true);
    expect(fromMemory).toEqual(await pullAll(fromTable, input));
    const end = fromMemory.at(-1) as { confirmed: string[] };
    expect(end.confirmed).toEqual(["t1"]);
    const upserts = fromMemory.flatMap((message) => (message as { t: string; actions?: SyncAction[] }).actions ?? []).filter((action) => action.type === "upsert" && action.model === "issue");
    expect(upserts.map((action) => action.type === "upsert" && [action.id, action.row[2]])).toEqual([
      [ids.issue, "First"],
      [ids.issue, "Second"],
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
    const start = await position(fromTable, session);
    const backupHead = Number((await env.pool.query(`SELECT head FROM clientdb.head WHERE id = 1`)).rows[0].head);
    for (const title of ["Lost 1", "Lost 2"]) {
      const lost = generateId();
      await sequencing.systemWrite([{ type: "create", model: "issue", id: lost, data: { id: lost, teamId: ids.team, title, hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } }], { tenant });
      await sequencing.sequenceNow();
      await follow();
    }

    await env.pool.query(`DELETE FROM clientdb.log WHERE position > $1`, [backupHead]);
    await env.pool.query(`UPDATE clientdb.head SET head = $1 WHERE id = 1`, [backupHead]);
    for (const title of ["Restored 1", "Restored 2", "Restored 3"]) await rename(title);

    const input = { session, clientId: "alice", ...start };
    const expected = await pullAll(fromTable, input);
    expect(JSON.stringify(expected)).toContain("Restored 3");
    expect(JSON.stringify(expected)).not.toContain("Lost");
    expect(await pullAll(sequencing, input)).toEqual(expected);
    expect(await pullAll(following, input)).toEqual(expected);
  });
});
