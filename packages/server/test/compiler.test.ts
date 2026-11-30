import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { AccessCompileError, compileAccess, definePermissions, MemoryData, Router, RuleInterpreter } from "@clientdb/server";
import { agencyPermissions } from "./agency";
import { buildWorld, worldShape } from "./world";

describe("access compiler", () => {
  const plan = compileAccess(agencyPermissions);

  it("derives the expected group kinds for the agency domain", () => {
    expect([...plan.kinds.keys()].sort()).toEqual(
      ["org.guest", "public", "task.watcher", "team.lead", "team.member", "user[viewer.status=\"active\"]", "ws.admin", "ws.staff"].sort(),
    );
    expect(plan.kinds.get("team.lead")!.anchor).toMatchObject({ t: "members", anchorModel: "team", source: "teamMembership", viewerField: "memberId" });
    expect(plan.membershipSources.map((s) => s.model).sort()).toEqual(["member", "taskWatcher", "teamMembership"]);
    expect([...plan.viewerFields].sort()).toEqual(["role", "status"]);
    expect(plan.usesPublic).toBe(true);
  });

  it("detects pure-inherit owned models for set-based re-tagging", () => {
    expect(plan.inherit).toEqual({ attachment: { parent: "comment", fk: "commentId" }, teamMembership: { parent: "team", fk: "teamId" } });
  });

  it("drops routes subsumed by broader ones", () => {
    const taskRoutes = plan.routes.task!.filter((r) => r.kind === "team.member");
    expect(taskRoutes).toHaveLength(1);
  });

  it("explains the plan", () => {
    const text = plan.explain();
    expect(text).toContain("task  →  team.lead(project.team)  if sensitivity=\"restricted\"");
    expect(text).toContain("teamMembership.{memberId,teamId,role} → G actions for viewer memberId");
    expect(text).toMatchSnapshot();
  });

  it("rejects rules outside the routable fragment with explanations", () => {
    const build = (read: Parameters<typeof definePermissions<typeof issuesSchema, "user">>[2]) => compileAccess(definePermissions(issuesSchema, { viewer: "user" }, read));
    // Intersection of two viewer paths.
    expect(() =>
      build(({ viewer, and }) => ({
        issue: { read: (i) => and(i.assigneeId.is(viewer.id), i.team.members.some((m) => m.userId.is(viewer.id))) },
      })),
    ).toThrow(/two viewer access paths/);
    // Inequality with the viewer.
    expect(() => build(({ viewer }) => ({ issue: { read: (i) => i.assigneeId.isNot(viewer.id) } }))).toThrow(AccessCompileError);
    // A deny (negated membership) that applies to only some branches.
    expect(() => build(({ viewer, not, or }) => ({ issue: { read: (i) => or(i.assigneeId.is(viewer.id), not(i.team.members.some((m) => m.userId.is(viewer.id)))) } }))).toThrow(/whole rule/);
    // Same name for different access paths.
    expect(() =>
      build(({ viewer, named, or }) => ({
        issue: { read: (i) => or(named("x", i.assigneeId.is(viewer.id)), named("x", i.team.members.some((m) => m.userId.is(viewer.id)))) },
      })),
    ).toThrow(/two different access paths/);
  });

  it("routing ∩ membership agrees with the rule interpreter on random worlds (oracle)", async () => {
    await fc.assert(
      fc.asyncProperty(worldShape, async (shape) => {
        const world = buildWorld(shape);
        const db = new MemoryData();
        for (const [model, rows] of Object.entries(world.rows)) for (const row of rows) db.put(model, row);
        const router = new Router(agencyPermissions, plan, db);
        const oracle = new RuleInterpreter(agencyPermissions, db);
        const viewers = [...world.memberIds, null];
        const viewerGroups = new Map<string | null, Set<string>>();
        for (const viewer of viewers) viewerGroups.set(viewer, new Set(await router.viewerGroups(viewer)));
        for (const [model, rows] of Object.entries(world.rows)) {
          for (const row of rows) {
            const groups = await router.rowGroups(model, row);
            for (const viewer of viewers) {
              const routed = groups.some((g) => viewerGroups.get(viewer)!.has(g));
              const allowed = await oracle.canRead(model, row, { id: viewer });
              if (routed !== allowed) {
                throw new Error(`${model} ${JSON.stringify(row)} viewer=${viewer} routed=${routed} oracle=${allowed} groups=${groups.join(",")} viewerGroups=${[...viewerGroups.get(viewer)!].join(",")}`);
              }
            }
          }
        }
      }),
      { numRuns: 150 },
    );
  });
});
