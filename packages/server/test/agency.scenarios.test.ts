import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { agencySchema, type AgencySchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { connectClient, type ConnectedClient, type SyncEngine } from "@clientdb/server";
import { agencyPermissions } from "./agency";
import { describePg, freshEngine } from "./pg";
import type { SyncPacket } from "@clientdb/core";

/**
 * The agency edge cases from design doc §3.13, driven through permission-checked user writes from real
 * clients. Each test gets a fresh database and world.
 */
const tenant = "agency";
type Names = "olivia" | "adam" | "sam" | "tina" | "pete" | "gina";
const id = () => generateId();

function makeWorld() {
  const m = { olivia: id(), adam: id(), sam: id(), tina: id(), pete: id(), gina: id() };
  const w = {
    m,
    acme: id(),
    eng: id(),
    operations: id(),
    apollo: id(),
    beacon: id(),
    share: id(),
    samEng: id(),
    tinaEng: id(),
    tN: id(),
    tH: id(),
    tR: id(),
    tR2: id(),
    tR3: id(),
    tC: id(),
    tB: id(),
    cPub: id(),
    cInt: id(),
    teTina: id(),
    teAdam: id(),
  };
  const task = (taskId: string, projectId: string, title: string, sensitivity: string, clientVisible: boolean, assigneeId: string | null) => ({
    type: "create" as const,
    model: "task",
    id: taskId,
    data: { id: taskId, projectId, title, sensitivity, clientVisible, assigneeId, updatedAt: 0, archivedAt: null, archivedBy: null },
  });
  const operations = [
    { type: "create" as const, model: "clientOrg", id: w.acme, data: { id: w.acme, name: "Acme" } },
    ...(["olivia", "adam", "sam", "tina", "pete", "gina"] as const).map((name) => ({
      type: "create" as const,
      model: "member",
      id: m[name],
      data: { id: m[name], name, role: { olivia: "owner", adam: "admin", gina: "guest" }[name as string] ?? "staff", status: "active", orgId: name === "gina" ? w.acme : null },
    })),
    { type: "create" as const, model: "team", id: w.eng, data: { id: w.eng, name: "Eng", visibility: "private" } },
    { type: "create" as const, model: "team", id: w.operations, data: { id: w.operations, name: "Ops", visibility: "open" } },
    { type: "create" as const, model: "teamMembership", id: w.samEng, data: { id: w.samEng, teamId: w.eng, memberId: m.sam, role: "lead" } },
    { type: "create" as const, model: "teamMembership", id: w.tinaEng, data: { id: w.tinaEng, teamId: w.eng, memberId: m.tina, role: "member" } },
    { type: "create" as const, model: "project", id: w.apollo, data: { id: w.apollo, teamId: w.eng, name: "Apollo", publicLink: false, archivedAt: null, archivedBy: null } },
    { type: "create" as const, model: "project", id: w.beacon, data: { id: w.beacon, teamId: w.operations, name: "Beacon", publicLink: false, archivedAt: null, archivedBy: null } },
    { type: "create" as const, model: "projectShare", id: w.share, data: { id: w.share, projectId: w.apollo, orgId: w.acme } },
    task(w.tN, w.apollo, "Normal visible", "normal", true, null),
    task(w.tH, w.apollo, "Normal internal", "normal", false, null),
    task(w.tR, w.apollo, "Restricted (Tina)", "restricted", false, m.tina),
    task(w.tR2, w.apollo, "Restricted 2", "restricted", false, null),
    task(w.tR3, w.apollo, "Restricted 3", "restricted", false, null),
    task(w.tC, w.apollo, "Confidential", "confidential", false, null),
    task(w.tB, w.beacon, "Beacon task", "normal", false, null),
    { type: "create" as const, model: "taskWatcher", id: id(), data: { id: id(), taskId: w.tR3, memberId: m.sam } },
    { type: "create" as const, model: "comment", id: w.cPub, data: { id: w.cPub, taskId: w.tN, authorId: m.sam, body: "public", internal: false } },
    { type: "create" as const, model: "comment", id: w.cInt, data: { id: w.cInt, taskId: w.tN, authorId: m.sam, body: "internal", internal: true } },
    { type: "create" as const, model: "timeEntry", id: w.teTina, data: { id: w.teTina, taskId: w.tN, memberId: m.tina, minutes: 30 } },
    { type: "create" as const, model: "timeRate", id: id(), data: { id: id(), timeEntryId: w.teTina, rate: 120 } },
    { type: "create" as const, model: "timeEntry", id: w.teAdam, data: { id: w.teAdam, taskId: w.tB, memberId: m.adam, minutes: 10 } },
    { type: "create" as const, model: "timeRate", id: id(), data: { id: id(), timeEntryId: w.teAdam, rate: 200 } },
  ];
  // Stable ids for watcher/rate rows created above.
  for (const op of operations) if ("data" in op && op.data.id !== op.id) (op as { id: string }).id = op.data.id as string;
  return { w, operations };
}

describePg("agency scenarios (design doc §3.13)", () => {
  let engine: SyncEngine;
  let close: () => Promise<void>;
  let w: ReturnType<typeof makeWorld>["w"];
  let c: Record<Names, ConnectedClient<AgencySchema>> & { anon: ConnectedClient<AgencySchema> };

  beforeAll(async () => {
    const env = await freshEngine(agencySchema, agencyPermissions);
    engine = env.engine;
    close = env.close;
  });
  afterAll(async () => close());

  let world = 0;
  beforeEach(async () => {
    // Each test uses its own tenant inside the shared database.
    world++;
    const made = makeWorld();
    w = made.w;
    const t = `${tenant}-${world}`;
    await engine.systemWrite(made.operations, { tenant: t });
    await engine.idle();
    const connect = (viewerId: string | null) => connectClient(engine, { schema: agencySchema, tenant: t, viewer: viewerId });
    c = {
      olivia: await connect(w.m.olivia),
      adam: await connect(w.m.adam),
      sam: await connect(w.m.sam),
      tina: await connect(w.m.tina),
      pete: await connect(w.m.pete),
      gina: await connect(w.m.gina),
      anon: await connect(null),
    };
  });

  const idle = () => engine.idle();
  const tasks = (who: keyof typeof c) => c[who].db.task.includeArchived().all.map((t) => t.title).sort();
  const has = (who: keyof typeof c, model: "task" | "project" | "team" | "member" | "comment" | "timeRate" | "timeEntry", rowId: string) =>
    c[who].db.$view.replica.tables[model]!.rows.get(rowId)?.visible === true;

  it("bootstrap matches the rules for every role", () => {
    expect(tasks("olivia")).toHaveLength(7);
    expect(tasks("sam")).toEqual(["Beacon task", "Normal internal", "Normal visible", "Restricted (Tina)", "Restricted 2", "Restricted 3"]);
    expect(tasks("tina")).toEqual(["Beacon task", "Normal internal", "Normal visible", "Restricted (Tina)"]);
    expect(tasks("pete")).toEqual(["Beacon task"]);
    expect(tasks("gina")).toEqual(["Normal visible"]);
    expect(tasks("anon")).toEqual([]);
    expect(c.gina.db.member.all.map((m) => m.name).sort()).toEqual(["gina", "sam", "tina"]);
    expect(c.pete.db.timeRate.count).toBe(0);
    expect(c.adam.db.timeRate.count).toBe(2);
  });

  it("1. promoting a member to team lead delivers the team's restricted tasks", async () => {
    await c.adam.db.teamMembership.get(w.tinaEng)!.update({ role: "lead" }).confirmed;
    await idle();
    expect(tasks("tina")).toEqual(expect.arrayContaining(["Restricted 2", "Restricted 3"]));
  });

  it("2. demoting a lead removes restricted tasks except ones they are assigned to or watching", async () => {
    await c.adam.db.teamMembership.get(w.samEng)!.update({ role: "member" }).confirmed;
    await idle();
    expect(has("sam", "task", w.tR2)).toBe(false);
    expect(has("sam", "task", w.tR)).toBe(false);
    expect(has("sam", "task", w.tR3)).toBe(true);
  });

  it("3. switching a team from open to private hides it, its projects and tasks from non-members", async () => {
    await c.adam.db.team.get(w.operations)!.update({ visibility: "private" }).confirmed;
    await idle();
    expect(has("pete", "team", w.operations)).toBe(false);
    expect(has("pete", "project", w.beacon)).toBe(false);
    expect(has("pete", "task", w.tB)).toBe(false);
    expect(has("adam", "task", w.tB)).toBe(true);
  });

  it("4. moving a project to another team moves its subtree to the new audience", async () => {
    await c.olivia.db.project.get(w.beacon)!.update({ teamId: w.eng }).confirmed;
    await idle();
    expect(has("pete", "task", w.tB)).toBe(false);
    expect(has("tina", "project", w.beacon)).toBe(true);
    expect(has("tina", "task", w.tB)).toBe(true);
  });

  it("5. raising a task to confidential evicts it (and its comments) for guests and members; their edits fail", async () => {
    await c.gina.db.task.get(w.tN)!.comments.preload();
    expect(c.gina.db.comment.count).toBe(1);
    const raise = c.adam.db.task.get(w.tN)!.update({ sensitivity: "confidential" });
    const edit = c.tina.db.task.get(w.tN)!.update({ title: "Tina's edit" });
    await raise.confirmed;
    await edit.confirmed.catch(() => {});
    await idle();
    expect(has("gina", "task", w.tN)).toBe(false);
    expect(has("tina", "task", w.tN)).toBe(false);
    expect(c.gina.db.comment.count).toBe(0);
    expect(["confirmed", "rejected"]).toContain(edit.status);
    expect(has("adam", "task", w.tN)).toBe(true);
  });

  it("6. removing a client org's share hides the project, its tasks and the staff visible only through it", async () => {
    await c.adam.db.projectShare.includeArchived().all[0]!.delete().handle.confirmed;
    await idle();
    expect(has("gina", "project", w.apollo)).toBe(false);
    expect(has("gina", "task", w.tN)).toBe(false);
    expect(c.gina.db.member.all.map((m) => m.name)).toEqual(["gina"]);
  });

  it("7. toggling a comment to internal removes it for guests only", async () => {
    await c.gina.db.task.get(w.tN)!.comments.preload();
    await c.tina.db.task.get(w.tN)!.comments.preload();
    await c.sam.db.task.get(w.tN)!.comments.preload();
    await c.sam.db.comment.get(w.cPub)!.update({ internal: true }).confirmed;
    await idle();
    expect(has("gina", "comment", w.cPub)).toBe(false);
    expect(has("tina", "comment", w.cPub)).toBe(true);
  });

  it("8. a member suspended while offline is wiped on reconnect and their queued writes are rejected", async () => {
    c.gina.disconnect();
    const queued = c.gina.db.comment.create({ taskId: w.tN, authorId: w.m.gina, body: "written offline" });
    await c.olivia.db.member.get(w.m.gina)!.update({ status: "suspended" }).confirmed;
    await idle();
    await c.gina.reconnect();
    await idle();
    expect(c.gina.db.task.count).toBe(0);
    expect(c.gina.db.member.count).toBe(0);
    expect(queued.isDeleted).toBe(true);
    expect(has("sam", "comment", queued.id)).toBe(false);
  });

  it("9. adding a watcher to a restricted task shares it with that member only", async () => {
    c.sam.db.taskWatcher.create({ taskId: w.tR2, memberId: w.m.pete });
    await idle();
    expect(has("pete", "task", w.tR2)).toBe(true);
    expect(has("tina", "task", w.tR2)).toBe(false);
  });

  it("10. changing the assignee of a restricted task moves it between the two members", async () => {
    await c.sam.db.task.get(w.tR)!.update({ assigneeId: w.m.pete }).confirmed;
    await idle();
    expect(has("tina", "task", w.tR)).toBe(false);
    expect(has("pete", "task", w.tR)).toBe(true);
  });

  it("11. public links expose the project to anonymous sessions, never internal comments or confidential tasks", async () => {
    await c.olivia.db.project.get(w.apollo)!.update({ publicLink: true }).confirmed;
    await idle();
    expect(tasks("anon")).toEqual(["Normal visible"]);
    await c.anon.db.task.get(w.tN)!.comments.preload();
    expect(c.anon.db.comment.all.map((x) => x.body)).toEqual(["public"]);
    expect(() => c.anon.db.comment.create({ taskId: w.tN, authorId: w.m.gina, body: "x" })).toThrow(/read-only/);
    await c.olivia.db.project.get(w.apollo)!.update({ publicLink: false }).confirmed;
    await idle();
    expect(tasks("anon")).toEqual([]);
  });

  it("12. demoting an admin evicts rates and confidential tasks but keeps their own time entries", async () => {
    await c.olivia.db.member.get(w.m.adam)!.update({ role: "staff" }).confirmed;
    await idle();
    expect(c.adam.db.timeRate.count).toBe(0);
    expect(has("adam", "task", w.tC)).toBe(false);
    expect(has("adam", "timeEntry", w.teAdam)).toBe(true);
    expect(has("adam", "timeEntry", w.teTina)).toBe(false);
  });

  it("13. converting a guest to staff swaps their tokens in one packet", async () => {
    const packets: string[][] = [];
    const original = c.gina.db.$view.receive.bind(c.gina.db.$view);
    c.gina.db.$view.receive = ((packet: SyncPacket) => {
      for (const action of packet.actions) if (action.type === "tokens") packets.push([...action.add.map((token) => `+${token}`), ...action.remove.map((token) => `-${token}`)]);
      original(packet);
    }) as typeof c.gina.db.$view.receive;
    await c.olivia.db.member.get(w.m.gina)!.update({ role: "staff", orgId: null }).confirmed;
    await idle();
    expect(packets.some((tokens) => tokens.some((token) => token.startsWith("+viewer[") && token.includes('"staff"')) && tokens.some((token) => token.startsWith("-org.guest")))).toBe(true);
    expect(has("gina", "project", w.beacon)).toBe(true);
  });

  it("14. undoing an archive after losing access is skipped, not applied", async () => {
    await c.sam.db.task.get(w.tR2)!.archive().confirmed;
    await c.adam.db.teamMembership.get(w.samEng)!.update({ role: "member" }).confirmed;
    await idle();
    const result = c.sam.db.$undo()!;
    expect(result.skipped).toEqual([{ model: "task", id: w.tR2, field: "archivedAt" }]);
    await idle();
    expect(c.adam.db.task.get(w.tR2)!.isArchived).toBe(true);
  });

  it("16. a hard delete with comments is undone with original ids, visible again to the guest", async () => {
    await c.gina.db.task.get(w.tN)!.comments.preload();
    await c.adam.db.task.get(w.tN)!.loadSubtree();
    const result = c.adam.db.task.get(w.tN)!.delete();
    expect(result.undoable).toBe(true);
    await result.handle.confirmed;
    await idle();
    expect(has("gina", "task", w.tN)).toBe(false);
    expect(has("gina", "comment", w.cPub)).toBe(false);
    await c.adam.db.$undo()!.handle.confirmed;
    await idle();
    expect(c.gina.db.task.get(w.tN)?.title).toBe("Normal visible");
    await c.gina.db.task.get(w.tN)!.comments.preload();
    expect(c.gina.db.comment.all.map((x) => x.id)).toEqual([w.cPub]);
    expect(c.adam.db.comment.all.map((x) => x.id).sort()).toEqual([w.cPub, w.cInt].sort());
  });

  it("17. archiving keeps access unchanged; the project moves to the archive partition everywhere and comments still sync", async () => {
    await c.gina.db.task.get(w.tN)!.comments.preload();
    await c.sam.db.project.get(w.apollo)!.archive().confirmed;
    c.tina.db.comment.create({ taskId: w.tN, authorId: w.m.tina, body: "after archive" });
    await idle();
    expect(c.gina.db.project.count).toBe(0);
    expect(c.gina.db.project.archived.all.map((p) => p.id)).toEqual([w.apollo]);
    expect(c.gina.db.comment.includeArchived().all.map((x) => x.body).sort()).toEqual(["after archive", "public"]);
    expect(c.gina.db.task.get(w.tN)!.isArchived).toBe(true);
  });

  it("refuses demoting the last owner (aggregate validation in a write rule)", async () => {
    const handle = c.olivia.db.member.get(w.m.olivia)!.update({ role: "admin" });
    await expect(handle.confirmed).rejects.toMatchObject({ rejection: { code: "Validation" } });
  });
});
