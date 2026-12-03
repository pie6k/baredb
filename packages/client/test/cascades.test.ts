import { describe, expect, it } from "vitest";
import { createDatabaseClient, type LoadKey, type SyncAction } from "@clientdb/client";
import { createSchema, model, t } from "@clientdb/schema";
import { testReactivity } from "./helpers";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A card cascades from its board and from its (optional) assignee; its comments cascade from it. */
const cascadesSchema = createSchema({
  board: model({ name: t.string() }, { load: "eager", archivable: true }),
  person: model({ name: t.string() }, { load: "eager", archivable: true }),
  card: model({
    board: t.belongsTo("board", { inverse: "cards", onDelete: "cascade" }),
    assignee: t.belongsTo("person", { inverse: "cards", onDelete: "cascade" }).nullable(),
    title: t.string(),
  }),
  cardComment: model({ card: t.belongsTo("card", { inverse: "comments", onDelete: "cascade" }), body: t.string() }),
});

const cards = [
  ["k1", "b1", "p1", "both"],
  ["k2", "b2", "p1", "other board"],
  ["k3", "b1", null, "unassigned"],
] as const;
const comments = [
  ["n1", "k1", "on k1"],
  ["n2", "k2", "on k2"],
] as const;

/** Boards and people on the device; cards and their comments (lazy) come from a fake loader. */
function setup(options: { loaded?: boolean } = {}) {
  const calls: LoadKey[][] = [];
  const db = createDatabaseClient({
    schema: cascadesSchema,
    network: false,
    reactivity: testReactivity,
    loader: async (loads) => {
      calls.push([...loads]);
      await tick();
      const actions = loads.flatMap((load): SyncAction[] => {
        if (load.model === "card") {
          const index = load.field === "boardId" ? 1 : load.field === "assigneeId" ? 2 : 0;
          return cards.filter((card) => card[index] === load.key).map((card) => ({ type: "upsert" as const, model: "card", id: card[0], stamp: 1, row: [...card] }));
        }
        return comments.filter((comment) => comment[1] === load.key).map((comment) => ({ type: "upsert" as const, model: "cardComment", id: comment[0], stamp: 1, row: [...comment] }));
      });
      return { actions, covered: [], stamp: 1, tokens: [], planHash: "" };
    },
  });
  db.$ingest("board", [
    ["b1", "Roadmap", null, null],
    ["b2", "Bugs", null, null],
  ]);
  db.$ingest("person", [
    ["p1", "Ann", null, null],
    ["p2", "Bob", null, null],
  ]);
  if (options.loaded !== false) {
    db.$ingest("card", cards.map((card) => [...card]));
    db.$ingest("cardComment", comments.map((comment) => [...comment]));
    for (const key of ["b1", "b2"]) db.$markCovered("card", "boardId", key);
    for (const key of ["p1", "p2"]) db.$markCovered("card", "assigneeId", key);
    for (const key of ["k1", "k2", "k3"]) db.$markCovered("cardComment", "cardId", key);
  }
  return { db, calls };
}

const ids = (rows: readonly { readonly id: string }[]) => rows.map((row) => row.id).sort();

describe('onDelete: "cascade" in the TypeScript schema', () => {
  it("archives a row while any cascading parent is archived, down to its own cascading children", async () => {
    const { db } = setup();
    db.board.get("b1")!.archive();
    expect(["k1", "k2", "k3"].map((id) => db.card.get(id)!.isArchived)).toEqual([true, false, true]);
    expect(db.cardComment.get("n1")!.isArchived).toBe(true);
    db.person.get("p1")!.archive();
    expect(["k1", "k2", "k3"].map((id) => db.card.get(id)!.isArchived)).toEqual([true, true, true]);
    db.board.get("b1")!.unarchive();
    // Still archived through its assignee.
    expect(["k1", "k2", "k3"].map((id) => db.card.get(id)!.isArchived)).toEqual([true, true, false]);
    expect(ids(db.card.all)).toEqual(["k3"]);
    expect(ids(db.card.includeArchived().all)).toEqual(["k1", "k2", "k3"]);
    db.person.get("p1")!.unarchive();
    expect(ids(db.card.all)).toEqual(["k1", "k2", "k3"]);
    expect(db.cardComment.get("n1")!.isArchived).toBe(false);
  });

  it("counts whole models without scanning, in step with their rows through archives, deletes and undo", () => {
    const { db } = setup();
    const check = () => {
      for (const model of ["board", "person", "card", "cardComment"] as const) {
        expect(db[model].count, model).toBe(db[model].all.length);
        expect(db[model].includeArchived().count, `${model} with archived`).toBe(db[model].includeArchived().all.length);
        expect(db[model].isEmpty, `${model} empty`).toBe(db[model].all.length === 0);
      }
    };
    check();
    db.board.get("b1")!.archive();
    check();
    db.person.get("p1")!.archive();
    check();
    db.board.get("b1")!.unarchive();
    check();
    const deleted = db.person.get("p1")!.delete();
    check();
    db.card.create({ boardId: "b2", assigneeId: null, title: "new" });
    check();
    db.$undo();
    check();
    void deleted;
  });

  it("deletes from either cascading parent, and undo restores the whole subtree", () => {
    const { db } = setup();
    const byAssignee = db.person.get("p1")!.delete();
    expect(byAssignee).toMatchObject({ undoable: true, unloadedDescendants: 0 });
    expect(ids(db.card.all)).toEqual(["k3"]);
    expect(db.cardComment.all).toEqual([]);
    db.$undo();
    expect(ids(db.card.all)).toEqual(["k1", "k2", "k3"]);
    expect(ids(db.cardComment.all)).toEqual(["n1", "n2"]);

    const byBoard = db.board.get("b1")!.delete();
    expect(byBoard.undoable).toBe(true);
    expect(ids(db.card.all)).toEqual(["k2"]);
    expect(ids(db.cardComment.all)).toEqual(["n2"]);
    db.$undo();
    expect(ids(db.card.all)).toEqual(["k1", "k2", "k3"]);
    expect(db.card.get("k1")!.assigneeId).toBe("p1");
  });

  it("isn't undoable when cascading children aren't on the device; ensureUndoable loads them by that relation first", async () => {
    const { db, calls } = setup({ loaded: false });
    const result = await db.person.get("p1")!.delete({ ensureUndoable: true });
    expect(result).toMatchObject({ undoable: true, unloadedDescendants: 0 });
    expect(calls.flat().map((load) => [load.model, load.field, load.key])).toEqual([
      ["card", "assigneeId", "p1"],
      ["cardComment", "cardId", "k1"],
      ["cardComment", "cardId", "k2"],
    ]);
    expect(db.card.get("k1")).toBeUndefined();
    db.$undo();
    expect(ids(db.person.get("p1")!.cards.all)).toEqual(["k1", "k2"]);
    expect(ids(db.card.get("k2")!.comments.all)).toEqual(["n2"]);

    const board = db.board.get("b2")!;
    expect(board.delete()).toMatchObject({ undoable: false, unloadedDescendants: 1 });
  });
});
