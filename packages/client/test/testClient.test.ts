import { describe, expect, it } from "vitest";
import { createTestClient } from "@clientdb/client/testing";
import { issuesSchema } from "@clientdb/fixtures";
import { testReactivity } from "./helpers";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe("createTestClient", () => {
  it("starts with the seeded rows and confirms writes", async () => {
    const { db, server } = createTestClient(issuesSchema, { reactivity: testReactivity, seed: { team: [{ id: "team-core", name: "Core" }] } });
    expect(db.team.get("team-core")?.name).toBe("Core");
    await db.team.get("team-core")!.update({ name: "Core team" }).confirmed;
    expect(server.rows.team!.get("team-core")!.name).toBe("Core team");
  });

  it("shares a server between devices, with latency and offline periods", async () => {
    const laptop = createTestClient(issuesSchema, { reactivity: testReactivity, seed: { team: [{ id: "t1", name: "A" }] }, latencyMs: 5 });
    const phone = createTestClient(issuesSchema, { reactivity: testReactivity, server: laptop.server, latencyMs: 5 });
    expect(phone.db.team.get("t1")?.name).toBe("A");
    phone.setOnline(false);
    laptop.db.team.get("t1")!.update({ name: "From the laptop" });
    const offline = phone.db.team.create({ name: "Made offline" });
    await tick(30);
    expect(phone.db.team.get("t1")?.name).toBe("A");
    expect(laptop.db.team.get(offline.id)).toBeUndefined();
    phone.setOnline(true);
    await tick(30);
    expect(phone.db.team.get("t1")?.name).toBe("From the laptop");
    expect(laptop.db.team.get(offline.id)?.name).toBe("Made offline");
  });
});
