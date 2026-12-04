import { defineModelRules } from "@clientdb/server";
import { schema } from "../schema";
import { isMember } from "./project";

export const userRules = defineModelRules(schema, "user", {
  read: (user, $) => {
    return $.anyOf({
      self: user.id.is($.viewer.id),
      teammate: user.memberships.some((membership) => {
        return isMember(membership.project);
      }),
    });
  },
});
