import { issuesSchema } from "@clientdb/fixtures";
import { createRules, definePermissions } from "@clientdb/server";

/** Permissions for the issues example (design doc §3.5). */
export const { $, rules } = createRules(issuesSchema, { viewer: "user" });

export const isMember = rules.fn(
  "team",
  (team) => {
    return team.members.some((member) => member.userId.is($.viewer.id));
  },
  { name: "team.member" },
);

export const isAdmin = rules.fn(
  "team",
  (team) => {
    return team.members.some((member) => $.all(member.userId.is($.viewer.id), member.role.is("admin")));
  },
  { name: "team.admin" },
);

export const issuesPermissions = definePermissions([
  rules("user", {
    read: (user) => {
      return $.any(user.id.is($.viewer.id), user.memberships.some((membership) => isMember(membership.team)));
    },
  }),
  rules("team", {
    read: (team) => {
      return isMember(team);
    },
  }),
  rules("teamMember", {
    read: (member) => {
      return isMember(member.team);
    },
    create: {
      when: (member) => {
        return isAdmin(member.team);
      },
    },
    update: {
      when: (member) => {
        return isAdmin(member.team);
      },
      fields: ["role"],
    },
    delete: {
      when: (member) => {
        return $.anyOf({ admin: isAdmin(member.team), self: member.userId.is($.viewer.id) });
      },
    },
  }),
  rules("issue", {
    read: (issue) => {
      return $.anyOf({
        visible: [$.not(issue.hidden), isMember(issue.team)],
        hidden: [issue.hidden, isAdmin(issue.team)],
      });
    },
    create: {
      when: (issue) => {
        return isMember(issue.team);
      },
    },
    update: {
      when: (issue) => {
        return isMember(issue.team);
      },
      fields: {
        title: true,
        assigneeId: true,
        updatedAt: true,
        teamId: true,
        hidden: (issue) => {
          return isAdmin(issue.team);
        },
      },
    },
    archive: {
      when: (issue) => {
        return isMember(issue.team);
      },
    },
    delete: {
      when: (issue) => {
        return isMember(issue.team);
      },
    },
  }),
  // comment is owned by issue: without a read rule it is readable exactly when its issue is.
  rules("comment", {
    create: {
      when: (comment) => {
        return comment.issue.canRead();
      },
    },
    delete: {
      when: (comment) => {
        return comment.issue.canRead();
      },
    },
  }),
]);
