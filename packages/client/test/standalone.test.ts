import { describe, expect, it, vi } from "vitest";
import * as mobx from "mobx";
import { computed, createDatabaseClient, effect } from "@clientdb/client";
import { issuesSchema } from "@clientdb/fixtures";
import { computed as mobxComputed, effect as mobxEffect, mobxReactivity } from "@clientdb/mobx";
import { expectTypeOf } from "expect-type";
import { generateId, model, schema, t } from "@clientdb/schema";

function seeded(reactivity?: ReturnType<typeof mobxReactivity>) {
  const db = createDatabaseClient({ schema: issuesSchema, network: false, ...(reactivity ? { reactivity } : {}) });
  const teamId = generateId();
  db.$ingest("team", [[teamId, "Team"]]);
  return { db, teamId };
}

describe("db.$computed() and db.$effect()", () => {
  it("follow the client's reactivity, signals or MobX (mobxReactivity() uses the app's mobx)", () => {
    for (const reactivity of [undefined, mobxReactivity()]) {
      const { db, teamId } = seeded(reactivity);
      const name = db.$computed(() => db.team.get(teamId)?.name);
      const seen: (string | undefined)[] = [];
      const stop = db.$effect(() => void seen.push(name.get()));
      db.team.get(teamId)!.update({ name: "Renamed" });
      stop();
      db.team.get(teamId)!.update({ name: "After stop" });
      expect(seen).toEqual(["Team", "Renamed"]);
    }
  });
});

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
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Use db\.\$computed\(\) and db\.\$effect\(\)/));
    } finally {
      warn.mockRestore();
    }
  });
});
