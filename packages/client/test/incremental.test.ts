import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { generateId } from "@clientdb/schema";
import { ids, setup } from "./helpers";
import { toRowObject } from "@clientdb/core";

type Operation =
  | { t: "create"; team: number; hidden: boolean; updatedAt: number }
  | { t: "update"; pick: number; field: "hidden" | "updatedAt" | "teamId" | "title"; value: number }
  | { t: "delete"; pick: number }
  | { t: "archive"; pick: number }
  | { t: "comment"; pick: number }
  | { t: "server"; pick: number; updatedAt: number };

const op: fc.Arbitrary<Operation> = fc.oneof(
  fc.record({ t: fc.constant("create" as const), team: fc.nat({ max: 1 }), hidden: fc.boolean(), updatedAt: fc.nat({ max: 20 }) }),
  fc.record({ t: fc.constant("update" as const), pick: fc.nat(), field: fc.constantFrom("hidden" as const, "updatedAt" as const, "teamId" as const, "title" as const), value: fc.nat({ max: 20 }) }),
  fc.record({ t: fc.constant("delete" as const), pick: fc.nat() }),
  fc.record({ t: fc.constant("archive" as const), pick: fc.nat() }),
  fc.record({ t: fc.constant("comment" as const), pick: fc.nat() }),
  fc.record({ t: fc.constant("server" as const), pick: fc.nat(), updatedAt: fc.nat({ max: 20 }) }),
);

describe("incremental collections", () => {
  it("observed collections always equal a brute-force evaluation", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 40 }), async (operations) => {
        const { db, server } = setup({ issueCount: 4 });
        const teamIds = [ids.teamA, ids.teamB];
        const collections = {
          visibleByTeam: () => db.team.get(ids.teamA)!.issues.where({ hidden: false }),
          sortedTop3: () => db.issue.orderBy("updatedAt", "desc").limit(3),
          allSorted: () => db.issue.orderBy("updatedAt"),
          archived: () => db.issue.archived,
          withArchived: () => db.issue.includeArchived().where({ teamId: ids.teamB }),
        };
        const observed = Object.fromEntries(Object.entries(collections).map(([k, f]) => [k, f()]));
        let commentsCollection: ReturnType<typeof db.issue.all[number]["comments"]["where"]> | null = null;
        let commentsParent: string | null = null;
        const results = new Map<string, string[]>();
        let runs = 0;
        const disposers = Object.entries(observed).map(([key, collection]) =>
          db.$reactivity.effect(() => {
            runs++;
            results.set(key, collection.all.map((e) => e.id));
          }),
        );

        const reference = () => {
          const store = db.$view.replica.tables.issue!;
          const rows = [...store.rows.values()].filter((r) => r.visible).map((r) => toRowObject(store.meta, r.data));
          const cmp = (field: string, desc: boolean) => (a: Record<string, unknown>, b: Record<string, unknown>) => {
            const x = a[field] as number;
            const y = b[field] as number;
            if (x !== y) return desc ? y - x : x - y;
            return (a.id as string) < (b.id as string) ? -1 : 1;
          };
          const live = rows.filter((r) => r.archivedAt == null);
          return {
            visibleByTeam: live.filter((r) => r.teamId === ids.teamA && r.hidden === false).sort(cmp("id", false)).map((r) => r.id as string),
            sortedTop3: live.sort(cmp("updatedAt", true)).slice(0, 3).map((r) => r.id as string),
            allSorted: [...live].sort(cmp("updatedAt", false)).map((r) => r.id as string),
            archived: rows.filter((r) => r.archivedAt != null).sort(cmp("id", false)).map((r) => r.id as string),
            withArchived: rows.filter((r) => r.teamId === ids.teamB).sort(cmp("id", false)).map((r) => r.id as string),
          };
        };
        const byId = (list: string[]) => [...list].sort();

        for (const step of operations) {
          const issues = db.issue.includeArchived().all;
          const target = issues.length ? issues[(step as { pick?: number }).pick! % issues.length] : undefined;
          switch (step.t) {
            case "create":
              db.issue.create({ id: generateId(), teamId: teamIds[step.team]!, title: "x", hidden: step.hidden, updatedAt: step.updatedAt });
              break;
            case "update":
              if (!target) break;
              if (step.field === "teamId") target.update({ teamId: teamIds[step.value % 2]! });
              else if (step.field === "hidden") target.update({ hidden: step.value % 2 === 0 });
              else if (step.field === "title") target.update({ title: `t${step.value}` });
              else target.update({ updatedAt: step.value });
              break;
            case "delete":
              if (target && !target.isDeleted) target.delete();
              break;
            case "archive":
              if (target) {
                if (target.archivedAt == null) target.archive();
                else target.unarchive();
              }
              break;
            case "comment":
              if (!target) break;
              db.comment.create({ issueId: target.id, body: "c" });
              db.$markCovered("comment", "issueId", target.id);
              if (!commentsCollection) {
                commentsParent = target.id;
                commentsCollection = target.comments.where({ body: "c" });
                disposers.push(db.$reactivity.effect(() => results.set("comments", commentsCollection!.all.map((c) => c.id))));
              }
              break;
            case "server":
              if (target && !target.isDeleted) server.serverWrite({ type: "update", model: "issue", id: target.id, data: { updatedAt: step.updatedAt } });
              break;
          }
          await new Promise((r) => setTimeout(r, 0));
          const expected = reference();
          for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
            const ordered = key === "sortedTop3" || key === "allSorted";
            const actual = results.get(key)!;
            expect(ordered ? actual : byId(actual), `${key} after ${JSON.stringify(step)}`).toEqual(ordered ? expected[key] : byId(expected[key]));
            expect(observed[key]!.all.map((e) => e.id)).toEqual(actual);
          }
          if (commentsCollection && commentsParent) {
            const parent = db.$view.replica.tables.issue!.rows.get(commentsParent);
            const parentArchived = parent?.visible && parent.data[db.$view.replica.tables.issue!.archivedAt] != null;
            const store = db.$view.replica.tables.comment!;
            const exp = parentArchived ? [] : [...store.rows.values()].filter((r) => r.visible && r.data[store.meta.fieldIndex.issueId!] === commentsParent).map((r) => r.id);
            expect(byId(results.get("comments")!)).toEqual(byId(exp));
          }
        }
        expect(runs).toBeGreaterThan(0);
        for (const dispose of disposers) dispose();
      }),
      { numRuns: 60 },
    );
  });

  it("an irrelevant field write does not notify observers of a large filtered collection", () => {
    const { db } = setup({ issueCount: 2000 });
    const visible = db.team.get(ids.teamA)!.issues.where({ hidden: false }).orderBy("updatedAt");
    let runs = 0;
    const dispose = db.$reactivity.effect(() => {
      void visible.all;
      runs++;
    });
    const target = db.issue.all[100]!;
    target.title = "irrelevant";
    target.title = "still irrelevant";
    expect(runs).toBe(1);
    target.updatedAt = -1;
    expect(runs).toBe(2);
    expect(visible.first!.id).toBe(target.id);
    dispose();
  });
});
