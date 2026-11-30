import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { definePermissions, type RowRef } from "@clientdb/server";

/** Permissions for the issues example (design doc §3.5). */
export const issuesPermissions = definePermissions(issuesSchema, { viewer: "user" }, ({ viewer, and, or, not, named }) => {
  const memberOf = (t: RowRef<IssuesSchema, "team">) => named("team.member", t.members.some((m) => m.userId.is(viewer.id)));
  const adminOf = (t: RowRef<IssuesSchema, "team">) => named("team.admin", t.members.some((m) => and(m.userId.is(viewer.id), m.role.is("admin"))));
  return {
    user: { read: (u) => or(u.id.is(viewer.id), u.memberships.some((m) => memberOf(m.team))) },
    team: { read: (t) => memberOf(t) },
    teamMember: {
      read: (m) => memberOf(m.team),
      create: { when: (m) => adminOf(m.team) },
      update: { when: (m) => adminOf(m.team), fields: ["role"] },
      delete: { when: (m) => or(adminOf(m.team), m.userId.is(viewer.id)) },
    },
    issue: {
      read: (i) => or(and(not(i.hidden), memberOf(i.team)), and(i.hidden, adminOf(i.team))),
      create: { when: (i) => memberOf(i.team) },
      update: { when: (i) => memberOf(i.team), fields: { title: true, assigneeId: true, updatedAt: true, teamId: true, hidden: (i) => adminOf(i.team) } },
      archive: { when: (i) => memberOf(i.team) },
      delete: { when: (i) => memberOf(i.team) },
    },
    comment: { read: (c) => c.issue.canRead(), create: { when: (c) => c.issue.canRead() }, delete: { when: (c) => c.issue.canRead() } },
  };
});

