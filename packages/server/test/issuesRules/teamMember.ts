import { issuesSchema } from "@clientdb/fixtures";
import { defineModelRules } from "@clientdb/server";
import { isAdmin, isMember } from "./team";

export const teamMemberRules = defineModelRules(issuesSchema, "teamMember", {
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
    when: (member, $) => {
      return $.anyOf({ admin: isAdmin(member.team), self: member.userId.is($.viewer.id) });
    },
  },
});
