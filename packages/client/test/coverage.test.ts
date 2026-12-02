import { describe, expect, it } from "vitest";
import { createDatabaseClient, type CoverageLoad } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { testReactivity } from "./helpers";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Issues on the device; their comments (a partially loaded model) come from a fake loader. */
function setup(options: { fail?: boolean } = {}) {
  const calls: CoverageLoad[][] = [];
  let fail = options.fail ?? false;
  const comments: Record<string, string[]> = { i1: ["first", "second"], i2: ["third"], i3: [] };
  const db = createDatabaseClient({
    schema: issuesSchema,
    sync: false,
    reactivity: testReactivity,
    loader: async (loads) => {
      calls.push([...loads]);
      await tick();
      if (fail) throw new Error("offline");
      const actions = loads.flatMap((load) =>
        (comments[String(load.key)] ?? []).map((body, index) => {
          const id = `${String(load.key)}-c${index}`;
          return { type: "upsert" as const, model: "comment", id, revision: 1, row: [id, load.key, body] };
        }),
      );
      db.$receive({ syncId: null, actions });
    },
  });
  db.$ingest("team", [["t1", "Team"]]);
  db.$ingest("issue", ["i1", "i2", "i3"].map((id, index) => [id, "t1", `Issue ${index}`, false, null, index, null, null]));
  return {
    db,
    calls,
    setFail(next: boolean) {
      fail = next;
    },
  };
}

describe("partially loaded collections load themselves when read", () => {
  it("batches the reads of one tick into one request, fetches each coverage once, and fills in reactively", async () => {
    const { db, calls } = setup();
    const issues = db.issue.orderBy("updatedAt").all;
    const seen: number[][] = [];
    const stop = db.$reactivity.effect(() => {
      // Like a list whose rows each read a relation.
      seen.push(issues.map((issue) => issue.comments.count));
    });
    expect(seen).toEqual([[0, 0, 0]]);
    expect(issues[0]!.comments.status).toBe("loading");
    expect(issues[0]!.comments.isLoading).toBe(true);
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.map((load) => [load.model, load.field, load.key])).toEqual([
      ["comment", "issueId", "i1"],
      ["comment", "issueId", "i2"],
      ["comment", "issueId", "i3"],
    ]);
    await tick();
    await tick();
    expect(seen.at(-1)).toEqual([2, 1, 0]);
    expect(issues[0]!.comments.status).toBe("complete");
    expect(issues[0]!.comments.isLoading).toBe(false);

    // Read again, in every way: nothing is fetched twice.
    for (const issue of issues) {
      void issue.comments.all;
      void issue.comments.first;
      void issue.comments.last;
      void issue.comments.isEmpty;
      void issue.comments.findById("x");
      void [...issue.comments];
    }
    await issue_settle();
    expect(calls).toHaveLength(1);
    stop();
  });

  it("loads on any read (count, first, findById, iteration), also outside a reactive context", async () => {
    const { db, calls } = setup();
    expect(db.issue.get("i1")!.comments.first).toBeNull();
    expect([...db.issue.get("i2")!.comments]).toEqual([]);
    await issue_settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.map((load) => load.key)).toEqual(["i1", "i2"]);
    expect(db.issue.get("i1")!.comments.first?.body).toBe("first");
    expect(db.issue.get("i2")!.comments.findById("i2-c0")?.body).toBe("third");
  });

  it("preload() fetches without reading, shares a pending fetch, and retries a failed one", async () => {
    const { db, calls, setFail } = setup({ fail: true });
    const comments = db.issue.get("i1")!.comments;
    void comments.count;
    await issue_settle();
    expect(calls).toHaveLength(1);
    expect(comments.status).toBe("partial");
    // A failure isn't retried by reads (no request loop), only by preload().
    void comments.count;
    await issue_settle();
    expect(calls).toHaveLength(1);
    setFail(false);
    const first = comments.preload();
    const second = comments.preload();
    await Promise.all([first, second]);
    expect(calls).toHaveLength(2);
    expect(comments.count).toBe(2);
    await comments.preload();
    expect(calls).toHaveLength(2);
  });
});

describe("delete({ ensureUndoable: true })", () => {
  it("fetches the owned descendants not on the device, then deletes, so undo restores the whole subtree", async () => {
    const { db, calls } = setup();
    const result = await db.issue.get("i1")!.delete({ ensureUndoable: true });
    expect(result).toMatchObject({ undoable: true, unloadedDescendants: 0 });
    expect(calls.map((batch) => batch.map((load) => load.key))).toEqual([["i1"]]);
    expect(db.issue.get("i1")).toBeUndefined();
    db.$undo();
    expect(db.issue.get("i1")!.comments.count).toBe(2);
  });

  it("without it, deletes at once and reports whether undo is complete", () => {
    const { db, calls } = setup();
    const result = db.issue.get("i2")!.delete();
    expect(result).toMatchObject({ undoable: false, unloadedDescendants: 1 });
    expect(calls).toEqual([]);
  });
});

async function issue_settle() {
  for (let i = 0; i < 4; i++) await tick();
}
