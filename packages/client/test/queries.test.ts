import { describe, expect, it } from "vitest";
import { ids, setup, tick } from "./helpers";

const interned = (db: ReturnType<typeof setup>["db"]) => (db.$view as unknown as { interned: Map<string, unknown> }).interned.size;

describe("live queries", () => {
  it("range filters and composite sorts stay correct under writes", () => {
    const { db } = setup({ issueCount: 10 });
    const q = db.issue.where({ updatedAt: { gte: 1003, lt: 1008 } }).orderBy("hidden").orderBy("updatedAt", "desc");
    let runs = 0;
    let titles: string[] = [];
    const dispose = db.$reactivity.effect(() => {
      titles = q.all.map((i) => i.title);
      runs++;
    });
    expect(titles).toEqual(["Issue 7", "Issue 6", "Issue 5", "Issue 4", "Issue 3"]);
    db.issue.where({ title: "Issue 5" }).first!.hidden = true;
    expect(titles).toEqual(["Issue 7", "Issue 6", "Issue 4", "Issue 3", "Issue 5"]);
    db.issue.where({ title: "Issue 9" }).first!.updatedAt = 1004;
    expect(titles).toEqual(["Issue 7", "Issue 6", "Issue 4", "Issue 9", "Issue 3", "Issue 5"]);
    const before = runs;
    db.issue.where({ title: "Issue 1" }).first!.title = "unrelated";
    expect(runs).toBe(before);
    dispose();
  });

  it("several changes in one transaction keep sorted results exact", () => {
    const { db } = setup({ issueCount: 6 });
    const q = db.issue.orderBy("updatedAt").limit(4);
    let ids: string[] = [];
    const dispose = db.$reactivity.effect(() => void (ids = q.all.map((i) => i.title)));
    db.$transaction(() => {
      for (const issue of db.issue.all) issue.updatedAt = 2000 - issue.updatedAt;
    });
    expect(ids).toEqual(["Issue 5", "Issue 4", "Issue 3", "Issue 2"]);
    dispose();
  });

  it("releases queries nobody observes (no unbounded caches)", async () => {
    const { db } = setup({ issueCount: 20 });
    for (const issue of db.issue.all) void issue.comments.count;
    for (let i = 0; i < 50; i++) void db.issue.where({ title: `x${i}` }).count;
    const dispose = db.$reactivity.effect(() => void db.team.get(ids.teamA)!.issues.count);
    expect(interned(db)).toBeGreaterThan(50);
    await tick();
    expect(interned(db)).toBe(1);
    dispose();
    await tick();
    expect(interned(db)).toBe(0);
  });

  it("function predicates compose with field filters (non-incremental)", () => {
    const { db } = setup({ issueCount: 10 });
    const q = db.issue.where({ hidden: false }).where((i) => i.title.endsWith("3") || i.title.endsWith("7")).orderBy((i) => -i.updatedAt);
    expect(q.all.map((i) => i.title)).toEqual(["Issue 7", "Issue 3"]);
    let seen: string[] = [];
    const dispose = db.$reactivity.effect(() => void (seen = q.all.map((i) => i.title)));
    db.issue.where({ title: "Issue 3" }).first!.hidden = true;
    expect(seen).toEqual(["Issue 7"]);
    dispose();
  });
});
