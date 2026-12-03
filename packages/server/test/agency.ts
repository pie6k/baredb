import { agencySchema, type AgencySchema } from "@clientdb/fixtures";
import { defineModelRules, definePermissions, defineRule, type PermissionHelpers } from "@clientdb/server";

type Helpers = PermissionHelpers<AgencySchema>;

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
  const teamLead = defineRule(agencySchema, "team", (team, $) => $.named("team.lead", $.and(active($), isLead(team))));
  const guestOf = defineRule(agencySchema, "clientOrg", (org, $) => org.guests.some((g) => g.id.is($.viewer.id)));

  return definePermissions(agencySchema, [
    defineModelRules(agencySchema, "member", {
      read: (m, $) =>
        $.or(
          $.named("ws.staff", staff($)),
          $.and(active($), m.id.is($.viewer.id)),
          $.named("org.guest", $.and(active($), guestOf(m.org))),
          $.named("org.guest", $.and(active($), m.teamMemberships.some((tm) => tm.team.projects.some((p) => p.shares.some((s) => guestOf(s.org)))))),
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
      read: (s, $) => $.canRead(s.project, { except: ["public"] }),
      create: { when: (_row, $) => admin($) },
      delete: { when: (_row, $) => admin($) },
    }),
    defineModelRules(agencySchema, "task", {
      read: (t, $) =>
        $.or(
          $.and(t.sensitivity.is("normal"), $.canRead(t.project, { except: ["org.guest", "public"] })),
          $.and(t.sensitivity.is("normal"), t.clientVisible, $.canRead(t.project)),
          $.and(t.sensitivity.is("restricted"), options.restrictedVisibleToTeam ? teamMember(t.project.team) : teamLead(t.project.team)),
          $.and(t.sensitivity.is("restricted"), active($), t.assigneeId.is($.viewer.id)),
          $.and(t.sensitivity.is("restricted"), $.named("task.watcher", $.and(active($), t.watchers.some((w) => w.memberId.is($.viewer.id))))),
          $.and($.not(t.sensitivity.is("normal")), admin($)),
        ),
      create: { when: (t, $) => $.and($.canRead(t.project, { except: ["org.guest", "public"] }), staff($)) },
      update: [
        { when: (t, $) => $.and($.canRead(t), staff($)), fields: ["title", "assigneeId", "clientVisible"] },
        { when: (t, $) => $.and($.canRead(t), staff($), $.or(admin($), isLead(t.project.team))), fields: ["sensitivity"] },
      ],
      archive: { when: (t, $) => $.and($.canRead(t), staff($)) },
      delete: { when: (_row, $) => admin($) },
    }),
    defineModelRules(agencySchema, "taskWatcher", {
      read: (w, $) => $.canRead(w.task, { except: ["org.guest", "public"] }),
      create: { when: (w, $) => $.and($.canRead(w.task), staff($)) },
      delete: { when: (w, $) => $.or(w.memberId.is($.viewer.id), admin($)) },
    }),
    defineModelRules(agencySchema, "comment", {
      read: (c, $) => $.or($.and($.not(c.internal), $.canRead(c.task)), $.and(c.internal, $.canRead(c.task, { except: ["org.guest", "public"] }))),
      create: { when: (c, $) => $.and($.canRead(c.task), active($), $.or(c.authorId.is($.viewer.id), admin($))) },
      update: { when: (c, $) => c.authorId.is($.viewer.id), fields: ["body", "internal"] },
      delete: { when: (c, $) => $.or(c.authorId.is($.viewer.id), admin($)) },
    }),
    defineModelRules(agencySchema, "attachment", {
      read: (a, $) => $.canRead(a.comment),
      create: { when: (a, $) => a.comment.authorId.is($.viewer.id) },
    }),
    defineModelRules(agencySchema, "timeEntry", {
      read: (e, $) => $.or($.and(active($), e.memberId.is($.viewer.id)), teamLead(e.task.project.team), admin($)),
      create: { when: (e, $) => $.and($.canRead(e.task), staff($), $.or(e.memberId.is($.viewer.id), admin($))) },
    }),
    defineModelRules(agencySchema, "timeRate", {
      read: (_row, $) => admin($),
      create: { when: (_row, $) => admin($) },
    }),
  ]);
};

export const agencyPermissions = makeAgencyPermissions();
