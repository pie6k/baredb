import { agencySchema, type AgencySchema } from "@clientdb/fixtures";
import { defineModelRules, definePermissions, defineRule, type DataAccess, type ExplicitGroup, type PermissionHelpers } from "@clientdb/server";

type Helpers = PermissionHelpers<AgencySchema>;

async function activeMember(viewer: string, db: DataAccess) {
  const member = await db.get("member", viewer);
  return member?.status === "active" ? member : null;
}

async function ids(db: DataAccess, model: string, field: string, values: Iterable<unknown>): Promise<string[]> {
  const rows = await Promise.all([...new Set(values)].map((value) => db.find(model, field, value)));
  return rows.flat().map((row) => row.id as string);
}

async function joined(viewer: string, db: DataAccess, filter: (membership: Record<string, unknown>) => boolean): Promise<string[]> {
  if (!(await activeMember(viewer, db))) return [];
  return (await db.find("teamMembership", "memberId", viewer)).filter(filter).map((row) => row.teamId as string);
}

/** Teams the viewer reads through the team rule, except the admins' branch (rules test admins on their own). */
async function teamsRead(viewer: string, db: DataAccess): Promise<string[]> {
  const member = await activeMember(viewer, db);
  if (!member) return [];
  const open = ["owner", "admin", "staff"].includes(member.role as string) ? await ids(db, "team", "visibility", ["open"]) : [];
  return [...new Set([...open, ...(await joined(viewer, db, () => true))])];
}

async function tasksOfTeams(db: DataAccess, teams: readonly string[]): Promise<string[]> {
  return ids(db, "task", "projectId", await ids(db, "project", "teamId", teams));
}

/**
 * Rules that read further than one relation from the row, computed in TypeScript: projects (and their normal tasks)
 * whose team the viewer reads, tasks of teams the viewer joined or leads, and the members a guest meets through
 * shared projects.
 */
const agencyGroups: Record<string, ExplicitGroup> = {
  "project.team": {
    members: async (viewer, db) => ids(db, "project", "teamId", await teamsRead(viewer, db)),
    affects: { member: (row) => row.id as string, team: () => "*", teamMembership: (row) => row.memberId as string, project: () => "*" },
  },
  "task.team": {
    members: async (viewer, db) => {
      const tasks = await tasksOfTeams(db, await teamsRead(viewer, db));
      return (await Promise.all(tasks.map((id) => db.get("task", id)))).filter((task) => task?.sensitivity === "normal").map((task) => task!.id as string);
    },
    affects: { member: (row) => row.id as string, team: () => "*", teamMembership: (row) => row.memberId as string, project: () => "*", task: () => "*" },
  },
  "task.member": {
    members: async (viewer, db) => tasksOfTeams(db, await joined(viewer, db, () => true)),
    affects: { member: (row) => row.id as string, teamMembership: (row) => row.memberId as string, project: () => "*", task: () => "*" },
  },
  "task.lead": {
    members: async (viewer, db) => tasksOfTeams(db, await joined(viewer, db, (membership) => membership.role === "lead")),
    affects: { member: (row) => row.id as string, teamMembership: (row) => row.memberId as string, project: () => "*", task: () => "*" },
  },
  "member.guest": {
    members: async (viewer, db) => {
      const member = await activeMember(viewer, db);
      if (!member?.orgId) return [];
      const projects = (await db.find("projectShare", "orgId", member.orgId)).map((row) => row.projectId as string);
      const teams = (await Promise.all(projects.map((id) => db.get("project", id)))).map((row) => row?.teamId);
      return [...new Set((await Promise.all([...new Set(teams)].map((id) => db.find("teamMembership", "teamId", id)))).flat().map((row) => row.memberId as string))];
    },
    affects: { member: (row) => row.id as string, projectShare: () => "*", project: () => "*", teamMembership: () => "*" },
  },
};

/**
 * Agency read and write rules (design doc §3.13). `restrictedVisibleToTeam` is the "v2" rule used to
 * test a permission-change deploy: restricted tasks become visible to the whole owning team.
 */
