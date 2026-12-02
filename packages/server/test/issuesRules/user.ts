import { issuesSchema } from "@clientdb/fixtures";
import { defineModelRules } from "@clientdb/server";
import { isMember } from "./team";

export const userRules = defineModelRules(issuesSchema, "user", {
  read: (user, $) => {
    return $.or(
      user.id.is($.viewer.id),
      user.memberships.some((membership) => isMember(membership.team)),
    );
  },
});
