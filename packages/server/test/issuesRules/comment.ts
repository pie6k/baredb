import { issuesSchema } from "@clientdb/fixtures";
import { defineModelRules } from "@clientdb/server";

export const commentRules = defineModelRules(issuesSchema, "comment", {
  read: (comment, $) => {
    return $.canRead(comment.issue);
  },
  create: {
    when: (comment, $) => {
      return $.canRead(comment.issue);
    },
  },
  delete: {
    when: (comment, $) => {
      return $.canRead(comment.issue);
    },
  },
});