export const makeAgencyPermissions = (options: { restrictedVisibleToTeam?: boolean } = {}) => {
  const active = ($: Helpers) => $.viewer.row.status.is("active");
  const staff = ($: Helpers) => $.and(active($), $.viewer.row.role.in(["owner", "admin", "staff"]));
  const admin = ($: Helpers) => $.named("ws.admin", $.and(active($), $.viewer.row.role.in(["owner", "admin"])));
  const teamMember = defineRule(agencySchema, "team", (team, $) => $.named("team.member", $.and(active($), team.memberships.some((m) => m.memberId.is($.viewer.id)))));
  const isLead = defineRule(agencySchema, "team", (team, $) => team.memberships.some((m) => $.and(m.memberId.is($.viewer.id), m.role.is("lead"))));
  const guestOf = defineRule(agencySchema, "clientOrg", (org, $) => org.guests.some((g) => g.id.is($.viewer.id)));

  return definePermissions(agencySchema, [
    defineModelRules(agencySchema, "member", {
      read: (m, $) =>
        $.or(
          $.named("ws.staff", staff($)),
          $.and(active($), m.id.is($.viewer.id)),
          $.named("org.guest", $.and(active($), guestOf(m.org))),
          $.named("org.guest", $.group("member.guest", m.id)),
        ),
      create: { when: (_row, $) => admin($) },
      update: [
        { when: (m, $) => $.or(m.id.is($.viewer.id), admin($)), fields: ["name"] },
        { when: (_row, $) => admin($), fields: ["role", "status", "orgId"] },
      ],
      delete: { when: (_row, $) => admin($) },
      validate: async ({ operation, before, after, db }) => {
        const demotesOwner = before?.role === "owner" && (operation === "delete" || (after !== null && after.role !== "owner"));
        if (!demotesOwner) return null;
        const owners = (await db.find("member", "role", "owner")).filter((m) => m.status === "active");
        return owners.length <= 1 ? "Cannot remove the last owner" : null;
      },
    }),
    defineModelRules(agencySchema, "memberPrivate", {
      read: (p, $) => $.or($.and(active($), p.memberId.is($.viewer.id)), admin($)),
      create: { when: (_row, $) => admin($) },
      update: { when: (p, $) => $.or(p.memberId.is($.viewer.id), admin($)), fields: ["email"] },
    }),
    defineModelRules(agencySchema, "clientOrg", {
      read: (o, $) => $.or($.named("ws.staff", staff($)), $.named("org.guest", $.and(active($), guestOf(o)))),
      create: { when: (_row, $) => admin($) },
    }),
    defineModelRules(agencySchema, "team", {
      read: (t, $) => $.or($.named("ws.staff", $.and(staff($), t.visibility.is("open"))), teamMember(t), admin($)),
      create: { when: (_row, $) => admin($) },
      update: { when: (_row, $) => admin($), fields: ["name", "visibility"] },
      delete: { when: (_row, $) => admin($) },
    }),
    defineModelRules(agencySchema, "teamMembership", {
      read: (tm, $) => $.canRead(tm.team),
      create: { when: (_row, $) => admin($) },
      update: { when: (_row, $) => admin($), fields: ["teamId", "memberId", "role"] },
      delete: { when: (_row, $) => admin($) },
    }),
    defineModelRules(agencySchema, "project", {
      read: (p, $) => $.or($.canRead(p.team), $.named("org.guest", $.and(active($), p.shares.some((s) => guestOf(s.org)))), $.named("public", $.and(p.publicLink, $.public))),
      create: { when: (p, $) => $.or(admin($), isLead(p.team)) },
      update: { when: (p, $) => $.or(admin($), isLead(p.team)), fields: ["teamId", "name", "publicLink"] },
      archive: { when: (p, $) => $.or(admin($), isLead(p.team)) },
      delete: { when: (_row, $) => admin($) },
    }),
    defineModelRules(agencySchema, "projectShare", {
      read: (s, $) => $.or(admin($), $.group("project.team", s.projectId), $.named("org.guest", $.and(active($), s.project.shares.some((x) => guestOf(x.org))))),
      create: { when: (_row, $) => admin($) },
      delete: { when: (_row, $) => admin($) },
    }),
    defineModelRules(agencySchema, "task", {
      read: (t, $) =>
        $.or(
          $.and(t.sensitivity.is("normal"), $.or(admin($), $.group("project.team", t.projectId))),
          $.and(t.sensitivity.is("normal"), t.clientVisible, $.canRead(t.project)),
          $.and(t.sensitivity.is("restricted"), options.restrictedVisibleToTeam ? $.named("team.member", $.group("task.member", t.id)) : $.named("team.lead", $.group("task.lead", t.id))),
          $.and(t.sensitivity.is("restricted"), active($), t.assigneeId.is($.viewer.id)),
          $.and(t.sensitivity.is("restricted"), $.named("task.watcher", $.and(active($), t.watchers.some((w) => w.memberId.is($.viewer.id))))),
          $.and($.not(t.sensitivity.is("normal")), admin($)),
        ),
      create: { when: (t, $) => $.and($.or(admin($), $.group("project.team", t.projectId)), staff($)) },
      update: [
        { when: (t, $) => $.and($.canRead(t), staff($)), fields: ["title", "assigneeId", "clientVisible"] },
        { when: (t, $) => $.and($.canRead(t), staff($), $.or(admin($), isLead(t.project.team))), fields: ["sensitivity"] },
      ],
      archive: { when: (t, $) => $.and($.canRead(t), staff($)) },
      delete: { when: (_row, $) => admin($) },
    }),
    defineModelRules(agencySchema, "taskWatcher", {
      read: (w, $) => $.or($.and($.canRead(w.task), $.not(w.task.sensitivity.is("normal"))), admin($), $.group("task.team", w.taskId)),
      create: { when: (w, $) => $.and($.canRead(w.task), staff($)) },
      delete: { when: (w, $) => $.or(w.memberId.is($.viewer.id), admin($)) },
    }),
    defineModelRules(agencySchema, "comment", {
      read: (c, $) => $.or($.and($.not(c.internal), $.canRead(c.task)), $.and(c.internal, $.or($.and($.canRead(c.task), $.not(c.task.sensitivity.is("normal"))), admin($), $.group("task.team", c.taskId)))),
      create: { when: (c, $) => $.and($.canRead(c.task), active($), $.or(c.authorId.is($.viewer.id), admin($))) },
      update: { when: (c, $) => c.authorId.is($.viewer.id), fields: ["body", "internal"] },
      delete: { when: (c, $) => $.or(c.authorId.is($.viewer.id), admin($)) },
    }),
    defineModelRules(agencySchema, "attachment", {
      read: (a, $) => $.canRead(a.comment),
      create: { when: (a, $) => a.comment.authorId.is($.viewer.id) },
    }),
    defineModelRules(agencySchema, "timeEntry", {
      read: (e, $) => $.or($.and(active($), e.memberId.is($.viewer.id)), $.named("team.lead", $.group("task.lead", e.taskId)), admin($)),
      create: { when: (e, $) => $.and($.canRead(e.task), staff($), $.or(e.memberId.is($.viewer.id), admin($))) },
    }),
    defineModelRules(agencySchema, "timeRate", {
      read: (_row, $) => admin($),
      create: { when: (_row, $) => admin($) },
    }),
  ], { groups: agencyGroups });
};

export const agencyPermissions = makeAgencyPermissions();
