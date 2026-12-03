import { fromPrisma } from "@clientdb/prisma";
import { defineModelRules, definePermissions, defineRule } from "@clientdb/server";
import { prismaModels } from "./generated/clientdb";

/** The scale benchmark's clientdb schema: every model of schema.prisma, all loaded at startup. */
export const scaleSchema = fromPrisma(prismaModels, {
  notSecret: { Team: ["key"] }, // a team's short name (ENG), not a secret
  models: {
    User: { load: "eager" },
    Team: { load: "eager" },
    TeamMember: { load: "eager" },
    Issue: { load: "eager" },
    Comment: { load: "eager" },
  },
});

const isMember = defineRule(scaleSchema, "team", (team, $) => team.members.some((member) => member.userId.is($.viewer.id)), { name: "team.member" });

/** Membership routing: a team's members read the team, its members, its issues and their comments, and each other. */
export const scalePermissions = definePermissions(scaleSchema, [
  defineModelRules(scaleSchema, "user", {
    read: (user, $) => $.or(user.id.is($.viewer.id), user.memberships.some((membership) => isMember(membership.team))),
  }),
  defineModelRules(scaleSchema, "team", { read: (team) => isMember(team) }),
  defineModelRules(scaleSchema, "teamMember", { read: (membership) => isMember(membership.team) }),
  defineModelRules(scaleSchema, "issue", {
    read: (issue) => isMember(issue.team),
    update: { when: (issue) => isMember(issue.team), fields: ["title", "status", "priority", "assigneeId", "description"] },
  }),
  defineModelRules(scaleSchema, "comment", { read: (comment, $) => $.canRead(comment.issue) }),
]);
