import { agencySchema, type AgencySchema } from "@clientdb/fixtures";
import { createRules, definePermissions, type RowRef } from "@clientdb/server";

/**
 * Agency read and write rules (design doc §3.13). `restrictedVisibleToTeam` is the "v2" rule used to
 * test a permission-change deploy: restricted tasks become visible to the whole owning team.
 */
export const makeAgencyPermissions = (options: { restrictedVisibleToTeam?: boolean } = {}) => {
  const { $, rules } = createRules(agencySchema, { viewer: "member" });
  const { viewer, and, or, not, named } = $;
  const anyone = $.public;
  const active = viewer.row.status.is("active");
  const staff = and(active, viewer.row.role.in(["owner", "admin", "staff"]));
  const admin = named("ws.admin", and(active, viewer.row.role.in(["owner", "admin"])));
  const teamMember = (team: RowRef<AgencySchema, "team">) => named("team.member", and(active, team.memberships.some((m) => m.memberId.is(viewer.id))));
  const isLead = (team: RowRef<AgencySchema, "team">) => team.memberships.some((m) => and(m.memberId.is(viewer.id), m.role.is("lead")));
  const teamLead = (team: RowRef<AgencySchema, "team">) => named("team.lead", and(active, isLead(team)));
  const guestOf = (org: RowRef<AgencySchema, "clientOrg">) => org.guests.some((g) => g.id.is(viewer.id));

  return definePermissions([
    rules("member", {
      read: (m) =>
        or(
          named("ws.staff", staff),
          and(active, m.id.is(viewer.id)),
          named("org.guest", and(active, guestOf(m.org))),
          named("org.guest", and(active, m.teamMemberships.some((tm) => tm.team.projects.some((p) => p.shares.some((s) => guestOf(s.org)))))),
        ),
      create: { when: () => admin },
      update: { when: (m) => or(m.id.is(viewer.id), admin), fields: { name: true, role: () => admin, status: () => admin, orgId: () => admin } },
      delete: { when: () => admin },
      validate: async ({ operation, before, after, db }) => {
        const demotesOwner = before?.role === "owner" && (operation === "delete" || (after !== null && after.role !== "owner"));
        if (!demotesOwner) return null;
        const owners = (await db.find("member", "role", "owner")).filter((m) => m.status === "active");
        return owners.length <= 1 ? "Cannot remove the last owner" : null;
      },
    }),
    rules("memberPrivate", {
      read: (p) => or(and(active, p.memberId.is(viewer.id)), admin),
      create: { when: () => admin },
      update: { when: (p) => or(p.memberId.is(viewer.id), admin) },
    }),
    rules("clientOrg", {
      read: (o) => or(named("ws.staff", staff), named("org.guest", and(active, guestOf(o)))),
      create: { when: () => admin },
    }),
    rules("team", {
      read: (t) => or(named("ws.staff", and(staff, t.visibility.is("open"))), teamMember(t), admin),
      create: { when: () => admin },
      update: { when: () => admin },
      delete: { when: () => admin },
    }),
    rules("teamMembership", {
      read: (tm) => tm.team.canRead(),
      create: { when: () => admin },
      update: { when: () => admin },
      delete: { when: () => admin },
    }),
    rules("project", {
      read: (p) => or(p.team.canRead(), named("org.guest", and(active, p.shares.some((s) => guestOf(s.org)))), named("public", and(p.publicLink, anyone))),
      create: { when: (p) => or(admin, isLead(p.team)) },
      update: { when: (p) => or(admin, isLead(p.team)) },
      archive: { when: (p) => or(admin, isLead(p.team)) },
      delete: { when: () => admin },
    }),
    rules("projectShare", {
      read: (s) => s.project.canRead({ except: ["public"] }),
      create: { when: () => admin },
      delete: { when: () => admin },
    }),
    rules("task", {
      read: (t) =>
        or(
          and(t.sensitivity.is("normal"), t.project.canRead({ except: ["org.guest", "public"] })),
          and(t.sensitivity.is("normal"), t.clientVisible, t.project.canRead()),
          and(t.sensitivity.is("restricted"), options.restrictedVisibleToTeam ? teamMember(t.project.team) : teamLead(t.project.team)),
          and(t.sensitivity.is("restricted"), active, t.assigneeId.is(viewer.id)),
          and(t.sensitivity.is("restricted"), named("task.watcher", and(active, t.watchers.some((w) => w.memberId.is(viewer.id))))),
          and(not(t.sensitivity.is("normal")), admin),
        ),
      create: { when: (t) => and(t.project.canRead({ except: ["org.guest", "public"] }), staff) },
      update: {
        when: (t) => and(t.canRead(), staff),
        fields: { title: true, assigneeId: true, clientVisible: true, updatedAt: true, sensitivity: (t) => or(admin, isLead(t.project.team)) },
      },
      archive: { when: (t) => and(t.canRead(), staff) },
      delete: { when: () => admin },
    }),
    rules("taskWatcher", {
      read: (w) => w.task.canRead({ except: ["org.guest", "public"] }),
      create: { when: (w) => and(w.task.canRead(), staff) },
      delete: { when: (w) => or(w.memberId.is(viewer.id), admin) },
    }),
    rules("comment", {
      read: (c) => or(and(not(c.internal), c.task.canRead()), and(c.internal, c.task.canRead({ except: ["org.guest", "public"] }))),
      create: { when: (c) => and(c.task.canRead(), c.authorId.is(viewer.id), active), enforce: { authorId: viewer.id } },
      update: { when: (c) => c.authorId.is(viewer.id), fields: ["body", "internal"] },
      delete: { when: (c) => or(c.authorId.is(viewer.id), admin) },
    }),
    rules("attachment", {
      read: (a) => a.comment.canRead(),
      create: { when: (a) => a.comment.authorId.is(viewer.id) },
    }),
    rules("timeEntry", {
      read: (e) => or(and(active, e.memberId.is(viewer.id)), teamLead(e.task.project.team), admin),
      create: { when: (e) => and(e.memberId.is(viewer.id), e.task.canRead(), staff), enforce: { memberId: viewer.id } },
    }),
    rules("timeRate", {
      read: () => admin,
      create: { when: () => admin },
    }),
  ]);
};

export const agencyPermissions = makeAgencyPermissions();
