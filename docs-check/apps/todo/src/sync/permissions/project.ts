import { defineModelRules, defineRule } from "@clientdb/server";
import { schema } from "../schema";

export const isMember = defineRule(schema, "project", (project, $) => {
  return project.members.some((member) => {
    return member.userId.is($.viewer.id);
  });
});

export const isAdmin = defineRule(schema, "project", (project, $) => {
  return project.members.some((member) => {
    return $.and(member.userId.is($.viewer.id), member.role.is("admin"));
  });
});

export const projectRules = defineModelRules(schema, "project", {
  read: {
    when: (project) => {
      return isMember(project);
    },
    fields: {
      inviteCode: (project) => {
        return isAdmin(project);
      },
    },
  },
});
