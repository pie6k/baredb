import { expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { defineModelRules, definePermissions, defineRule } from "@clientdb/server";

const isMember = defineRule(issuesSchema, "team", (team, { viewer }) => team.members.some((member) => member.userId.is(viewer.id)), { name: "team.member" });

const rules = (destructured: boolean) => [
  defineModelRules(issuesSchema, "user", { read: (user, $) => user.id.is($.viewer.id) }),
  defineModelRules(issuesSchema, "team", { read: (team) => isMember(team) }),
  defineModelRules(issuesSchema, "teamMember", { read: (member) => isMember(member.team) }),
  defineModelRules(issuesSchema, "issue", {
    // The helpers are properties, so they can be destructured: no `this`, and lint rules like unbound-method agree.
    read: destructured
      ? (issue, { anyOf, and, not, viewer }) => anyOf({ visible: [not(issue.hidden), isMember(issue.team)], assigned: and(issue.hidden, issue.assigneeId.is(viewer.id)) })
      : (issue, $) => $.anyOf({ visible: [$.not(issue.hidden), isMember(issue.team)], assigned: $.and(issue.hidden, issue.assigneeId.is($.viewer.id)) }),
  }),
  defineModelRules(issuesSchema, "comment", { read: (comment, { canRead }) => canRead(comment.issue) }),
];

it("permission helpers destructured from $ build the same plan as $.helper calls", () => {
  expect(definePermissions(issuesSchema, rules(true)).fingerprint).toBe(definePermissions(issuesSchema, rules(false)).fingerprint);
});
