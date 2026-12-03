import { describe, expect, it } from "vitest";
import { createDatabaseClient, type LoadKey } from "@clientdb/client";
import type { RevalidateRequest } from "@clientdb/core";
import { agencySchema, issuesSchema } from "@clientdb/fixtures";
import { createSchema, model, t } from "@clientdb/schema";
import { testReactivity } from "./helpers";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Issues on the device; their comments (a lazy model) come from a fake loader. */
function setup(options: { fail?: boolean } = {}) {
  const calls: LoadKey[][] = [];
  const revalidations: RevalidateRequest[] = [];
  let fail = options.fail ?? false;
  const comments: Record<string, string[]> = { i1: ["first", "second"], i2: ["third"], i3: [] };
  const db = createDatabaseClient({
    schema: issuesSchema,
    network: false,
    reactivity: testReactivity,
    loader: async (loads) => {
      calls.push([...loads]);
      await tick();
      if (fail) throw new Error("offline");
      const actions = loads.flatMap((load) =>
        (comments[String(load.key)] ?? []).map((body, index) => {
          const id = `${String(load.key)}-c${index}`;
          return { type: "upsert" as const, model: "comment", id, stamp: 1, row: [id, load.key, body] };
        }),
      );
      return { actions, covered: [], stamp: 1, tokens: [], planHash: "" };
    },
    revalidate: async (request) => {
      revalidations.push(request);
      return { stamp: 1, syncId: "1", tokens: [], planHash: "", items: request.items.map(() => ({ same: true as const })) };
    },
  });
  db.$ingest("team", [["t1", "Team"]]);
  db.$ingest("issue", ["i1", "i2", "i3"].map((id, index) => [id, "t1", `Issue ${index}`, false, null, index, null, null]));
  return {
    db,
    calls,
    revalidations,
    setFail(next: boolean) {
      fail = next;
    },
  };
}

describe("collections of lazy models load themselves when read", () => {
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
      void issue.comments.get("x");
      void [...issue.comments];
    }
    await issue_settle();
    expect(calls).toHaveLength(1);
    stop();
  });

  it("loads on any read (count, first, get, iteration), also outside a reactive context", async () => {
    const { db, calls } = setup();
    expect(db.issue.get("i1")!.comments.first).toBeNull();
    expect([...db.issue.get("i2")!.comments]).toEqual([]);
    await issue_settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.map((load) => load.key)).toEqual(["i1", "i2"]);
    expect(db.issue.get("i1")!.comments.first?.body).toBe("first");
    expect(db.issue.get("i2")!.comments.get("i2-c0")?.body).toBe("third");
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

  it("covers each load key separately: a member's comments aren't complete because a task's are", async () => {
    const calls: LoadKey[][] = [];
    const stored = [["c1", "k1", "m1", "on k1", false], ["c2", "k2", "m1", "on k2", false]] as const;
    const db = createDatabaseClient({
      schema: agencySchema,
      network: false,
      reactivity: testReactivity,
      loader: async (loads) => {
        calls.push([...loads]);
        const index = agencySchema.meta.comment.fieldIndex;
        const actions = loads.flatMap((load) =>
          stored.filter((row) => row[index[load.field!]!] === load.key).map((row) => ({ type: "upsert" as const, model: "comment", id: row[0], stamp: 1, row: [...row] })),
        );
        return { actions, covered: [], stamp: 1, tokens: [], planHash: "" };
      },
    });
    db.$ingest("member", [["m1", "Ann", "staff", "active", null]]);
    db.$ingest("team", [["t1", "Studio", "open"]]);
    db.$ingest("project", [["p1", "t1", "Site", false, null, null]]);
    db.$ingest("task", ["k1", "k2"].map((id) => [id, "p1", id, "normal", false, null, 1, null, null]));

    await db.task.get("k1")!.comments.preload();
    const authored = db.member.get("m1")!.comments;
    expect(db.task.get("k1")!.comments.status).toBe("complete");
    expect(authored.status).toBe("partial");
    expect(authored.count).toBe(1);
    await issue_settle();
    expect(calls.map((batch) => batch.map((load) => `${load.field}=${String(load.key)}`))).toEqual([["taskId=k1"], ["authorId=m1"]]);
    expect(authored.status).toBe("complete");
    expect(authored.all.map((c) => c.body).sort()).toEqual(["on k1", "on k2"]);
  });
});

