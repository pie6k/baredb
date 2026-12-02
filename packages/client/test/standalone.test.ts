import { describe, expect, it, vi } from "vitest";
import * as mobx from "mobx";
import { computed, createDatabaseClient, effect } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { computed as mobxComputed, effect as mobxEffect, mobxReactivity } from "@clientdb/mobx";
import { expectTypeOf } from "expect-type";
import { generateId, model, schema, t } from "@clientdb/schema";

function seeded(reactivity?: ReturnType<typeof mobxReactivity>) {
  const db = createDatabaseClient({ schema: issuesSchema, sync: false, ...(reactivity ? { reactivity } : {}) });
  const teamId = generateId();
  db.$ingest("team", [[teamId, "Team"]]);
  return { db, teamId };
}

describe("standalone computed() and effect()", () => {
  it("track a client on the built-in signals", () => {
    const { db, teamId } = seeded();
    const name = computed(() => db.team.get(teamId)?.name);
    const seen: (string | undefined)[] = [];
    const stop = effect(() => void seen.push(name.get()));
    db.team.get(teamId)!.update({ name: "Renamed" });
    stop();
    db.team.get(teamId)!.update({ name: "After stop" });
    expect(seen).toEqual(["Team", "Renamed"]);
  });

  it("track a MobX-backed client when imported from @clientdb/mobx", () => {
    const { db, teamId } = seeded(mobxReactivity(mobx));
    const name = mobxComputed(() => db.team.get(teamId)?.name);
    const seen: (string | undefined)[] = [];
    const stop = mobxEffect(() => void seen.push(name.get()));
    db.team.get(teamId)!.update({ name: "Renamed" });
    stop();
    expect(seen).toEqual(["Team", "Renamed"]);
  });

  it("warn once when a signals effect reads a MobX-backed client", () => {
    const { db, teamId } = seeded(mobxReactivity(mobx));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const stop = effect(() => void db.team.get(teamId)?.name);
      stop();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Import computed and effect from @clientdb\/mobx/));
    } finally {
      warn.mockRestore();
    }
  });
});

describe(".viewer() fields", () => {
  const user = model("user", { id: t.id(), name: t.string() });
  const note = model("note", { id: t.id(), authorId: t.uuid().viewer(), body: t.string() });
  const notes = schema({ user, note }, (r) => [r.belongsTo(note, "authorId", user, { as: "author", inverse: "notes" })]);

  it("are left out of create input and filled from the signed-in viewer", () => {
    const db = createDatabaseClient({ schema: notes, sync: false });
    expect(() => db.note.create({ body: "before sign-in" })).toThrow(/set from the signed-in viewer, but no viewer is known yet/);
    db.$view.setViewer({ model: "user", id: "alice" });
    const created = db.note.create({ body: "hello" });
    expect(created.authorId).toBe("alice");
    expect(db.$viewerId).toBe("alice");
    expectTypeOf<Parameters<typeof db.note.create>[0]>().toEqualTypeOf<{ id?: string; body: string }>();
  });
});
