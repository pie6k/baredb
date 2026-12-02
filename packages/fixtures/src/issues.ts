import { createSchema, model, t } from "@clientdb/schema";

/** The small users/teams/issues example from the design doc (§3.1, §3.5). */
export const user = model({ name: t.string() }, { load: "eager:critical" });
export const team = model({ name: t.string() }, { load: "eager:critical" });
export const teamMember = model({
  user: t.belongsTo("user", { inverse: "memberships" }),
  team: t.belongsTo("team", { inverse: "members" }),
  role: t.enum(["member", "admin"]).default("member"),
});
export const issue = model(
  {
    team: t.belongsTo("team", { inverse: "issues" }),
    title: t.string(),
    hidden: t.boolean().default(false),
    assignee: t.belongsTo("user", { inverse: "assignedIssues" }).nullable(),
    updatedAt: t.timestamp().defaultNow(),
  },
  { archivable: true, indexes: [["teamId", "updatedAt"]] },
);
export const comment = model(
  {
    issue: t.belongsTo("issue", { inverse: "comments", owned: true }),
    body: t.string(),
  },
  { load: "partial" },
);

export const issuesModels = { user, team, teamMember, issue, comment };

export const issuesSchema = createSchema(issuesModels);

export type IssuesSchema = typeof issuesSchema;
