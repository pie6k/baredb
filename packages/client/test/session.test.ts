import { describe, expect, expectTypeOf, it } from "vitest";
import { createDatabaseClient, ReadOnlyError, type ReadOnlyClientDb, type SyncPacket } from "@clientdb/client";
import { LoopbackServer } from "@clientdb/client/testing";
import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { declareClaim } from "@clientdb/schema";
import { ids, seedIssues, setup, testReactivity, tick } from "./helpers";

const $staff = declareClaim("staff");

const readOnlyClient = () => {
  const server = new LoopbackServer(issuesSchema);
  const seeded = seedIssues(server);
  let receive: (packet: SyncPacket) => void = () => {};
  const transport = server.connect((packet) => receive(packet));
  const db = createDatabaseClient({ schema: issuesSchema, transport, reactivity: testReactivity, readOnly: true });
  db.$view.setSession({ viewer: { model: "user", id: ids.alice }, claims: [], readOnly: false });
  receive = (packet) => db.$receive(packet);
  for (const model of ["user", "team", "teamMember", "issue", "comment"] as const) db.$ingest(model, server.snapshot(model));
  return { db, server, seeded };
};

describe("db.$session", () => {
  it("reports the verified viewer, claims and read-only flag, reactively", () => {
    const { db } = setup();
    expect(db.$session.viewerId).toBe(ids.alice);
    expect(db.$session.readOnly).toBe(false);
    expect(db.$session.claims).toEqual([]);
    const isStaff = db.$computed(() => {
      return db.$session.hasClaim($staff);
    });
    expect(isStaff.get()).toBe(false);

    db.$view.setSession({ viewer: { model: "user", id: ids.alice }, claims: ["staff"], readOnly: false });
    expect(isStaff.get()).toBe(true);
    expect(db.$session.hasClaim("staff")).toBe(true);
    expect(db.$session.claims).toEqual(["staff"]);

    db.$view.setSession({ viewer: { model: "user", id: ids.bob }, claims: [], readOnly: true });
    expect(isStaff.get()).toBe(false);
    expect(db.$session.viewerId).toBe(ids.bob);
    expect(db.$session.readOnly).toBe(true);
  });
});

describe("read-only clients", () => {
  it("readOnly: true removes writes from the types", () => {
    const { db, seeded } = readOnlyClient();
    expectTypeOf(db).toEqualTypeOf<ReadOnlyClientDb<IssuesSchema>>();
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    expectTypeOf(issue.title).toEqualTypeOf<string>();
    // @ts-expect-error a read-only client has no create
    expect(() => db.issue.create({ teamId: ids.teamA, title: "New" })).toThrow(ReadOnlyError);
    // @ts-expect-error a read-only entity has no update
    expect(() => issue.update({ title: "Changed" })).toThrow(ReadOnlyError);
    expect(() => {
      // @ts-expect-error fields of a read-only entity are readonly
      issue.title = "Changed";
    }).toThrow(ReadOnlyError);
    // @ts-expect-error relations of a read-only entity are read-only too
    expect(() => issue.team!.update({ name: "Renamed" })).toThrow(ReadOnlyError);
    // @ts-expect-error a read-only client has no transactions
    expectTypeOf(db.$transaction).toBeFunction();
  });

  it("writes on a readOnly: true client throw before anything is sent", async () => {
    const { db, server, seeded } = readOnlyClient();
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    expect(() => (issue as unknown as { delete(): void }).delete()).toThrow(/read-only/);
    await tick();
    expect(server.received).toHaveLength(0);
    expect(db.issue.get(issue.id)!.title).toBe("Issue 0");
    expect(db.$session.readOnly).toBe(true);
  });

  it("a session the server reports read-only refuses writes locally", async () => {
    const { db, server, seeded } = setup();
    const issue = db.issue.get(seeded.issueRows[0]!.id)!;
    db.$view.setSession({ viewer: { model: "user", id: ids.alice }, claims: [], readOnly: true });
    expect(() => issue.update({ title: "Changed" })).toThrow(ReadOnlyError);
    expect(() => db.$transaction(() => {
      db.issue.create({ teamId: ids.teamA, title: "New" });
    })).toThrow(ReadOnlyError);
    await tick();
    expect(server.received).toHaveLength(0);

    db.$view.setSession({ viewer: { model: "user", id: ids.alice }, claims: [], readOnly: false });
    await issue.update({ title: "Changed" }).confirmed;
    expect(server.rows.issue!.get(issue.id)!.title).toBe("Changed");
  });
});