describe("invalidate", () => {
  it("revalidates a lazy model by the loads that were complete and the rows it holds, and an eager one whole", async () => {
    const { db, calls, revalidations } = setup();
    await db.issue.get("i1")!.comments.preload();
    db.$receive({ syncId: null, actions: [{ type: "invalidate", models: ["comment"] }] });
    await issue_settle();
    // The key's held rows are read by id too: one it no longer returns may have moved elsewhere.
    expect(revalidations.at(-1)!.items).toEqual([{ key: { model: "comment", field: "issueId", key: "i1" } }, { ids: { model: "comment", ids: ["i1-c0", "i1-c1"] } }]);
    db.$receive({ syncId: null, actions: [{ type: "invalidate", models: ["issue"] }] });
    await issue_settle();
    expect(revalidations.at(-1)!.items).toEqual([{ key: { model: "issue", field: null, key: null } }]);
    expect(calls).toHaveLength(1);
  });
});

describe("lazy models", () => {
  const account = model({ email: t.string().unique(), name: t.string() });
  const post = model({ author: t.belongsTo("account", { inverse: "posts" }), title: t.string() });
  const lazySchema = createSchema({ account, post });
  const accounts = [
    ["a1", "ann@example.com", "Ann"],
    ["a2", "bob@example.com", "Bob"],
  ];
  const posts = [["p1", "a1", "Hello"]];

  function lazySetup() {
    const calls: LoadKey[][] = [];
    const db = createDatabaseClient({
      schema: lazySchema,
      network: false,
      reactivity: testReactivity,
      loader: async (loads) => {
        calls.push([...loads]);
        await tick();
        const actions = loads.flatMap((load) => {
          const meta = lazySchema.meta[load.model as "account" | "post"];
          const rows = load.model === "account" ? accounts : posts;
          return rows.filter((row) => load.field === null || row[meta.fieldIndex[load.field]!] === load.key).map((row) => ({ type: "upsert" as const, model: load.model, id: row[0]!, stamp: 1, row: [...row] }));
        });
        return { actions, covered: [], stamp: 1, tokens: [], planHash: "" };
      },
    });
    return { db, calls };
  }

  it("load a row by id when it is read by id, or through a relation", async () => {
    const { db, calls } = lazySetup();
    expect(db.account.get("a1")).toBeUndefined();
    await issue_settle();
    expect(calls.map((batch) => batch.map((load) => [load.model, load.field, load.key]))).toEqual([[["account", "id", "a1"]]]);
    expect(db.account.get("a1")?.name).toBe("Ann");
    void db.account.get("a1");
    await issue_settle();
    expect(calls).toHaveLength(1);
  });

  it("where({ id }) loads that row, not the whole model", async () => {
    const { db, calls } = lazySetup();
    const byId = db.account.where({ id: "a2" });
    expect(byId.first).toBeNull();
    await issue_settle();
    expect(calls.map((batch) => batch.map((load) => [load.model, load.field, load.key]))).toEqual([[["account", "id", "a2"]]]);
    expect(byId.status).toBe("complete");
    expect(byId.first?.name).toBe("Bob");
    expect(db.account.where({ id: "a2", name: "Ann" }).first).toBeNull();
    expect(db.$view.replica.tables.account!.rows.size).toBe(1);
  });

  it("load by a unique field, by a foreign key, and as a whole for any other read", async () => {
    const { db, calls } = lazySetup();
    const byEmail = db.account.where({ email: "bob@example.com" });
    expect(byEmail.status).toBe("partial");
    void byEmail.first;
    void db.post.where({ authorId: "a1" }).count;
    await issue_settle();
    expect(calls.at(-1)!.map((load) => [load.model, load.field, load.key])).toEqual([
      ["account", "email", "bob@example.com"],
      ["post", "authorId", "a1"],
    ]);
    expect(byEmail.status).toBe("complete");
    expect(byEmail.first?.name).toBe("Bob");

    const named = db.account.where({ name: "Ann" });
    expect(named.status).toBe("partial");
    void named.count;
    void db.account.all;
    await issue_settle();
    expect(calls.at(-1)!.map((load) => [load.model, load.field, load.key])).toEqual([["account", null, null]]);
    expect(named.status).toBe("complete");
    expect(db.account.all.map((entry) => entry.name).sort()).toEqual(["Ann", "Bob"]);
    // Once the whole model is on the device, every read of it is complete.
    expect(db.account.where({ email: "nobody@example.com" }).status).toBe("complete");
  });
});

describe("delete({ ensureUndoable: true })", () => {
  it("fetches the cascading descendants not on the device, then deletes, so undo restores the whole subtree", async () => {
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
