import { defineModelRules } from "@clientdb/server";
import { schema } from "../schema";
import { isMember } from "./project";

export const memberRules = defineModelRules(schema, "member", {
  read: (member) => {
    return isMember(member.project);
  },
});
