import fc from "fast-check";
import { generateId } from "@clientdb/schema";
import type { RowObject } from "@clientdb/server";

/** Deterministic agency worlds for property tests (ids are stable per seed). */
export interface World {
  readonly rows: Record<string, RowObject[]>;
  readonly memberIds: string[];
}

export interface WorldShape {
  members: { role: "owner" | "admin" | "staff" | "guest"; status: "active" | "suspended"; org: number }[];
  orgs: number;
  teams: { visibility: "open" | "private" }[];
  memberships: { member: number; team: number; role: "lead" | "member" }[];
  projects: { team: number; publicLink: boolean }[];
  shares: { project: number; org: number }[];
  tasks: { project: number; sensitivity: "normal" | "restricted" | "confidential"; clientVisible: boolean; assignee: number | null }[];
  watchers: { task: number; member: number }[];
  comments: { task: number; author: number; internal: boolean }[];
  timeEntries: { task: number; member: number }[];
}

const pick = <T>(n: number) => fc.nat({ max: Math.max(0, n - 1) }) as fc.Arbitrary<number> & { __t?: T };

export const worldShape: fc.Arbitrary<WorldShape> = fc
  .record({ memberCount: fc.integer({ min: 2, max: 6 }), orgs: fc.integer({ min: 1, max: 2 }), teamCount: fc.integer({ min: 1, max: 3 }) })
  .chain(({ memberCount, orgs, teamCount }) =>
    fc
      .record({
        members: fc.array(
          fc.record({
            role: fc.constantFrom("owner", "admin", "staff", "staff", "guest", "guest") as fc.Arbitrary<"owner" | "admin" | "staff" | "guest">,
            status: fc.constantFrom("active", "active", "active", "suspended") as fc.Arbitrary<"active" | "suspended">,
            org: pick(orgs),
          }),
          { minLength: memberCount, maxLength: memberCount },
        ),
        teams: fc.array(fc.record({ visibility: fc.constantFrom("open", "private") as fc.Arbitrary<"open" | "private"> }), { minLength: teamCount, maxLength: teamCount }),
        memberships: fc.array(fc.record({ member: pick(memberCount), team: pick(teamCount), role: fc.constantFrom("lead", "member") as fc.Arbitrary<"lead" | "member"> }), { maxLength: 8 }),
        projects: fc.array(fc.record({ team: pick(teamCount), publicLink: fc.boolean() }), { minLength: 1, maxLength: 3 }),
      })
      .chain((base) =>
        fc
          .record({
            shares: fc.array(fc.record({ project: pick(base.projects.length), org: pick(orgs) }), { maxLength: 3 }),
            tasks: fc.array(
              fc.record({
                project: pick(base.projects.length),
                sensitivity: fc.constantFrom("normal", "normal", "restricted", "confidential") as fc.Arbitrary<"normal" | "restricted" | "confidential">,
                clientVisible: fc.boolean(),
                assignee: fc.option(pick(memberCount), { nil: null }),
              }),
              { minLength: 1, maxLength: 5 },
            ),
          })
          .chain((more) =>
            fc
              .record({
                watchers: fc.array(fc.record({ task: pick(more.tasks.length), member: pick(memberCount) }), { maxLength: 3 }),
                comments: fc.array(fc.record({ task: pick(more.tasks.length), author: pick(memberCount), internal: fc.boolean() }), { maxLength: 5 }),
                timeEntries: fc.array(fc.record({ task: pick(more.tasks.length), member: pick(memberCount) }), { maxLength: 3 }),
              })
              .map((last) => ({ ...base, ...more, ...last, orgs })),
          ),
      ),
  );

export function buildWorld(shape: WorldShape): World {
  const orgIds = Array.from({ length: shape.orgs }, () => generateId());
  const memberIds = shape.members.map(() => generateId());
  const teamIds = shape.teams.map(() => generateId());
  const projectIds = shape.projects.map(() => generateId());
  const taskIds = shape.tasks.map(() => generateId());
  const commentIds = shape.comments.map(() => generateId());
  const entryIds = shape.timeEntries.map(() => generateId());
  const seen = new Set<string>();
  const unique = (key: string) => (seen.has(key) ? false : (seen.add(key), true));
  return {
    memberIds,
    rows: {
      clientOrg: orgIds.map((id, i) => ({ id, name: `Org ${i}` })),
      member: shape.members.map((m, i) => ({ id: memberIds[i], name: `M${i}`, role: m.role, status: m.status, orgId: m.role === "guest" ? orgIds[m.org] : null })),
      memberPrivate: memberIds.map((memberId, i) => ({ id: generateId(), memberId, email: `m${i}@x.test` })),
      team: shape.teams.map((t, i) => ({ id: teamIds[i], name: `T${i}`, visibility: t.visibility })),
      teamMembership: shape.memberships
        .filter((m) => unique(`tm:${m.member}:${m.team}`))
        .map((m) => ({ id: generateId(), teamId: teamIds[m.team], memberId: memberIds[m.member], role: m.role })),
      project: shape.projects.map((p, i) => ({ id: projectIds[i], teamId: teamIds[p.team], name: `P${i}`, publicLink: p.publicLink, archivedAt: null, archivedBy: null })),
      projectShare: shape.shares.filter((s) => unique(`ps:${s.project}:${s.org}`)).map((s) => ({ id: generateId(), projectId: projectIds[s.project], orgId: orgIds[s.org] })),
      task: shape.tasks.map((t, i) => ({
        id: taskIds[i],
        projectId: projectIds[t.project],
        title: `Task ${i}`,
        sensitivity: t.sensitivity,
        clientVisible: t.clientVisible,
        assigneeId: t.assignee === null ? null : memberIds[t.assignee],
        updatedAt: i,
        archivedAt: null,
        archivedBy: null,
      })),
      taskWatcher: shape.watchers.filter((w) => unique(`tw:${w.task}:${w.member}`)).map((w) => ({ id: generateId(), taskId: taskIds[w.task], memberId: memberIds[w.member] })),
      comment: shape.comments.map((c, i) => ({ id: commentIds[i], taskId: taskIds[c.task], authorId: memberIds[c.author], body: `c${i}`, internal: c.internal })),
      attachment: commentIds.slice(0, 2).map((commentId, i) => ({ id: generateId(), commentId, url: `https://f/${i}` })),
      timeEntry: shape.timeEntries.map((e, i) => ({ id: entryIds[i], taskId: taskIds[e.task], memberId: memberIds[e.member], minutes: 30 })),
      timeRate: entryIds.map((timeEntryId) => ({ id: generateId(), timeEntryId, rate: 100 })),
    },
  };
}
