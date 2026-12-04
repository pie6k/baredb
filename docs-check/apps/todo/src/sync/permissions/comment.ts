import { defineModelRules } from "@clientdb/server";
import { schema } from "../schema";

export const commentRules = defineModelRules(schema, "comment", {
  read: (comment, $) => {
    return $.canRead(comment.todo);
  },
});
