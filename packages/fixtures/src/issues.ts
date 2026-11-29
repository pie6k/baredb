import { model, schema, t } from "@clientdb/schema";

/** The small users/teams/issues example from the design doc (§3.1, §3.5). */
export const user = model("user", { id: t.id(), name: t.string() }, { load: "eager:critical" });
export const team = model("team", { id: t.id(), name: t.string() }, { load: "eager:critical" });
export const teamMember = model("teamMember", {
  id: t.id(),
  userId: t.uuid(),
  teamId: t.uuid(),
  role: t.enum(["member", "admin"]).default("member"),
});
export const issue = model("issue", {
  id: t.id(),
  teamId: t.uuid(),
  title: t.string(),
  hidden: t.boolean().default(false),
  assigneeId: t.uuid().nullable(),
  updatedAt: t.timestamp().default(() => Date.now()),
}, { archivable: { retain: "forever" }, indexes: [["teamId", "updatedAt"]] });
export const comment = model("comment", { id: t.id(), issueId: t.uuid(), body: t.string() }, { load: { partial: ["issueId"] } });

export const issuesSchema = schema({ user, team, teamMember, issue, comment }, (r) => [
  r.belongsTo(teamMember, "userId", user, { as: "user", inverse: "memberships" }),
  r.belongsTo(teamMember, "teamId", team, { as: "team", inverse: "members" }),
  r.belongsTo(issue, "teamId", team, { as: "team", inverse: "issues" }),
  r.belongsTo(issue, "assigneeId", user, { as: "assignee", inverse: "assignedIssues" }),
  r.belongsTo(comment, "issueId", issue, { as: "issue", inverse: "comments", owned: true }),
]);

export type IssuesSchema = typeof issuesSchema;
