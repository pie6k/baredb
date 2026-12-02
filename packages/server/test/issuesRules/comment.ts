import { issuesSchema } from "@clientdb/fixtures";
import { defineModelRules } from "@clientdb/server";

// comment is owned by issue: without a read rule it is readable exactly when its issue is.
export const commentRules = defineModelRules(issuesSchema, "comment", {
  create: {
    when: (comment) => {
      return comment.issue.canRead();
    },
  },
  delete: {
    when: (comment) => {
      return comment.issue.canRead();
    },
  },
});
