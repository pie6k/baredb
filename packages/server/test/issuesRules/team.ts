import { issuesSchema } from "@clientdb/fixtures";
import { defineModelRules, defineRule } from "@clientdb/server";

export const isMember = defineRule(
  issuesSchema,
  "team",
  (team, $) => {
    return team.members.some((member) => member.userId.is($.viewer.id));
  },
  { name: "team.member" },
);

export const isAdmin = defineRule(
  issuesSchema,
  "team",
  (team, $) => {
    return team.members.some((member) => $.and(member.userId.is($.viewer.id), member.role.is("admin")));
  },
  { name: "team.admin" },
);

export const teamRules = defineModelRules(issuesSchema, "team", {
  read: (team) => {
    return isMember(team);
  },
});
