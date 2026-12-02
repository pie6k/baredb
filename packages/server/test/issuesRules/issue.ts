import { issuesSchema } from "@clientdb/fixtures";
import { defineModelRules } from "@clientdb/server";
import { isAdmin, isMember } from "./team";

export const issueRules = defineModelRules(issuesSchema, "issue", {
  read: (issue, $) => {
    return $.anyOf({
      visible: [$.not(issue.hidden), isMember(issue.team)],
      hidden: [issue.hidden, isAdmin(issue.team)],
    });
  },
  create: {
    when: (issue) => {
      return isMember(issue.team);
    },
  },
  update: [
    {
      when: (issue) => {
        return isMember(issue.team);
      },
      fields: ["title", "assigneeId", "teamId", "updatedAt"],
    },
    {
      when: (issue) => {
        return isAdmin(issue.team);
      },
      fields: ["hidden"],
    },
  ],
  archive: {
    when: (issue) => {
      return isMember(issue.team);
    },
  },
  delete: {
    when: (issue) => {
      return isMember(issue.team);
    },
  },
});
