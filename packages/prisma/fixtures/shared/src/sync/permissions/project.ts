import { defineModelRules, defineRule } from "@clientdb/server";
import { supportClaim } from "@/sync/claims";
import { schema } from "@/sync/schema";

export const isMember = defineRule(schema, "project", (project, $) => {
  return project.members.some((member) => {
    return member.userId.is($.viewer.id);
  });
});

export const projectRules = defineModelRules(schema, "project", {
  read: (project, $) => {
    return $.anyOf({ member: isMember(project), support: $.claim(supportClaim) });
  },
});
